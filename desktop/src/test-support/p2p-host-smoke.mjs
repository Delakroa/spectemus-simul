import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { DesktopSupervisor } from "../main/sidecars.mjs";
import jsQR from "jsqr";
import { createDirectHostIdentity } from "../main/direct-invite.mjs";
import { parseP2pInvitation } from "../main/p2p-invite.mjs";
import { openP2pHostWindow } from "../main/p2p-host-window.mjs";

const scratch = mkdtempSync(join(tmpdir(), "spectemus-p2p-invite-"));
app.setPath("userData", scratch);
app.on("window-all-closed", () => {});
let win,
  stage = "start";
async function smoke() {
  await app.whenReady();
  for (const flag of [undefined, "true", "0"])
    assert(!openP2pHostWindow({ env: { SPECTEMUS_P2P_PROBE: flag } }));
  const identity = createDirectHostIdentity();
  let copy;
  const entry = openP2pHostWindow({
    env: { SPECTEMUS_P2P_PROBE: "1" },
    loadIdentity: async () => identity,
    writeClipboard: (text) => {
      copy = text;
    },
  });
  win = entry.window;
  const wc = win.webContents;
  const run = (script) => wc.executeJavaScript(script);
  const until = async (script) => {
    for (let i = 0; i < 80; i++) {
      if (win.isVisible() && (await run(script))) return;
      await wait(60);
    }
    throw Error("timeout");
  };
  const button = async (id) => {
    await until(`document.getElementById("${id}")?.offsetWidth>0`);
    await run(`document.getElementById("${id}").click()`);
  };
  stage = "window";
  await button("start");
  await until("document.getElementById('copy').offsetWidth>0");
  assert(!copy);
  assert(
    await run(
      "typeof require==='undefined' && !spectemusP2pHost.consume && !spectemusP2pHost.discovery",
    ),
  );
  stage = "copy";
  await button("copy");
  await until(
    "document.getElementById('notice').textContent==='Ссылка скопирована'",
  );
  const first = copy;
  const expectedHostFingerprint = identity.summary().hostFingerprint;
  assert(
    (await run("document.getElementById('fingerprint').textContent")) ===
      expectedHostFingerprint,
  );
  assert(!(await run("document.body.innerText")).includes(first));
  stage = "QR";
  await button("qr");
  await until("document.getElementById('canvas').offsetWidth>0");
  await wait(250);
  const rect = await run(`(()=>{
    const r=document.getElementById("canvas").getBoundingClientRect();
    return {x:Math.floor(r.x),y:Math.floor(r.y),width:Math.ceil(r.width),height:Math.ceil(r.height)};
  })()`);
  const image = await wc.capturePage(rect);
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  const scale = Math.sqrt(bitmap.length / (4 * width * height));
  // Black and white only: BGRA has the same luminance as RGBA here.
  const decoded = jsQR(
    new Uint8ClampedArray(bitmap),
    width * scale,
    height * scale,
  );
  assert(decoded && decoded.data === first);
  const verified = parseP2pInvitation(decoded.data, {
    expectedHostFingerprint,
  });
  stage = "rotation";
  await button("hide");
  assert(await run("document.getElementById('canvas').width===0"));
  await button("issue");
  await until(
    `spectemusP2pHost.snapshot().then(s=>s.inviteId!=="${verified.inviteId}")`,
  );
  await button("copy");
  await until(
    "document.getElementById('notice').textContent==='Ссылка скопирована'",
  );
  assert(
    first !== copy &&
      parseP2pInvitation(copy, { expectedHostFingerprint }).roomId ===
        verified.roomId,
  );
  stage = "revoke";
  await button("qr");
  await until("document.getElementById('canvas').offsetWidth>0");
  await run(
    "spectemusP2pHost.snapshot().then(s=>spectemusP2pHost.revoke(s.inviteId))",
  );
  await until(
    "document.getElementById('canvas').width===0 && document.getElementById('copy').offsetWidth===0",
  );
  await button("stop");
  await until("document.getElementById('start').offsetWidth>0");
  stage = "desktop bootstrap";
  process.env.SPECTEMUS_P2P_PROBE = "1";
  let starts = 0;
  DesktopSupervisor.prototype.start = async () => {
    starts++;
    throw Error("unexpected LAN start");
  };
  await import("../main/main.mjs");
  const second = () => BrowserWindow.getAllWindows().find((w) => w !== win);
  for (let i = 0; i < 80 && !second()?.isVisible(); i++) await wait(60);
  assert.equal(BrowserWindow.getAllWindows().length, 2);
  const main = second();
  assert(
    main.isVisible() &&
      main.webContents.getURL().endsWith("/direct-p2p-host.html"),
  );
  assert(
    await main.webContents.executeJavaScript(
      "spectemusP2pHost.snapshot().then(s=>s.phase==='idle')",
    ),
  );
  assert.equal(starts, 0);
  assert(!existsSync(join(scratch, "runtime")));
  console.log(
    "PASS: flag, sandbox, copy, QR screen decode, rotation, revoke, stop, isolated desktop bootstrap",
  );
}

async function run() {
  let status = 1;
  try {
    await smoke();
    status = 0;
  } catch (error) {
    console.error("P2P host smoke failed", stage, error.name);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await rm(scratch, { force: true, recursive: true, maxRetries: 3 }).catch(
      () => {},
    );
    app.exit(status);
  }
}
void run();
