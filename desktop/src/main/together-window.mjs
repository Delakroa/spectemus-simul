import { diagnosticJournal } from "./p2p-journal.mjs";
import { app, BrowserWindow, clipboard } from "electron";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createMicAccess } from "./p2p-mic.mjs";
import { createTogetherSession } from "./together-session.mjs";
import { openWire } from "./p2p-wire.mjs";
import { previewDiagnostics } from "../preview/diagnostics.mjs";

export function openTogetherWindow({
  loadIdentity,
  writeClipboard = (value) => clipboard.writeText(value),
  onLan,
  connect = openWire,
  stats = previewDiagnostics(diagnosticJournal(app.getPath("userData"))),
}) {
  const page = new URL("../../dist/room.html", import.meta.url).href;
  const window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: "#100d17",
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: false,
      backgroundThrottling: false,
      partition: "room-" + randomUUID(),
      preload: fileURLToPath(
        new URL("./together-preload.cjs", import.meta.url),
      ),
      additionalArguments: onLan ? ["--room-with-lan"] : [],
    },
  });
  const wc = window.webContents;
  let switching = false;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  for (const name of [
    "will-navigate",
    "will-frame-navigate",
    "will-redirect",
    "will-attach-webview",
  ])
    wc.on(name, (e) => e.preventDefault());
  const send = (channel, ...args) => {
    if (!wc.isDestroyed() && wc.getURL() === page) wc.send(channel, ...args);
  };
  const session = createTogetherSession({
    connect,
    loadIdentity,
    writeClipboard,
    stats,
    send: (state) => send("room:state", state),
    conversation: (...args) => send("room:conversation", ...args),
    deliver: (...args) => send("room:part", ...args),
  });
  const mic = createMicAccess(wc, page, session.admitted);
  wc.session.setPermissionCheckHandler(mic.check);
  wc.session.setPermissionRequestHandler(mic.request);
  wc.ipc.handle("room:command", async (e, cmd, id, ...args) => {
    if (
      !e.senderFrame ||
      e.senderFrame !== wc.mainFrame ||
      e.senderFrame.url !== page
    )
      return false;
    if (switching) return false;
    if (cmd === "armMic") return mic.arm(id, ...args);
    if (cmd === "lan") {
      if (id !== 0 || !onLan || args.length || !session.idle()) return false;
      switching = true;
      try {
        onLan();
      } catch {
        switching = false;
        return false;
      }
      return true;
    }
    if (cmd === "metrics" && args.length === 2 && session.admitted(id, args[0]))
      return stats.sample(args[1]);
    if (cmd === "report") {
      writeClipboard(stats.report());
      return true;
    }
    return session.invoke(cmd, id, ...args);
  });
  wc.on("did-start-navigation", session.leave);
  wc.on("render-process-gone", () => {
    session.leave();
    if (!window.isDestroyed()) window.destroy();
  });
  window.once("closed", session.leave);
  const ready = window.loadURL(page).then(() => {
    if (!window.isDestroyed()) window.show();
  });
  return { window, ready, stats, dispose: session.leave };
}
