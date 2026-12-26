import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { build } from "esbuild";
import { createProbeAccess } from "../main/p2p-access.mjs";
import { localNetwork } from "./p2p-local-network.mjs";

const scratch = await mkdtemp(join(tmpdir(), "spectemus-p2p-check-"));
app.setPath("userData", scratch);
app.on("window-all-closed", () => {});
const windows = [],
  states = { host: [], guest: [] };
let network;
async function smoke() {
  await app.whenReady();
  network = await localNetwork();
  const { signal, stun } = network;
  const { outputFiles } = await build({
    absWorkingDir: import.meta.dirname,
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `import { startProbe } from "../main/p2p-transport.mjs";
        void window.smoke.config().then(config => {
          window.probe = startProbe({...config,access:window.smoke,onState:({code})=>window.smoke.state(code)});
        });`,
    },
    bundle: true,
    format: "iife",
    write: false,
    platform: "browser",
    plugins: [
      {
        name: "loopback-only",
        setup(b) {
          b.onLoad({ filter: /p2p-network\.mjs$/ }, () => ({
            contents:
              "export const STUN=" +
              JSON.stringify(stun) +
              "; export const SIGNAL=" +
              JSON.stringify([signal]) +
              ";",
          }));
        },
      },
    ],
  });
  const roomId = randomBytes(16).toString("hex"),
    password = randomBytes(32).toString("hex");
  let routeStable = true,
    attempts = 0,
    permissions = 0;
  const addresses = Object.values(networkInterfaces())
    .flat()
    .map((i) => i.address);
  for (const role of ["host", "guest"]) {
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: join(import.meta.dirname, "p2p-smoke-preload.cjs"),
        partition: "probe-" + role,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    windows.push(win);
    const wc = win.webContents;
    wc.setWebRTCIPHandlingPolicy("default_public_and_private_interfaces");
    wc.session.setPermissionRequestHandler((_, __, cb) => {
      permissions++;
      cb(false);
    });
    wc.session.setPermissionCheckHandler(() => false);
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.session.webRequest.onBeforeRequest((d, cb) => {
      const deny =
        !d.url.startsWith("file:") && new URL(d.url).origin !== signal;
      if (deny) attempts++;
      cb({ cancel: deny });
    });
    // Real IPC and expiry checks with an injected, non-system route transition.
    const access = createProbeAccess({
      env: { SPECTEMUS_P2P_PROBE: "1" },
      consent: true,
      expiresAt: Date.now() + 55_000,
      observeRoute: () => ({
        verified: true,
        signature: "local",
        vpn: role === "guest" && routeStable,
        addresses,
      }),
    });
    wc.ipc.handle("probe:config", () => ({ role, roomId, password }));
    wc.ipc.handle("probe:check", access.check);
    wc.ipc.on("probe:close", access.close);
    wc.ipc.on("probe:state", (_, code) => states[role].push(code));
    await win.loadFile(join(import.meta.dirname, "p2p-smoke.html"));
    await wc.executeJavaScript(outputFiles[0].text);
  }
  async function until(predicate, ms) {
    const end = Date.now() + ms;
    while (!predicate() && Date.now() < end) {
      if (
        Object.values(states).some((s) =>
          s.some((c) =>
            ["NOT_DIRECT", "DENIED", "NO_PATH", "INVALID_RESPONSE"].includes(c),
          ),
        )
      )
        break;
      await wait(100);
    }
    assert(predicate(), JSON.stringify({ states, ...network.stats() }));
  }
  await until(
    () => Object.values(states).every((s) => s.at(-1) === "DIRECT"),
    14000,
  );
  assert(network.stats().events > 0 && network.stats().requests > 0);
  await until(() => network.stats().sockets === 0, 4000);
  await wait(1200);
  assert(Object.values(states).every((s) => s.at(-1) === "DIRECT"));
  assert.equal(network.stats().sockets, 0);
  routeStable = false;
  await until(
    () =>
      states.guest.at(-1) === "ROUTE_CHANGED" &&
      states.host.at(-1) === "LINK_LOST",
    8000,
  );
  assert.equal(permissions, 0);
  assert.equal(attempts, 0);
  console.log(
    JSON.stringify({ states, ...network.stats(), permissions, attempts }),
  );
}
async function run() {
  let status = 0;
  try {
    await smoke();
  } catch (error) {
    status = 1;
    console.error(error.name, JSON.stringify({ states, ...network?.stats() }));
  } finally {
    for (const w of windows) if (!w.isDestroyed()) w.destroy();
    network?.close();
    await rm(scratch, { force: true, recursive: true, maxRetries: 3 }).catch(
      () => {},
    );
    app.exit(status);
  }
}
void run();
