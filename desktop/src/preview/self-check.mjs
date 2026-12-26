// Offline probe of the actual packaged windows. No saved keys or public nodes.
import { app } from "electron";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createDirectHostIdentity } from "../main/direct-invite.mjs";

export const identity = createDirectHostIdentity;
export function noNetwork() {
  app.exit(3);
  throw Error("UNEXPECTED_CONNECTION");
}

export async function verify(chooser, current, stats) {
  const root = app.getAppPath();
  console.log("Preview: metadata and packaged assets");
  assert(app.isPackaged && app.getName() === "Spectemus P2P Preview");
  for (const resource of [
    "dist/p2p-wire.js",
    "dist/p2p-wire.html",
    "src/main/p2p-wire-preload.cjs",
  ])
    assert(existsSync(join(root, resource)));
  for (const excluded of [
    "src/main/main.mjs",
    "src/test-support",
    "src/main/p2p-video.test.mjs",
  ])
    assert(!existsSync(join(root, excluded)));
  assert(!existsSync(join(process.resourcesPath, "sidecars")));
  async function until(fn) {
    for (let i = 0; i < 120; i++) {
      if (await fn()) return;
      await wait(50);
    }
    throw Error("NOT_READY");
  }
  for (const role of ["host", "guest"]) {
    console.log("Preview: opening", role);
    await chooser.webContents.executeJavaScript(
      `document.getElementById("${role}").click()`,
      true,
    );
    await until(() => current()?.isVisible());
    console.log("Preview: role window visible", role);
    const win = current();
    const run = (script) => win.webContents.executeJavaScript(script, true);
    assert(await run("typeof require==='undefined' && !window.wire"));
    if (role === "host") {
      assert(
        await run("!!window.spectemusP2pHost && !window.spectemusP2pGuest"),
      );
      console.log("Preview: host bridge ready");
      assert(
        await run(
          "window.spectemusP2pHost.snapshot().then(s => s?.phase === 'idle')",
        ),
      );
      await until(() => run("!!el('start').offsetWidth"));
      console.log("Preview: creating invitation");
      await run("el('start').click()");
      console.log("Preview: offline invitation and QR");
      await until(() => run("!!el('qr').offsetWidth"));
      await run("el('qr').click()");
      await until(() => run("!!el('canvas').offsetWidth"));
    } else {
      assert(
        await run("!!window.spectemusP2pGuest && !window.spectemusP2pHost"),
      );
      const issuedAt = Math.floor(Date.now() / 1000);
      console.log("Preview: guest verification");
      const link = identity().createP2pInvitation({
        roomId: randomBytes(16).toString("base64url"),
        issuedAt,
        expiresAt: issuedAt + 120,
      });
      await run(
        `el('name').value='Preview';el('link').value=${JSON.stringify(link)};el('preview').click()`,
      );
      await until(() =>
        run("!!el('confirm').offsetWidth && !el('link').value"),
      );
    }
    assert.equal(JSON.parse(stats.report()).attempts, 0);
    win.close();
    await until(() => !current() && chooser.isVisible());
  }
  console.log("Preview: returning to role selection");
  writeFileSync(join(app.getPath("userData"), "preview-check.ok"), "SPS-764", {
    flag: "wx",
  });
}
