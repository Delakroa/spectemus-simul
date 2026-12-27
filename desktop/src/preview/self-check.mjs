import { P2P_BUILD, P2P_VERSION } from "./diagnostics.mjs";
// Offline probe of the actual packaged windows. No saved keys or public nodes.
import { app } from "electron";
import assert from "node:assert/strict";

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createDirectHostIdentity } from "../main/direct-invite.mjs";

export const identity = createDirectHostIdentity;
let invitation;
export function capture(value) {
  invitation = value;
}
export function noNetwork({ onClose }) {
  return {
    close() {
      onClose("CLOSED");
    },
  };
}

export async function verify(win, stats, switched) {
  const full = typeof switched === "function";
  const root = app.getAppPath();
  if (full) {
    assert(existsSync(join(root, "src/main/main.mjs")));
    if (app.isPackaged) {
      assert(existsSync(join(process.resourcesPath, "sidecars")));
      assert(existsSync(join(process.resourcesPath, "frontend/index.html")));
    }
  } else {
    assert(app.isPackaged && app.getName() === "Spectemus Simul P2P RC");
    assert(!existsSync(join(root, "src/main/main.mjs")));
    assert(!existsSync(join(process.resourcesPath, "sidecars")));
  }
  assert.equal(app.getVersion(), P2P_VERSION);
  for (const resource of [
    "dist/room.js",
    "dist/room.html",
    "dist/room.css",
    "src/main/together-preload.cjs",
    "dist/p2p-wire.js",
    "dist/p2p-wire.html",
    "src/main/p2p-wire-preload.cjs",
  ])
    assert(existsSync(join(root, resource)));
  if (app.isPackaged)
    for (const excluded of ["src/test-support", "src/main/p2p-video.test.mjs"])
      assert(!existsSync(join(root, excluded)));
  async function until(fn) {
    for (let i = 0; i < 120; i++) {
      if (await fn()) return;
      await wait(50);
    }
    throw Error("NOT_READY");
  }
  const run = (script) => win.webContents.executeJavaScript(script, true);
  const visible = (id) =>
    until(() => run("!!document.getElementById('" + id + "')?.offsetWidth"));
  const click = async (id) => {
    await visible(id);
    await run("document.getElementById('" + id + "').click()");
  };
  assert(
    await run(
      "typeof require==='undefined' && !window.wire && !!window.spectemusRoom && window.spectemusRoom.canLan === " +
        full,
    ),
  );
  await visible("buildVersion");
  assert.equal(
    await run("document.getElementById('buildVersion').textContent"),
    P2P_BUILD,
  );
  await click("create");
  await click("copy");
  if (full) {
    assert(!(await run("document.getElementById('openLan')")));
    assert.equal(await run("window.spectemusRoom.invoke('lan',0)"), false);
    assert(!switched());
  }
  await until(() => !!invitation);
  await click("qr");
  await visible("qrCode");
  assert.equal(JSON.parse(stats.report()).attempts, 1);
  await click("leave");
  await visible("link");
  await run(
    "document.getElementById('link').value=" +
      JSON.stringify(invitation) +
      ";void 0",
  );
  await click("join");
  await visible("confirm");
  assert(await run("!document.getElementById('link')"));
  assert.equal(JSON.parse(stats.report()).attempts, 0);
  await click("leave");
  await visible("create");
  if (full) {
    assert.equal(
      await run("window.spectemusRoom.invoke('lan',0,'extra')"),
      false,
    );
    await click("openLan");
    await until(switched);
    assert.equal(await run("window.spectemusRoom.invoke('lan',0)"), false);
  }
  console.log(
    "Preview: one window, invite, automatic wait, QR, guest verification, leave",
  );
  writeFileSync(
    join(
      app.getPath("userData"),
      full ? "desktop-check.ok" : "preview-check.ok",
    ),
    P2P_BUILD,
    {
      flag: "wx",
    },
  );
}
