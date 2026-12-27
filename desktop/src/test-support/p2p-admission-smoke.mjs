import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { buildWire } from "./build-p2p.mjs";
import { localNetwork } from "./p2p-local-network.mjs";
import { createClipFixtures, checkLocalClip } from "./p2p-file-smoke.mjs";
import {
  openP2pHostWindow,
  openP2pGuestWindow,
} from "../main/p2p-host-window.mjs";
import { openWire } from "../main/p2p-wire.mjs";
import { createDirectHostIdentity } from "../main/direct-invite.mjs";
import { createProbeAccess } from "../main/p2p-access.mjs";
const dir = mkdtempSync(join(tmpdir(), "spectemus-p2p-admission-"));
// Decode and measure audio normally, but never play test tones on real speakers.
app.commandLine.appendSwitch("mute-audio");
app.on("web-contents-created", (_e, contents) => contents.setAudioMuted(true));
app.setPath("userData", dir);
app.on("window-all-closed", () => {});
let stage = "start",
  network;
const states = { host: [], guest: [] };
const fileMode = process.argv.includes("--file");
const long = fileMode && process.argv.includes("--long");
const adaptive = fileMode && process.argv.includes("--adaptive");
const recovery = fileMode && process.argv.includes("--recovery");
const videoMode = fileMode || process.argv.includes("--video");
const counts = { bytes: 0, packets: 0, acks: 0 };

async function smoke() {
  await app.whenReady();
  const fixtures =
    fileMode &&
    createClipFixtures(
      dir,
      long ? 145 : adaptive || recovery ? 68 : 30,
      recovery,
    );
  const routes = { guest: 0, host: 0 };
  let offline;
  let constrained = false;
  network = await localNetwork();
  const page = await buildWire({ dir, local: network });
  let shortLease = false;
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
        receive: (bytes) => {
          if (role === "guest") {
            counts.bytes += bytes.length - 8;
            counts.packets++;
            // A single packet can be in flight. Delay only the guest's data
            // delivery; real MSE appends, ACKs and route checks still run.
            if (constrained)
              return wait(30 + (bytes.length * 8) / 225).then(() =>
                options.receive(bytes),
              );
          } else counts.acks++;
          return options.receive(bytes);
        },
        onClose: (reason) => {
          states[role].push(reason);
          options.onClose(reason);
        },
      },
      {
        page,
        origins: [network.signal],
        accessForSession: (_session, lease) =>
          createProbeAccess({
            env,
            consent: true,
            lease,
            expiresAt:
              shortLease && role === "guest"
                ? Date.now() + 6000
                : lease.hardDeadline,
            observeRoute: () =>
              role === offline
                ? null
                : {
                    verified: true,
                    signature:
                      stable || role === "host"
                        ? "bench" + routes[role]
                        : "changed",
                    vpn: false,
                    addresses,
                  },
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
    if (!recovery)
      for (const win of [host, guest])
        await js(win, "el('recover').checked=false");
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
  assert.equal(counts.bytes, 0);
  assert(await js(host, "!document.getElementById('choose').offsetWidth"));
  assert(await js(host, "!document.getElementById('broadcast').offsetWidth"));
  assert(
    await js(
      host,
      "spectemusP2pHost.sendPart('wrong',0,new Uint8Array([0])).then(v=>v===false)",
    ),
  );
  await button(host, "allow");
  await until(
    async () =>
      (await state(host)) === "ADMITTED" && (await state(guest)) === "ADMITTED",
  );
  if (videoMode) {
    stage = "first video";
    const stats = () =>
      js(
        guest,
        `(()=>{
      const v=document.getElementById("video");
      return {time:v.currentTime,frames:v.getVideoPlaybackQuality().totalVideoFrames,
        start:v.buffered.length?v.buffered.start(0):0,
        end:v.buffered.length?v.buffered.end(v.buffered.length-1):0,
        width:v.videoWidth,height:v.videoHeight,audio:v.webkitAudioDecodedByteCount,ended:v.ended};
    })()`,
      );
    const show =
      fileMode &&
      checkLocalClip({ host, guest, js, until, button, fixtures, counts });
    if (show) {
      stage = "file preview and controls";
      await show.preview();
    } else await button(host, "broadcast");
    await until(async () => (await stats()).frames > 5, 8000);
    if (recovery) {
      const position = () =>
        js(host, "document.querySelector('#localPreview video').currentTime");
      const hostId = () =>
        js(host, "spectemusP2pHost.snapshot().then(s=>s.connection.mediaId)");
      for (const action of ["play", "pause", "seek", "cancel"]) {
        stage = "drop " + action;
        if (action === "play") {
          // Stall the display only: the guest still appends and acknowledges data.
          await until(async () => (await show.displayed()) >= 18, 9000);
          await js(guest, "el('video').pause()");
          await until(async () => {
            const s = await stats();
            return s.end - s.time > 5;
          }, 7000);
        }
        if (action === "pause") await button(host, "pause");
        if (action === "seek") {
          await show.seek(4);
          await until(async () => (await position()) > 4.65);
        }
        const displayed = await show.displayed();
        const before = await position(),
          oldId = await hostId();
        const started = performance.now();
        offline = action === "pause" ? "host" : "guest";
        routes[offline]++;
        await until(
          async () =>
            (await state(host)) === "RECOVERING" &&
            (await state(guest)) === "RECOVERING",
          10000,
        );
        assert(
          await js(
            guest,
            "!el('still').hidden && el('video').hidden && !el('video').getAttribute('src')",
          ),
        );
        assert(
          await js(
            host,
            "el('pause').disabled && el('seek').disabled && !el('previewVideo').hidden",
          ),
        );
        const saved = await position(),
          bytes = counts.bytes;
        await wait(action === "play" ? 3200 : 1200);
        assert.equal(await position(), saved);
        assert.equal(counts.bytes, bytes);
        if (action === "play") {
          console.log(
            "checkpoint",
            JSON.stringify({ before, displayed, saved }),
          );
          assert(before - displayed > 4);
          assert(saved <= displayed + 0.25 && saved >= displayed - 1.6);
        }
        if (action === "seek") {
          // Previous scene still visible: the host's seek takes precedence.
          console.log(
            "seek checkpoint",
            JSON.stringify({ before, displayed, saved }),
          );
          assert(displayed >= 15 && saved >= 4 && saved < 4.5);
        }
        if (action === "pause") assert.equal(saved, before);
        if (action === "cancel") {
          console.log(
            "cancel checkpoint",
            JSON.stringify({ before, displayed, saved }),
          );
          assert(saved <= displayed + 0.25 && saved >= displayed - 1.6);
        }
        if (action === "cancel") {
          await button(host, "cancel");
          offline = undefined;
          await show.released();
          await wait(2500);
          assert.equal(await state(guest), "RECOVERING");
          assert.equal(counts.bytes, bytes);
          await button(guest, "stop");
          const stopped = attempts;
          await wait(2600);
          assert.equal(counts.bytes, bytes);
          assert.equal(attempts, stopped);
          assert.equal(await state(host), "OFF");
          assert.equal(await state(guest), "OFF");
          assert.equal(network.stats().sockets, 0);
          stage = "explicit disconnect";
          await button(host, "stop");
          await button(host, "start");
          await meet();
          await button(host, "allow");
          await show.start("play");
          await until(async () => (await stats()).time > 0.6, 8000);
          stage = "peer leave notification";
          await button(host, "cancel");
          await until(async () => (await state(guest)) === "PEER_LEFT", 3000);
          assert(
            await js(
              guest,
              "el('movie').hidden && !el('video').getAttribute('src')",
            ),
          );
          console.log("PASS recovery", JSON.stringify({ states, attempts }));
          return;
        }
        stage = "rejoin " + action;
        offline = undefined;
        const online = performance.now();
        await until(
          async () =>
            (await state(host)) === "ADMITTED" &&
            (await state(guest)) === "ADMITTED",
          20000,
        );
        assert.notEqual(await hostId(), oldId);
        stage = "frames " + action;
        if (action === "play") {
          await until(async () => (await stats()).time > 0.05, 8000);
          const first = await show.displayed();
          console.log("visible after recovery", first);
          assert(first <= displayed + 0.25 && first >= displayed - 1.75);
        }
        await until(async () => (await stats()).time > 0.8, 8000);
        if (action === "seek") {
          const scene = await show.displayed();
          assert(scene >= 4 && scene < 6);
        }
        assert(
          await js(
            guest,
            "el('still').hidden && !el('video').hidden && !el('video').muted",
          ),
        );
        if (action === "pause") {
          assert.equal(await position(), saved);
          await button(host, "pause");
        }
        await until(async () => (await position()) > saved + 0.5);
        stage = "sound " + action;
        if (action === "pause")
          await until(async () => (await stats()).time > 3);
        await show.tone();
        const playback = await stats();
        assert(
          playback.frames > 4 && playback.audio > 0 && counts.bytes > bytes,
        );
        assert.equal(network.stats().sockets, 0);
        console.log(
          "resumed",
          action,
          JSON.stringify({
            before,
            saved,
            offlineMs: online - started,
            onlineMs: performance.now() - online,
            playback,
          }),
        );
      }
    }
    stage = "video end";
    if (adaptive) {
      stage = "adaptive playback";
      await show.adaptive(stats, (weak) => {
        constrained = weak;
      });
      assert.equal(attempts, 2);
      assert.equal(network.stats().sockets, 0);
      stage = "video end";
    }
    if (long) {
      assert(
        await js(
          host,
          "!!el('time').offsetWidth && el('time').textContent.startsWith('До закрытия комнаты')",
        ),
      );
      for (const mark of [30, 65, 100, 125]) {
        stage = "continuous playback " + mark;
        await until(async () => (await stats()).time >= mark, 45000);
        const sample = await stats();
        console.log("window", JSON.stringify({ ...sample, ...counts }));
        assert(sample.start > 0 && sample.end - sample.start < 26);
        assert.equal(attempts, 2);
        assert.equal(network.stats().sockets, 0);
      }
      assert(counts.packets > 192 && counts.bytes > 3 * 1024 * 1024);
    }
    await until(async () => (await stats()).ended, adaptive ? 36000 : 20000);
    const result = await stats();
    console.log("clip", JSON.stringify({ ...result, ...counts }));
    assert(
      result.frames > 60 &&
        result.time > 11 &&
        result.width === (fileMode ? 1280 : 640) &&
        result.height === (fileMode ? 720 : 360) &&
        result.audio > 0,
    );
    assert.equal(counts.packets, counts.acks);
    if (show) {
      await show.released();
      stage = "file ends before clip budget";
      await restart();
      await button(host, "allow");
      await show.start("tail");
      await until(async () => (await stats()).ended, 8500);
      const tail = await stats();
      assert(tail.frames > 10 && tail.time > 2 && tail.time < 4);
      await show.released();
      await until(() => counts.packets === counts.acks);
      console.log("source ended", JSON.stringify(tail));
      if (adaptive) {
        stage = "shorter than startup reserve";
        await restart();
        await button(host, "allow");
        await show.start("short");
        await until(async () => (await stats()).ended, 6500);
        const short = await stats();
        assert(short.frames > 2 && short.time > 0.4 && short.time < 1.6);
        console.log("short tail", JSON.stringify(short));
      }
    }
    assert.equal(network.stats().sockets, 0);
    for (const action of ["cancel", "timeout", "route"]) {
      shortLease = action === "timeout";
      stage = "restart " + action;
      await restart();
      await button(host, "allow");
      if (show) await show.start(action);
      else await button(host, "broadcast");
      await until(async () => (await stats()).time > 1, 8500);
      stage = "interrupt " + action;
      if (action === "route") stable = false;
      else if (action === "cancel") await button(host, "cancel");
      await until(async () => {
        const [h, g] = await Promise.all([state(host), state(guest)]);
        if (action === "timeout")
          return g === "DENIED" && ["LINK_LOST", "NOT_DIRECT"].includes(h);
        return action === "route"
          ? g === "ROUTE_CHANGED" && ["LINK_LOST", "NOT_DIRECT"].includes(h)
          : h === "OFF" && ["LINK_LOST", "NOT_DIRECT"].includes(g);
      }, 7500);
      await until(
        async () =>
          (await js(
            guest,
            "!document.getElementById('video').getAttribute('src') && document.getElementById('movie').hidden",
          )) &&
          (await js(host, "document.getElementById('previewVideo').hidden")),
      );
      const after = counts.bytes;
      if (show) await show.released();
      await wait(850);
      assert.equal(counts.bytes, after);
      assert.equal(network.stats().sockets, 0);
      console.log("stopped", action);
    }
    console.log("PASS", JSON.stringify({ states, ...network.stats() }));
    return;
  }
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
      JSON.stringify({ states, counts, ...network?.stats() }),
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
