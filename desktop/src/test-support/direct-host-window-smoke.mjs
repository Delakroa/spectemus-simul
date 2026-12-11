import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app } from "electron";
import { createDirectGuestServer } from "../main/direct-guest-server.mjs";
import {
  createDirectHostIdentity,
  parseDirectInvitation,
} from "../main/direct-invite.mjs";
import {
  createDirectHostCertificate,
  resolveDirectKeytool,
} from "../main/direct-host-certificate.mjs";
import { openDirectHostWindow } from "../main/direct-host-window.mjs";

async function eventually(check) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail("Direct host window did not reach expected state");
}

async function smoke() {
  await app.whenReady();
  const temp = await mkdtemp(join(tmpdir(), "spectemus-direct-host-ui-"));
  const clipboard = [];
  let server;
  const identity = createDirectHostIdentity();
  const entry = openDirectHostWindow({
    loadIdentity: async () => identity,
    makeCertificate: (signal) =>
      createDirectHostCertificate(
        resolveDirectKeytool({ packaged: false }),
        signal,
        temp,
      ),
    writeClipboard: (text) => clipboard.push(text),
    interfaces: () => ({ en: [{ address: "192.168.10.8", internal: false }] }),
    createTransport: (options) => {
      const transport = createDirectGuestServer(options);
      server = transport.getServerForNativeTransport();
      return transport;
    },
    bindServer: async (target, options, signal) => {
      assert.equal(options.bind, "192.168.10.8");
      target.listen({ host: "127.0.0.1", port: 0, signal });
      await once(target, "listening", { signal });
    },
  });
  try {
    await eventually(() => entry.window.isVisible());
    const contents = entry.window.webContents;
    const exec = (script) => contents.executeJavaScript(script);
    await eventually(() => exec("!document.querySelector('#start').disabled"));
    assert.equal(server, undefined);
    assert.equal(await exec("typeof require"), "undefined");
    assert.equal(await exec("typeof window.spectemusGuest"), "undefined");
    await exec(
      "document.querySelector('#public-address').value = '1.1.1.1'; document.querySelector('#setup').requestSubmit();",
    );
    await eventually(() => exec("!document.querySelector('#room').hidden"));
    assert.equal(server.listening, true);
    await exec("document.querySelector('#invitations button').click();");
    await eventually(() => clipboard.length === 1);
    await exec("document.querySelector('#copy-fingerprint').click();");
    await eventually(() => clipboard.length === 2);
    const fingerprint = identity.summary().hostFingerprint;
    assert.equal(clipboard[1], fingerprint);
    assert.equal(
      parseDirectInvitation(clipboard[0], {
        expectedHostFingerprint: fingerprint,
      }).summary().hostFingerprint,
      fingerprint,
    );
    const snapshot = await exec("window.spectemusDirectHost.snapshot()");
    assert.equal(JSON.stringify(snapshot).includes(clipboard[0]), false);
    assert.equal(
      (await exec("document.body.innerText")).includes(clipboard[0]),
      false,
    );
    const closed = once(server, "close");
    entry.window.destroy();
    await closed;
    assert.equal(server.listening, false);
    assert.deepEqual(await readdir(temp), []);
    console.log(
      "Direct host window, isolated IPC, signed invitation, clipboard separation and close cleanup: OK",
    );
  } finally {
    await entry.dispose();
    await rm(temp, { recursive: true, force: true });
  }
}

void smoke().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
