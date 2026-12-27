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
import {
  createRouteObserver,
  createRoutedProbeAccess,
} from "../main/p2p-route.mjs";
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
// Exercise the real Windows continuity checks and DIRECT handoff without
// changing this computer's network or allowing any non-loopback discovery.
function routeBench(changedRole) {
  let adapter = "original",
    approved = 0,
    lookups = 0,
    blocked = 0;
  return {
    change() {
      adapter = "replacement";
    },
    counts() {
      return { approved, lookups, blocked };
    },
    access(role, env, lease, authorizePath, addresses) {
      const name = () => (role === changedRole ? adapter : "stable");
      let direct = false;
      const options = {
        network: {
          STUN: "stun:stun.example.invalid:3478",
          SIGNAL: [
            "wss://missing.example.invalid",
            "wss://signal.example.invalid",
          ],
        },
        platform: "win32",
        authorizePath,
        interfaces: () => ({ [name()]: [{ address: "10.1.1.4" }] }),
        path: async (ip) =>
          ip.includes(":") ? null : { name: name(), source: "10.1.1.4" },
        session: {
          resolveProxy: async () => {
            if (direct) blocked++;
            if (role === changedRole) lookups++;
            return direct ? "PROXY blocked" : "DIRECT";
          },
          resolveHost: async (host) => {
            if (direct) blocked++;
            if (role === changedRole) lookups++;
            if (host.startsWith("missing.")) throw Error("DNS");
            return { endpoints: [{ family: "ipv4", address: "1.0.0.1" }] };
          },
        },
      };
      const access = createRoutedProbeAccess(
        (opts) => createProbeAccess({ ...opts, lease }),
        { ...options, env, consent: true, expiresAt: lease.hardDeadline },
        (opts) => createRouteObserver({ ...options, ...opts }),
      );
      return {
        async check(peer) {
          const result = await access.check(peer ? "10.1.1.7" : undefined);
          if (!result) return null;
          assert.deepEqual(result.signals, [options.network.SIGNAL[1]]);
          return { ...result, addresses, signals: [net.signal] };
        },
        peerOnly() {
          direct = access.peerOnly();
          if (direct) approved++;
          return direct;
        },
        close() {
          access.close();
        },
      };
    },
  };
}
async function smoke() {
  await app.whenReady();
  const file = process.argv.includes("--file");
  const liveRoute = process.argv.includes("--route-live");
  const changeHost = process.argv.includes("--route-host");
  const repeat = process.argv.includes("--repeat");
  assert(
    !liveRoute || (file && !repeat),
    "--route-live requires --file without --repeat",
  );
  const routes =
    (process.argv.includes("--route") || liveRoute) &&
    routeBench(changeHost ? "host" : "guest");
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
        accessForSession: (_session, lease, authorizePath) =>
          routes
            ? routes.access(
                opts.config.role,
                opts.env,
                lease,
                authorizePath,
                addresses,
              )
            : createProbeAccess({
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
  const changed = changeHost ? host : guest;
  async function changePath() {
    assert.equal(routes.counts().approved, 2);
    const before = routes.counts().lookups;
    routes.change();
    await visible(changed, "confirmRoute");
    assert.equal(JSON.parse(changed.stats.report()).lastStop, "ROUTE_CHANGED");
    assert(await run(changed, "!document.fullscreenElement"));
    assert.equal(
      JSON.parse(changed.stats.report()).stage,
      "WAITING_FOR_NETWORK_APPROVAL",
    );
    assert.equal(routes.counts().lookups, before);
    console.log(
      "New interface: waiting for explicit approval before proxy or DNS.",
    );
    await click(changed, "confirmRoute");
    await until(
      host,
      "document.body.innerText.includes('Прямая связь')",
      "host rejoined",
    );
    await until(
      guest,
      "document.body.innerText.includes('Прямая связь')",
      "guest rejoined",
    );
    await visible(guest, "sound");
    assert.equal(routes.counts().approved, 4);
    assert.equal(JSON.parse(changed.stats.report()).lastStop, "ROUTE_CHANGED");
    assert(routes.counts().lookups > before);
    assert.equal(routes.counts().blocked, 0);
    console.log("Same room: both peers re-admitted on the confirmed path.");
  }
  if (routes && !liveRoute) await changePath();
  const attempts = [host, guest].map(
    (w) => JSON.parse(w.stats.report()).attempts,
  );
  if (!routes) assert.deepEqual(attempts, [1, 1]);
  function noFurtherSearch() {
    assert.deepEqual(
      [host, guest].map((w) => JSON.parse(w.stats.report()).attempts),
      attempts,
    );
  }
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
    noFurtherSearch();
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
  if (liveRoute) {
    // Model only the DOM fullscreen boundary. Keep the system desktop untouched.
    await run(
      changed,
      `(()=>{
      let expanded = document.getElementById('movie');
      Object.defineProperty(document,'fullscreenElement',{get:()=>expanded});
      document.exitFullscreen=async()=>{expanded=null};
    })()`,
    );
    await changePath();

    assert(await run(host, "!!document.querySelector('#localPreview video')"));
    await until(
      guest,
      "el('video').currentTime>1 && !el('video').paused && el('video').getVideoPlaybackQuality().totalVideoFrames>8 && el('video').webkitAudioDecodedByteCount>0",
      "resumed",
    );
    console.log(
      "Same movie resumed: playing, frames and audio decoded after route approval.",
    );
  }
  if (routes) assert.equal(routes.counts().blocked, 0);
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
    noFurtherSearch();
    for (const side of [host, guest])
      assert.equal(JSON.parse(side.stats.report()).completedTransfers, 2);
    await until(
      host,
      "document.querySelector('#monitorVideo').ended && document.querySelector('#monitorVideo').currentTime>17",
      "full second monitor",
    );
    console.log("Second clip played to the end. No new search between movies.");
  }
  await click(host, "leave");
  await visible(host, "create");
  for (
    let i = 0;
    i < 35 && JSON.parse(guest.stats.report()).lastStop !== "PEER_LEFT";
    i++
  )
    await wait(50);
  assert.equal(JSON.parse(guest.stats.report()).lastStop, "PEER_LEFT");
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
