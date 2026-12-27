import { createClipFixtures, checkLocalClip } from "./p2p-file-smoke.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { buildWire } from "./build-p2p.mjs";
import { localNetwork } from "./p2p-local-network.mjs";
import { openTogetherWindow } from "../main/together-window.mjs";
import { openWire } from "../main/p2p-wire.mjs";
import { createDirectHostIdentity } from "../main/direct-invite.mjs";
import { createProbeAccess } from "../main/p2p-access.mjs";
const dir = mkdtempSync(join(tmpdir(), "spectemus-p2p-ui-"));
// Decode and measure audio normally, but never play test tones on real speakers.
app.commandLine.appendSwitch("mute-audio");
app.on("web-contents-created", (_e, contents) => contents.setAudioMuted(true));
app.setPath("userData", dir);
app.on("window-all-closed", () => {});
let net, host, guest, link;
const run = (w, code) => w.window.webContents.executeJavaScript(code, true);
async function until(w, expr, label) {
  for (let i = 0; i < 200; i++) {
    if (await run(w, expr)) return;
    await wait(100);
  }
  throw Error("Not ready: " + label);
}
const item = (id) => "document.getElementById('" + id + "')";
const visible = (w, id) => until(w, item(id) + "?.offsetWidth", id);
async function click(w, id) {
  await visible(w, id);
  await run(w, item(id) + ".click()");
}
async function capture(w, key) {
  if (process.env.SPECTEMUS_UI_CAPTURE)
    writeFileSync(
      join(process.env.SPECTEMUS_UI_CAPTURE, key + ".png"),
      (await w.window.webContents.capturePage()).toPNG(),
    );
}
async function smoke() {
  await app.whenReady();
  const file = process.argv.includes("--file");
  const fixtures = file && createClipFixtures(dir, 18);
  net = await localNetwork();
  const page = await buildWire({ dir, local: net });
  const addresses = Object.values(networkInterfaces())
    .flat()
    .map((i) => i.address);
  const options = {
    loadIdentity: createDirectHostIdentity,
    writeClipboard: (text) => {
      link = text;
    },
    connect: (opts) =>
      openWire(opts, {
        page,
        origins: [net.signal],
        accessForSession: (_session, lease) =>
          createProbeAccess({
            env: opts.env,
            consent: true,
            lease,
            expiresAt: lease.hardDeadline,
            observeRoute: () => ({
              verified: true,
              signature: "bench",
              vpn: false,
              addresses,
            }),
          }),
      }),
  };
  host = openTogetherWindow({
    ...options,
    onLan() {
      throw Error("unexpected LAN");
    },
  });
  guest = openTogetherWindow(options);
  await Promise.all([host.ready, guest.ready]);
  for (const w of [host, guest]) assert(w.window.webContents.isAudioMuted());
  console.log("Bench audio muted on both windows");
  await visible(host, "create");
  await capture(host, "home");
  await click(host, "create");
  await click(host, "copy");
  assert(!!link);
  assert.equal(JSON.parse(host.stats.report()).attempts, 1);
  await visible(guest, "link");
  await run(guest, item("link") + ".value=" + JSON.stringify(link) + ";void 0");
  await click(guest, "join");
  await visible(guest, "confirm");
  assert.equal(JSON.parse(guest.stats.report()).attempts, 0);
  assert(
    (await run(guest, item("fingerprint") + ".textContent")) ===
      (await run(host, item("fingerprint") + ".textContent")),
  );
  await click(guest, "confirm");
  await visible(host, "allow");
  await visible(guest, "comparison");
  const code = (w) => run(w, item("comparison") + ".textContent");
  assert(
    (await code(host)).length === 9 &&
      (await code(host)) === (await code(guest)),
  );
  assert(!(await run(host, item("choose") + ".offsetWidth")));
  assert(!(await run(guest, item("choose"))));
  await click(host, "allow");
  await visible(host, "broadcast");
  await capture(host, "ready");
  const repeat = process.argv.includes("--repeat");
  if (repeat) {
    assert(file);
    await click(host, "broadcast");
    await until(
      guest,
      "document.querySelector('video').currentTime>1",
      "first playback",
    );
    for (const [w, media, button, slider] of [
      [host, "monitorVideo", "monitorSound", "monitorVolume"],
      [guest, "video", "sound", "volume"],
    ]) {
      assert(w.window.webContents.isAudioMuted());
      await until(w, item(media) + ".currentTime>0", "demo playing");
      assert(
        await run(
          w,
          item(media) + ".muted && " + item(media) + ".volume===0.1",
        ),
      );
      await click(w, button);
      assert(await run(w, item(media) + ".muted===false"));
      await run(
        w,
        item(slider) +
          ".value='0.15';" +
          item(slider) +
          ".dispatchEvent(new Event('input'))",
      );
      assert(await run(w, item(media) + ".volume===0.15"));
      await click(w, button);
      assert(await run(w, item(media) + ".muted"));
    }
    console.log("Both test tones start muted, volume and mute verified.");
    await visible(host, "choose");
    await until(
      guest,
      "document.querySelector('video').ended && document.querySelector('video').currentTime>11",
      "full first movie",
    );
    for (const side of [host, guest])
      assert.equal(JSON.parse(side.stats.report()).completedTransfers, 1);
    await until(
      host,
      "document.querySelector('#monitorVideo').ended && document.querySelector('#monitorVideo').currentTime>11",
      "full first monitor",
    );
    console.log("First clip played to the end; picker restored.");
    if (process.argv.includes("--idle")) {
      await wait(67000);
      console.log("67 seconds idle");
    }
    assert.equal(JSON.parse(host.stats.report()).attempts, 1);
    await visible(host, "choose");
  }
  if (file) {
    for (const w of [host, guest])
      await run(w, "window.el=id=>document.getElementById(id);void 0");
    const clip = checkLocalClip({
      host: host.window,
      guest: guest.window,
      fixtures,
      js: (win, code) => win.webContents.executeJavaScript(code, true),
      until: async (test) => {
        for (let i = 0; i < 120; i++) {
          if (await test()) return;
          await wait(50);
        }
        throw Error("Not ready: local clip");
      },
    });
    await clip.start("movie");
    await visible(host, "pause");
    await click(host, "pause");
    await until(
      host,
      "document.querySelector('#localPreview video').paused",
      "pause",
    );
    await click(host, "pause");
    await until(
      host,
      "!document.querySelector('#localPreview video').paused",
      "resume",
    );
    console.log("MP4: file selection, pause and resume");
  } else await click(host, "broadcast");
  await until(
    guest,
    "(()=>{const v=document.querySelector('video');return !v.ended && v.currentTime>2 && v.getVideoPlaybackQuality().totalVideoFrames>10 && v.webkitAudioDecodedByteCount>0})()",
    "decoded movie",
  );
  if (file) {
    const sample = async () => {
      const [local, remote] = await Promise.all([
        run(
          host,
          "(document.querySelector('#monitorVideo')??document.querySelector('#localPreview video')).currentTime",
        ),
        run(guest, "document.querySelector('#video').currentTime"),
      ]);
      return Math.round((local - remote) * 1000);
    };
    const differences = [];
    for (let i = 0; i < 8; i++) {
      differences.push(await sample());
      await wait(400);
    }
    console.log("Host minus guest, ms:", JSON.stringify(differences));
    assert(Math.max(...differences.map(Math.abs)) < 350);
    assert(
      await run(
        host,
        "document.querySelector('#monitorVideo').webkitAudioDecodedByteCount>0 && !document.querySelector('#monitorVideo').muted",
      ),
    );
    assert(
      host.window.webContents.isAudioMuted() &&
        guest.window.webContents.isAudioMuted(),
    );
  }
  await capture(guest, "watch");
  await capture(host, "host");
  assert(
    await run(
      guest,
      "document.getElementById('sound').getBoundingClientRect().bottom<=innerHeight",
    ),
  );
  console.log("Guest: frames and audio decoded, button test");
  if (repeat) {
    assert(await run(host, item("monitorVideo") + ".volume===0.7"));
    assert(
      await run(
        guest,
        item("video") + ".volume===0.4 && " + item("video") + ".muted",
      ),
    );
  }
  await click(guest, "sound");
  assert(await run(guest, item("video") + ".muted===false"));

  await click(guest, "sound");
  if (repeat) {
    await visible(host, "choose");
    await until(
      guest,
      "document.querySelector('video').ended && document.querySelector('video').currentTime>17",
      "full second movie",
    );
    assert.equal(JSON.parse(host.stats.report()).attempts, 1);
    assert.equal(JSON.parse(guest.stats.report()).attempts, 1);
    for (const side of [host, guest])
      assert.equal(JSON.parse(side.stats.report()).completedTransfers, 2);
    await until(
      host,
      "document.querySelector('#monitorVideo').ended && document.querySelector('#monitorVideo').currentTime>17",
      "full second monitor",
    );
    console.log("Second clip played to the end. One admission and two movies.");
  }
  await click(host, "leave");
  await visible(host, "create");
  await click(guest, "leave");
  await visible(guest, "join");
  await click(guest, "create");
  await visible(guest, "copy");
  assert.equal(JSON.parse(guest.stats.report()).role, "host");
  await click(guest, "leave");
  await visible(guest, "create");
  console.log(
    "One-window P2P: verified invitation, code, consent, playback, leave and role switch.",
  );
}
void (async () => {
  let status = 0;
  try {
    await smoke();
  } catch (e) {
    status = 1;
    console.error(
      e.message.startsWith("Not ready:") ? e.message : e.name,
      host?.stats.report(),
      guest?.stats.report(),
    );
  } finally {
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
    net?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => {},
    );
    app.exit(status);
  }
})();
