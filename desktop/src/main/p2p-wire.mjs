import { BrowserWindow } from "electron";
import { conversationLimit } from "./p2p-conversation.mjs";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRoutedProbeAccess } from "./p2p-route.mjs";
import { createProbeAccess } from "./p2p-access.mjs";
import * as network from "./p2p-network.mjs";

const pageFile = fileURLToPath(
  new URL("../../dist/p2p-wire.html", import.meta.url),
);
const preload = fileURLToPath(
  new URL("./p2p-wire-preload.cjs", import.meta.url),
);

// This isolated, non-visible page is the only renderer with WebRTC access.
// No UI IPC is registered here and no capability or signing key leaves main.
export function openWire(
  {
    config,
    exchange,
    onClose,
    env,
    permit,
    receive,
    lease,
    authorizePath,
    onNetwork,
    onConversation,
    onObservation,
  },
  { page = pageFile, origins = network.SIGNAL, accessForSession } = {},
) {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload,
      partition: "p2p-wire-" + randomUUID(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  const wc = window.webContents;
  const url = pathToFileURL(page).href;
  const script = new URL("./p2p-wire.js", url).href;
  let closed = false,
    configured = false,
    access,
    ready = false;
  let enabled = false,
    departure;
  const receiveConversation = conversationLimit(),
    sendConversation = conversationLimit();
  const receipts = new Map();
  function finish(reason) {
    for (const resolve of receipts.values()) resolve(false);
    if (closed) return;
    closed = true;
    if (departure) {
      clearTimeout(departure);
      lease.close();
    }
    access?.close();
    session.webRequest.onBeforeRequest(null);
    if (!window.isDestroyed()) window.destroy();
    onClose(reason);
  }
  const session = wc.session;
  let allowedSignals = [];
  try {
    wc.setWebRTCIPHandlingPolicy("default_public_and_private_interfaces");
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    for (const event of [
      "will-frame-navigate",
      "will-redirect",
      "will-attach-webview",
    ])
      wc.on(event, (e) => e.preventDefault());
    wc.once("render-process-gone", () => finish("LINK_LOST"));
    window.once("closed", () => finish("LINK_LOST"));
    session.webRequest.onBeforeRequest((d, cb) => {
      const allow =
        d.url === url ||
        d.url === script ||
        (!ready && allowedSignals.some((origin) => d.url === origin + "/"));
      cb({ cancel: !allow });
    });
    access = accessForSession
      ? accessForSession(session, lease, authorizePath)
      : createRoutedProbeAccess(
          (options) => createProbeAccess({ ...options, lease }),
          {
            session,
            network,
            authorizePath,
            requireVpn: lease.requireVpn,
            consent: true,
            env,
            expiresAt: lease.hardDeadline,
          },
        );
    if (!access) throw Error("DISABLED");
    const trusted = (e) =>
      !closed && e.senderFrame === wc.mainFrame && e.senderFrame?.url === url;
    wc.ipc.handle("wire:config", (e) => {
      if (!trusted(e) || configured) throw Error("DENIED");
      configured = true;
      return config;
    });
    wc.ipc.handle("wire:check", async (e, ip) => {
      if (!trusted(e)) return null;
      const observed = await access.check(ip);
      if (!observed || !trusted(e)) {
        allowedSignals = [];
        return null;
      }
      const signals = observed.signals ?? (accessForSession ? origins : []);
      if (!signals.length || !signals.every((url) => origins.includes(url))) {
        allowedSignals = [];
        return null;
      }
      if (!ready) allowedSignals = signals;
      return { ...observed, signals };
    });
    wc.ipc.handle(
      "wire:permit",
      (e) => trusted(e) && ready && enabled && permit(),
    );
    wc.ipc.handle(
      "wire:media",
      (e, frame) => trusted(e) && ready && enabled && receive(frame),
    );
    wc.ipc.on("wire:in", (e, kind, data) => {
      if (
        trusted(e) &&
        ready &&
        enabled &&
        permit() &&
        receiveConversation(kind, data)
      )
        onConversation?.(kind, data);
    });
    wc.ipc.on("wire:sent", (e, id, ok) => {
      if (trusted(e)) receipts.get(id)?.(ok === true && enabled && permit());
    });
    wc.ipc.on("wire:network", (e, stage) => {
      if (!trusted(e) || departure) return;
      onObservation?.(stage);
      if (!ready) onNetwork?.(stage);
    });
    wc.ipc.on("wire:state", (e, code) => {
      if (!trusted(e)) return;
      if (code === "DIRECT") {
        allowedSignals = [];
        if (ready || !(access.peerOnly?.() ?? !!accessForSession))
          return finish("DENIED");
        ready = true;
        return;
      }
      if (!["SEARCHING", "CHECKING"].includes(code))
        finish(
          [
            "ROUTE_CHANGED",
            "NOT_DIRECT",
            "DENIED",
            "NO_PATH",
            "NO_DIRECT_PATH",
            "INVALID_RESPONSE",
            "NO_DTLS",
            "NO_CERTIFICATE",
            "SAME_CERTIFICATE",
            "NO_PEER_ROUTE",
            "MEDIA_FAILED",
            "PEER_LEFT",
          ].includes(code)
            ? code
            : "LINK_LOST",
        );
    });
    wc.ipc.handle("wire:exchange", (e, command) => {
      try {
        if (!trusted(e) || !ready) throw Error("DENIED");
        return exchange(command) ?? null;
      } catch {
        queueMicrotask(() => finish("INVALID_RESPONSE"));
        throw Error("DENIED");
      }
    });
    void window.loadURL(url).catch(() => finish("DENIED"));
  } catch {
    finish("DENIED");
    throw Error("DENIED");
  }
  return {
    close: () => finish("CLOSED"),
    leave() {
      if (closed || !enabled || wc.isDestroyed()) return false;
      // Revoke all media immediately. Allow only a final checked control
      // notification; never delay window cleanup on a remote acknowledgement.
      enabled = false;
      departure = setTimeout(() => finish("CLOSED"), 800);
      departure.unref();
      try {
        wc.send("wire:leave");
      } catch {
        finish("CLOSED");
      }
      return true;
    },
    enableMedia() {
      if (closed || !ready || enabled || !permit()) throw Error("DENIED");
      enabled = true;
      wc.send("wire:enable");
    },
    converse(kind, data) {
      if (
        closed ||
        !ready ||
        !enabled ||
        !permit() ||
        !sendConversation(kind, data) ||
        wc.isDestroyed()
      )
        return false;
      if (kind === "voice") {
        wc.send("wire:voice", null, data);
        return true;
      }
      if (receipts.size >= 5) return false;
      return new Promise((resolve) => {
        const id = randomUUID();
        const done = (ok) => {
          clearTimeout(timer);
          receipts.delete(id);
          resolve(ok);
        };
        const timer = setTimeout(() => done(false), 3000);
        receipts.set(id, done);
        try {
          wc.send("wire:chat", id, data);
        } catch {
          done(false);
        }
      });
    },
    post(frame) {
      if (closed || !enabled || !permit()) throw Error("DENIED");
      wc.send("wire:post", frame);
    },
    decide() {
      if (closed || !ready || wc.isDestroyed()) return finish("LINK_LOST");
      wc.send("wire:decision");
    },
  };
}
