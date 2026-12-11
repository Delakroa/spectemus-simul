import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { createDirectHostIdentity } from "../main/direct-invite.mjs";
import { createTestCertificate } from "./direct-certificates.mjs";

const userData = await mkdtemp(join(tmpdir(), "spectemus-guest-window-smoke-"));
app.setPath("userData", userData);
async function eventually(check) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail("Guest window did not reach expected state");
}

async function smoke() {
  assert.ok(process.argv.includes("--direct-guest"));
  await import("../main/main.mjs");
  await app.whenReady();
  await eventually(() =>
    BrowserWindow.getAllWindows().some((window) => window.isVisible()),
  );
  const windows = BrowserWindow.getAllWindows();
  assert.equal(windows.length, 1);
  const contents = windows[0].webContents;
  assert.ok(contents.getURL().endsWith("/direct-guest.html"));
  const exec = (script) => contents.executeJavaScript(script);
  assert.equal(await exec("typeof window.spectemusGuest"), "object");
  assert.equal(await exec("typeof window.spectemusDesktop"), "undefined");
  assert.equal(await exec("typeof require"), "undefined");
  const { certificate } = await createTestCertificate();
  const identity = createDirectHostIdentity();
  const issued = identity.createInvitation({
    roomId: randomBytes(16).toString("base64url"),
    endpoint: { address: "1.1.1.1", port: 9443 },
    tlsCertificate: certificate,
  });
  const link = issued.getLinkForSharing();
  await exec(
    `document.querySelector("#link").value = ${JSON.stringify(link)}; document.querySelector("#invite").requestSubmit();`,
  );
  await eventually(() => exec("!document.querySelector('#confirm').hidden"));
  assert.equal(
    await exec("document.querySelector('#fingerprint').textContent"),
    identity.summary().hostFingerprint,
  );
  assert.equal(await exec("document.querySelector('#link').value"), "");
  const preview = await exec("window.spectemusGuest.snapshot()");
  assert.deepEqual(Object.keys(preview).sort(), [
    "hostFingerprint",
    "phase",
    "roomId",
  ]);
  await exec("window.spectemusGuest.join('not-the-confirmed-key')");
  assert.equal(
    (await exec("window.spectemusGuest.snapshot()")).phase,
    "confirm",
  );
  await exec("document.querySelector('#reset').click()");
  await eventually(() => exec("!document.querySelector('#invite').hidden"));
  console.log(
    "Guest-only launch, local window, isolated IPC bridge and offline invite confirmation: OK",
  );
  await rm(userData, { recursive: true, force: true });
  app.exit(0);
}

void smoke().catch(async (error) => {
  console.error(error);
  await rm(userData, { recursive: true, force: true }).catch(() => {});
  app.exit(1);
});
