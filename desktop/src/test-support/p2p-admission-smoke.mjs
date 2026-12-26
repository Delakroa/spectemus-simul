import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { buildWire } from "./build-p2p.mjs";
import { localNetwork } from "./p2p-local-network.mjs";
import {
  openP2pHostWindow,
  openP2pGuestWindow,
} from "../main/p2p-host-window.mjs";
import { openWire } from "../main/p2p-wire.mjs";
import { createDirectHostIdentity } from "../main/direct-invite.mjs";
import { createProbeAccess } from "../main/p2p-access.mjs";
const dir = mkdtempSync(join(tmpdir(), "spectemus-p2p-admission-"));
app.setPath("userData", dir);
app.on("window-all-closed", () => {});
let stage = "start",
  network;
const states = { host: [], guest: [] };

async function smoke() {
  await app.whenReady();
  network = await localNetwork();
  const page = await buildWire({ dir, local: network });
  let link,
    stable = true,
    attempts = 0;
  const env = { SPECTEMUS_P2P_PROBE: "1" };
  const addresses = Object.values(networkInterfaces())
    .flat()
    .map((i) => i.address);
  function connect(options) {
    attempts++;
    const role = options.config.role;
    return openWire(
      {
        ...options,
        onClose: (reason) => {
          states[role].push(reason);
          options.onClose(reason);
        },
      },
      {
        page,
        origins: [network.signal],
        accessForSession: () =>
          createProbeAccess({
            env,
            consent: true,
            expiresAt: Date.now() + 60_000,
            observeRoute: () => ({
              verified: true,
              signature: stable || role === "host" ? "bench" : "changed",
              vpn: false,
              addresses,
            }),
          }),
      },
    );
  }
  const host = openP2pHostWindow({
    env,
    connect,
    loadIdentity: createDirectHostIdentity,
    writeClipboard: (text) => {
      link = text;
    },
  }).window;
  const guest = openP2pGuestWindow({ env, connect }).window;
  const js = (win, expr) => win.webContents.executeJavaScript(expr);
  async function until(fn, ms = 5500) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return;
      await wait(60);
    }
    throw Error("timeout");
  }
  async function button(win, id) {
    await until(
      async () =>
        win.isVisible() &&
        (await js(win, `!!document.getElementById("${id}")?.offsetWidth`)),
    );
    await js(win, `document.getElementById("${id}").click()`);
  }
  async function state(win) {
    const role = win === host ? "host" : "guest";
    const phase = await js(
      win,
      win === host
        ? "spectemusP2pHost.snapshot().then(s=>s.connection.phase)"
        : "spectemusP2pGuest.snapshot().then(s=>s.connection.phase)",
    );
    if (states[role].at(-1) !== phase) states[role].push(phase);
    return phase;
  }
  async function meet() {
    stage = "copy";
    link = undefined;
    await button(host, "copy");
    await until(() => !!link);
    stage = "guest preview";
    const before = attempts;
    await until(() => guest.isVisible());
    assert(
      await js(
        guest,
        "!window.spectemusP2pHost && !window.wire && !window.spectemusP2pGuest.decide",
      ),
    );
    await js(
      guest,
      "document.getElementById('name').value='Гость 1';document.getElementById('link').focus()",
    );
    await guest.webContents.insertText(link);
    await button(guest, "preview");
    await until(() => js(guest, "!document.getElementById('review').hidden"));
    const fp = (win) =>
      js(win, "document.getElementById('fingerprint').textContent");
    assert((await fp(host)) && (await fp(guest)) === (await fp(host)));
    assert.equal(attempts, before);
    stage = "connect";
    await button(host, "wait");
    await button(guest, "confirm");
    await until(async () => {
      const [a, b] = await Promise.all([state(host), state(guest)]);
      return a === "PENDING" && b === "WAITING";
    }, 15500);
    const comparison = (win) =>
      js(win, "document.getElementById('compare').textContent");
    const displayed = await comparison(guest);
    assert(
      displayed.length > 10 && (await comparison(host)).endsWith(displayed),
    );
    await until(() => network.stats().sockets === 0);
  }
  stage = "open host";
  await button(host, "start");
  await meet();
  stage = "approve";
  await button(host, "allow");
  await until(
    async () =>
      (await state(host)) === "ADMITTED" && (await state(guest)) === "ADMITTED",
  );
  stage = "route change";
  stable = false;
  await until(
    async () =>
      (await state(guest)) === "ROUTE_CHANGED" &&
      (await state(host)) === "LINK_LOST",
  );
  stable = true;

  async function restart() {
    await button(guest, "stop");
    await button(host, "stop");
    await button(host, "start");
    await meet();
  }
  await restart();
  stage = "deny";
  await button(host, "deny");
  await until(
    async () =>
      (await state(host)) === "DECLINED" && (await state(guest)) === "DECLINED",
  );
  await restart();
  stage = "revoke";
  await button(host, "revoke");
  // Chromium can remove the selected pair before firing connectionstatechange.
  await until(
    async () =>
      (await state(host)) === "OFF" &&
      ["LINK_LOST", "NOT_DIRECT"].includes(await state(guest)),
  );
  assert(
    !states.guest
      .slice(states.guest.lastIndexOf("WAITING"))
      .includes("ADMITTED"),
  );
  assert(
    await js(
      host,
      "spectemusP2pHost.snapshot().then(s=>s.phase==='revoked' && !s.inviteId)",
    ),
  );
  assert.equal(attempts, 6);
  assert.equal(network.stats().sockets, 0);
  assert(network.stats().events > 0 && network.stats().requests > 0);
  console.log("PASS", JSON.stringify({ states, attempts, ...network.stats() }));
}
async function run() {
  let exit = 1;
  try {
    await smoke();
    exit = 0;
  } catch (e) {
    console.error(
      "FAIL",
      stage,
      e.name,
      JSON.stringify({ states, ...network?.stats() }),
    );
  } finally {
    for (const win of BrowserWindow.getAllWindows())
      if (!win.isDestroyed()) win.destroy();
    network?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => {},
    );
    app.exit(exit);
  }
}
void run();
