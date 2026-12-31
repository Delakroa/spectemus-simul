import { createClipFixtures, checkLocalClip } from "./p2p-file-smoke.mjs";
import { probeWebM } from "./p2p-cadence.mjs";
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
import { configureRoomRendering } from "../main/together-rendering.mjs";
import { openWire } from "../main/p2p-wire.mjs";
import { createDirectHostIdentity } from "../main/direct-invite.mjs";
import { createProbeAccess } from "../main/p2p-access.mjs";
import { END, ACK, DATA, DEMO, readPacket } from "../main/p2p-video-packet.mjs";
import {
  createRouteObserver,
  createRoutedProbeAccess,
} from "../main/p2p-route.mjs";
const dir = mkdtempSync(join(tmpdir(), "spectemus-p2p-ui-"));
// Decode and measure audio normally, but never play test tones on real speakers.
app.commandLine.appendSwitch("mute-audio");
app.on("web-contents-created", (_e, contents) => contents.setAudioMuted(true));
app.setPath("userData", dir);
const rendering = configureRoomRendering(app);
app.on("window-all-closed", () => {});
let net, host, guest, link;
const run = (w, code) => w.window.webContents.executeJavaScript(code, true);
async function until(w, expr, label, timeoutMs = 20000) {
  for (let i = 0; i < timeoutMs / 100; i++) {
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
// Bench only. Preserve profile transitions across sampling and rejoin.
const probes = [];
async function watchEncoder() {
  await run(
    host,
    `(()=>{
    const state=window.encoderBench={draws:0,bytes:0,slices:0,maxSliceGapMs:0,changes:[],
      maxDrawMs:0,slowDraws:0,maxDrawGapMs:0};
    const history=window.encoderHistory=[];
    if (${resumeHold}) {
      // Only force the age signal in the disposable host. The actual
      // source, recorder, buffers and playback feedback stay connected.
      const brake=window.createSourceBrake;
      window.createSourceBrake=(...args)=>{
        const apply=brake(...args);
        return (age,...rest)=>{
          const now=performance.now();
          const force=now<window.holdUntil;
          const held=apply(force?3000:age,...rest);
          if (held && force) window.heldSince??=now;
          if (!held && window.heldSince && !window.heldMs)
            window.heldMs=Math.round(now-window.heldSince);
          return held;
        };
      };
    }
    const captures=window.captureHistory=[];
    const ticks=window.captureTiming=[];
    let tickStart;
    const next=window.nextCaptureTime;
    let captured=0;
    window.nextCaptureTime=(due,finished,fps,started,clock)=>{
      const late=started-due;
      const second=Math.floor((started-tickStart)/1000);
      if(fps===24 && second>=0 && second<900) {
        const bucket=ticks.at(-1)[second]??=[0,0,0];
        bucket[late>=1000/24?2:late>=1000/48?1:0]++;
      }
      const deadline=next(due,finished,fps,started,clock);
      // One missing stretch of actual capture, not a delayed network packet.
      if (${captureGap} && ++captured===11) return deadline+${captureGap};
      return deadline;
    };
    const createQuality=window.createDirectQuality;
    window.createDirectQuality=(...args)=>{
      const q=createQuality(...args);
      const count=window.localVideoCounter();
      state.muxed=0;
      const start=performance.now();
      tickStart=start;
      ticks.push([]);
      const record=(method,profile)=>{
        if(history.length>=128) history.shift();
        history.push([Math.round(performance.now()-start),method,profile,
          Number(document.getElementById("streamQuality").value),q.profile.fps]);
      };
      record("start",q.profile.height);
      for (const key of ["choose","capture","observe","stalled","sample","produced","recorded"]) {
        const call=q[key];
        q[key]=(...params)=>{
          const before=q.profile.height, fps=q.profile.fps;
          const result=call(...params);
          if(key==="recorded") state.muxed=count(params[0]);
          const changed=before!==q.profile.height || fps!==q.profile.fps;
          if (changed || key==="choose") record(key,q.profile.height);
          if (changed) {
            if(state.changes.length>=16) state.changes.shift();
            state.changes.push([key,before,q.profile.height,fps,q.profile.fps]);
          }
          return result;
        };
      }
      return q;
    };
    const draw=CanvasRenderingContext2D.prototype.drawImage;
    let lastDraw;
    CanvasRenderingContext2D.prototype.drawImage=function(...args) {
      if(!(args[0] instanceof HTMLVideoElement)) return draw.apply(this,args);
      const start=performance.now();
      const result=draw.apply(this,args);
      const duration=performance.now()-start;
      state.draws++;
      if(duration>=1000/48) state.slowDraws++;
      state.maxDrawMs=Math.max(state.maxDrawMs,Math.round(duration));
      if(lastDraw!==undefined)
        state.maxDrawGapMs=Math.max(state.maxDrawGapMs,Math.round(start-lastDraw));
      lastDraw=start;
      return result;
    };
    const start=MediaRecorder.prototype.start;
    MediaRecorder.prototype.start=function(...args) {
      if (${competition}) {
        // Recreate concurrent encoding without another network connection.
        // Same fixed load on both builds. Discard output; do not tee the movie.
        state.competition=0;
        const measure=window.localVideoCounter();
        let queue=Promise.resolve();
        const extra=new MediaRecorder(this.stream,{
          mimeType:"video/webm;codecs=vp8,opus", videoBitsPerSecond:2400000,
          audioBitsPerSecond:128000, videoKeyFrameIntervalDuration:500
        });
        extra.ondataavailable=({data})=>{
          queue=queue.then(async()=>{
            if(data.size) state.competition=measure(new Uint8Array(await data.arrayBuffer()));
          }).catch(()=>{state.competitionFailed=true});
        };
        extra.onerror=extra.onstop=()=>{state.competitionFailed=true};
        const timer=setTimeout(()=>start.call(extra,450),14000);
        this.addEventListener("stop",()=>{
          clearTimeout(timer);
          if(extra.state!=="inactive") extra.stop();
        },{once:true});
      }
      // Discard each synthetic frame immediately. No pixel readback. Counts
      // indicate delivery to a second sink, not successful compression.
      if (typeof MediaStreamTrackProcessor === "function") try {
        const track=this.stream.getVideoTracks()[0];
        const processor=new MediaStreamTrackProcessor({track,maxBufferSize:1});
        const reader=processor.readable.getReader();
        const counts=[];
        captures.push(counts);
        state.captured=0;
        const from=performance.now();
        this.addEventListener("stop",()=>void reader.cancel().catch(()=>{}),{once:true});
        void (async()=>{
          try {
            for (;;) {
              const {done,value}=await reader.read();
              if(done) break;
              value.close();
              state.captured++;
              const second=Math.floor((performance.now()-from)/1000);
              if(second>=900) break;
              counts[second]=(counts[second]??0)+1;
            }
          } finally {
            reader.releaseLock();
          }
        })().catch(()=>{state.captured=undefined});
      } catch {
        state.captured=undefined;
      }
      let last = performance.now();
      this.addEventListener("dataavailable",({data})=>{
        if (!data.size) return;
        const now = performance.now();
        state.maxSliceGapMs = Math.max(state.maxSliceGapMs, Math.round(now-last));
        last = now;
        state.slices++;
        state.bytes+=data.size;
      });
      return start.apply(this,args);
    };
  })()`,
  );
}

const profile = process.argv.includes("--load-profile");
const resumeHold = process.argv.includes("--resume-hold");
if (resumeHold) assert(profile && process.argv.includes("--recheck"));
const gapOption = process.argv.find((arg) => arg.startsWith("--capture-gap="));
const captureGap = gapOption ? Number(gapOption.split("=")[1]) : 0;
if (gapOption) assert(profile && [350, 589].includes(captureGap));
const competition = process.argv.includes("--competing-encoder");
// The player clears its SourceBuffer before the bench can report a
// failure. Keep the final events in memory in this synthetic run only.
async function watchDecoder(w, id) {
  await run(
    w,
    `(()=>{
      const v=document.getElementById(${JSON.stringify(id)});
      if (${captureGap}) {
        const probe=window.gapProbe={frames:0,wallMs:0,mediaMs:0};
        let last;
        function frame(now,{mediaTime}) {
          if (last) {
            probe.wallMs=Math.max(probe.wallMs,Math.round(now-last.now));
            probe.mediaMs=Math.max(probe.mediaMs,Math.round(1000*(mediaTime-last.mediaTime)));
          }
          last={now,mediaTime};
          probe.frames++;
          if(mediaTime<3) v.requestVideoFrameCallback(frame);
          else probe.done=true;
        }
        // A preview frame can arrive while the initial reserve is filling.
        // Start once, not on subsequent playing events after a decoder stall.
        v.addEventListener("playing",()=>v.requestVideoFrameCallback(frame),{once:true});
      }
      const events=window.decoderHistory=[];
      const sample=kind=>{
        const b=v.buffered, ranges=[];
        for(let i=0;i<Math.min(5,b.length);i++) ranges.push([b.start(i),b.end(i)]);
        if(b.length>5) ranges.push([b.start(b.length-1),b.end(b.length-1)]);
        if(events.length===12) events.shift();
        events.push([Math.round(performance.now()),kind,v.currentTime,v.readyState,
          v.paused,v.seeking,v.error?.code,b.length,ranges]);
      };
      for(const type of ["playing","waiting","seeking","seeked","pause","error"])
        v.addEventListener(type,()=>sample(type));
      const wait=window.waitForPlaybackRoom;
      window.waitForPlaybackRoom=(...args)=>wait(...args).catch(error=>{
        sample("append-wait-failed");
        throw error;
      });
    })()`,
  );
}
// Only the synthetic fixture bench. Never include a URL, a filename, an
// invitation or page text. A lost renderer must not mask the first failure.
async function failureSnapshot(w) {
  if (!w || w.window.isDestroyed()) return null;
  return Promise.race([
    wait(1200, null, { ref: false }),
    run(
      w,
      `(()=>{
      const read=selector=>{
        const v=document.querySelector(selector);
        if(!v)return null;
        const q=v.getVideoPlaybackQuality(), b=v.buffered;
        const ranges=[];
        for(let i=Math.max(0,b.length-2);i<b.length;i++) ranges.push([b.start(i),b.end(i)]);
        return {position:v.currentTime,duration:v.duration,paused:v.paused,ended:v.ended,
          ready:v.readyState,height:v.videoHeight,frames:q.totalVideoFrames,dropped:q.droppedVideoFrames,
          audio:v.webkitAudioDecodedByteCount,ranges};
      };
      return {visible:!document.hidden,picker:!!document.getElementById("choose")?.offsetWidth,
        source:read("#localPreview video"),monitor:read("#monitorVideo"),viewer:read("#video"),
        decoder:window.decoderHistory};
    })()`,
    ),
  ]);
}
async function samplePlayers() {
  const read = (w, id) =>
    run(
      w,
      `(()=>{
    const v=document.getElementById(${JSON.stringify(id)});
    const q=v.getVideoPlaybackQuality();
    const screen = {at:performance.now(),frames:q.totalVideoFrames-q.droppedVideoFrames,
      seconds:v.currentTime,height:v.videoHeight,audio:v.webkitAudioDecodedByteCount,dropped:q.droppedVideoFrames};
    if (${profile}) {
      let reserveMs = 0;
      const b = v.buffered;
      for (let i=0; i<b.length; i++) {
        if (b.start(i)<=v.currentTime && v.currentTime<b.end(i))
          reserveMs = Math.round((b.end(i)-v.currentTime)*1000);
      }
      screen.output = {visible:!document.hidden,focused:document.hasFocus(),
        width:v.videoWidth,height:v.videoHeight,rate:v.playbackRate,ready:v.readyState,reserveMs};
    }
    if(window.encoderBench) {
      const source=document.querySelector('#localPreview video');
      screen.encoder={...window.encoderBench,
        source:source?.getVideoPlaybackQuality().totalVideoFrames,
        sourceTime:source?.currentTime};
      window.encoderBench.maxSliceGapMs = 0;
      window.encoderBench.maxDrawMs = window.encoderBench.maxDrawGapMs = 0;
      window.encoderBench.changes = [];
    }
    return screen;
  })()`,
    );
  const [monitor, viewer] = await Promise.all([
    read(host, "monitorVideo"),
    read(guest, "video"),
  ]);
  return { monitor, viewer };
}
function cadence(before, after) {
  if (competition) {
    const active = after.monitor.encoder;
    const frames = active.competition - before.monitor.encoder.competition;
    assert(
      !active.competitionFailed && frames > 0,
      "competing encoder lost video",
    );
  }
  const rate = (a, b, key = "frames") =>
    ((b[key] - a[key]) * 1000) / (b.at - a.at);
  const local = rate(before.monitor, after.monitor),
    remote = rate(before.viewer, after.viewer);
  if (profile) {
    const encoder = (p) => ({ ...p.monitor.encoder, at: p.monitor.at });
    const first = encoder(before),
      last = encoder(after);
    const metrics = app.getAppMetrics();
    console.log(
      "LOAD",
      JSON.stringify({
        position: Math.round(after.viewer.seconds),
        sourceFps: Math.round(rate(first, last, "source")),
        sourceTime: last.sourceTime,
        hostDropped: after.monitor.dropped - before.monitor.dropped,
        guestDropped: after.viewer.dropped - before.viewer.dropped,
        hostOutput: after.monitor.output,
        guestOutput: after.viewer.output,
        drawsPerSecond: Math.round(rate(first, last, "draws")),
        trackFps: Math.round(rate(first, last, "captured")),
        muxFps: Math.round(rate(first, last, "muxed")),
        maxDrawMs: last.maxDrawMs,
        maxDrawGapMs: last.maxDrawGapMs,
        drawsOverHalf24HzPeriod: last.slowDraws - first.slowDraws,
        recorderSlices: last.slices - first.slices,
        maxSliceGapMs: last.maxSliceGapMs,
        qualityChanges: last.changes,
        recorderKbps: Math.round((rate(first, last, "bytes") * 8) / 1000),
        hostFps: +local.toFixed(2),
        guestFps: +remote.toFixed(2),
        cpu:
          Math.round(
            metrics.reduce((n, m) => n + m.cpu.percentCPUUsage, 0) * 10,
          ) / 10,
        workingSetsMiB: Math.round(
          metrics.reduce((n, m) => n + m.memory.workingSetSize, 0) / 1024,
        ),
      }),
    );
  }
  return Math.min(local, remote);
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
      adapter = adapter === "original" ? "replacement" : "original";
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
          return {
            deadline: result.deadline,
            addresses,
            signals: [net.signal],
          };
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
  const atStartup = process.argv.includes("--route-start");
  assert(!atStartup || (file && !liveRoute));
  const repeat = process.argv.includes("--repeat");
  assert(
    !liveRoute || (file && !repeat),
    "--route-live requires --file without --repeat",
  );
  const routes =
    (process.argv.includes("--route") || liveRoute || atStartup) &&
    routeBench(changeHost ? "host" : "guest");
  const drift = process.argv.includes("--drift");
  if (drift) assert(file && !repeat && !routes);
  const format = process.argv.includes("--mkv")
    ? "mkv"
    : process.argv.includes("--mov")
      ? "mov"
      : "mp4";
  const field = process.argv.includes("--field-delay");
  const soak = process.argv.includes("--soak");
  const sustain = soak || process.argv.includes("--sustain");
  if (sustain)
    assert(
      file &&
        !repeat &&
        !routes &&
        !drift &&
        !process.argv.includes("--lose-end"),
    );
  const fullHD = process.argv.includes("--full-hd");
  const pressure = process.argv.includes("--encoder-pressure");
  if (pressure)
    assert(
      file &&
        fullHD &&
        field &&
        !routes &&
        !sustain &&
        !process.argv.includes("--recheck"),
    );
  // Full HD switches profiles before the measured interval. Extend its
  // regular fixture by the extra intervals, keeping the same time for
  // those switches and the final EOF checks in both runs.
  const samples = soak ? 149 : 27;
  const intervalMs = 4000;
  const sustainedDuration = fullHD
    ? (field ? 210 : 146) + ((samples - 27) * intervalMs) / 1000
    : soak
      ? 612
      : 126;
  const fixtures =
    file &&
    createClipFixtures(
      dir,
      sustain
        ? sustainedDuration
        : fullHD
          ? field
            ? pressure
              ? 126
              : resumeHold
                ? 260
                : 100
            : 60
          : drift
            ? 36
            : 18,
      false,
      format,
      fullHD,
    );
  // Opt in explicitly. Never send real media or use external nodes in CI.
  const online = process.argv.includes("--public-rendezvous");
  if (online) assert(!file && !routes && !repeat && !process.env.CI);
  else net = await localNetwork();
  const page = online ? undefined : await buildWire({ dir, local: net });
  const addresses = Object.values(networkInterfaces())
    .flat()
    .map((i) => i.address);
  const options = {
    loadIdentity: createDirectHostIdentity,
    writeClipboard: (text) => {
      link = text;
    },
    connect: online
      ? openWire
      : (opts) =>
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
  const loseEnd = process.argv.includes("--lose-end");
  if (online) {
    // Sample the disposable wire only. Do not copy addresses, SDP or IDs
    // into the test output. Return the original stats without modification.
    const connect = options.connect;
    options.connect = (opts) => {
      const before = BrowserWindow.getAllWindows();
      const wire = connect({
        ...opts,
        onObservation(value) {
          opts.onObservation?.(value);
          if (value === "ICE_UNANSWERED" || value === "ICE_REPLY") {
            void wc
              .executeJavaScript("window.probeCounts")
              .then((counts) => {
                if (
                  Array.isArray(counts) &&
                  counts.length === 11 &&
                  counts.every(Number.isSafeInteger)
                )
                  console.log(
                    opts.config.role,
                    "pairs / host / srflx / out / replies / in / answered / same IP / same host / same srflx / UDP",
                    counts,
                  );
              })
              .catch(() => {});
          }
        },
      });
      const win = BrowserWindow.getAllWindows().find(
        (w) => !before.includes(w),
      );
      const wc = win.webContents;
      wc.once("did-finish-load", () => {
        void wc
          .executeJavaScript(
            `(()=>{
          const proto=RTCPeerConnection.prototype;
          const get=proto.getStats;
          proto.getStats=async function(...args) {
            const stats=await get.apply(this,args);
            const pairs=[...stats.values()].filter(s=>s.type==="candidate-pair" &&
              (s.requestsSent || s.requestsReceived || s.responsesSent || s.responsesReceived));
            if(pairs.length) window.probeCounts=[
              pairs.length,
              pairs.filter(p=>stats.get(p.remoteCandidateId)?.candidateType==="host").length,
              pairs.filter(p=>stats.get(p.remoteCandidateId)?.candidateType==="srflx").length,
              pairs.reduce((n,p)=>n+(p.requestsSent||0),0),
              pairs.reduce((n,p)=>n+(p.responsesReceived||0),0),
              pairs.reduce((n,p)=>n+(p.requestsReceived||0),0),
              pairs.reduce((n,p)=>n+(p.responsesSent||0),0),
              ...[null,"host","srflx"].map(type=>pairs.filter(p=>{
                const remote=stats.get(p.remoteCandidateId);
                return remote?.address && (!type || remote.candidateType===type) &&
                  [...stats.values()].some(local=>local.type==="local-candidate" &&
                    local.address===remote.address && (!type || local.candidateType===type));
              }).length),
              pairs.filter(p=>stats.get(p.localCandidateId)?.protocol==="udp").length
            ];
            return stats;
          };
        })()`,
          )
          .catch(() => {});
      });
      return wire;
    };
  }
  const burst = process.argv.includes("--burst");
  const slowLink = burst || process.argv.includes("--slow-link");
  if (burst) assert(fullHD && !process.argv.includes("--slow-link"));
  const recheck = process.argv.includes("--recheck");
  const repeated = process.argv.includes("--repeat-backlogs");
  // Four blocked periods in the host's ordered media path only.
  // Milliseconds since first DATA, then duration. Never delay admission.
  const pulses = [
    [68000, 4050],
    [80000, 4210],
    [110000, 3900],
    [148000, 2830],
  ];
  const applied = new Set();
  if (repeated) assert(profile && sustain && !competition && !routes && !burst);
  let guestWire,
    timedOut = false;
  if (profile) assert(file && fullHD && field && !online);
  if (competition)
    assert(profile && !routes && !recheck && !pressure && !burst);
  if (recheck) assert(field && !routes && !sustain);
  let hold = false,
    delayed = false;
  if (field || slowLink) {
    assert(file && !online && !loseEnd);
    if (field) assert(fullHD && !slowLink);
    if (slowLink) assert(!repeat && !routes && !sustain && !drift);
    // Sampled Windows ACK turnaround, not ping. Preserve ordered delivery,
    // share the delay between outbound data and the return receipt.
    const delays = [513, 304, 304, 308, 475, 563, 435, 706, 543, 307, 562, 435];
    const connect = options.connect;
    options.connect = (opts) => {
      const pending = [];
      let probe;
      let blockedAt;
      let firstData;
      let timer;
      function cancel() {
        clearTimeout(timer);
        pending.length = 0;
      }
      const windows = BrowserWindow.getAllWindows();
      const wire = connect({
        ...opts,
        onObservation(value) {
          if (opts.config.role === "guest" && value === "RECHECK_TIMEOUT")
            timedOut = true;
          opts.onObservation?.(value);
        },
        onClose(reason) {
          cancel();
          opts.onClose(reason);
        },
      });
      if (recheck && opts.config.role === "guest")
        guestWire = BrowserWindow.getAllWindows().find(
          (w) => !windows.includes(w),
        );
      function flush() {
        if (!opts.permit()) return cancel();
        const now = performance.now();
        while (pending.length && pending[0].due <= now)
          wire.post(pending.shift().bytes);
        if (pending.length)
          timer = setTimeout(flush, Math.max(1, pending[0].due - now));
      }
      return {
        ...wire,
        post(bytes) {
          const part = readPacket(bytes, 4);
          if (profile && opts.config.role === "host" && part.kind === END) {
            probe = undefined;
          } else if (
            profile &&
            opts.config.role === "host" &&
            (part.kind === DATA || part.kind === DEMO)
          ) {
            if (!probe) {
              probe = probeWebM();
              probes.push(probe);
            }
            probe.write(part.payload);
          }
          // A few packets trickle through before the link recovers. Keep
          // the 5.5 s no-progress deadline, then drain in original order.
          const backlog = burst && hold && opts.config.role === "host";
          const stall =
            slowLink && !burst && hold && !delayed && part.kind === ACK;
          if (backlog && blockedAt === undefined) {
            blockedAt = performance.now();
            delayed = true;
          }
          if (stall) delayed = true;
          let due =
            performance.now() +
            (field ? delays[part.seq % delays.length] / 2 : stall ? 3200 : 0);
          if (repeated && opts.config.role === "host" && part.kind === DATA) {
            const now = performance.now();
            firstData ??= now;
            for (const [offset, duration] of pulses) {
              const from = firstData + offset;
              if (now >= from && now < from + duration) {
                if (due < from + duration) applied.add(offset);
                due = Math.max(due, from + duration);
              }
            }
          }
          if (backlog)
            due = Math.max(
              due,
              blockedAt +
                (pending.length || due - blockedAt > 4000 ? 9700 : 4900),
            );
          pending.push({ bytes, due });
          if (pending.length === 1) flush();
        },
        leave() {
          cancel();
          return wire.leave();
        },
        close() {
          cancel();
          wire.close();
        },
      };
    };
  }
  const retryContact = process.argv.includes("--retry-contact");
  if (retryContact) {
    assert(!online && !routes && !loseEnd);
    const connect = options.connect;
    const missed = new Set();
    options.connect = (opts) => {
      if (missed.has(opts.config.role)) return connect(opts);
      missed.add(opts.config.role);
      assert(opts.config.firstContactRetry);
      const timer = setTimeout(() => opts.onClose("NO_DIRECT_PATH"), 150);
      return { close: () => clearTimeout(timer) };
    };
  }
  let lost = false;
  if (loseEnd) {
    assert(file && !repeat && !routes);
    const connect = options.connect;
    options.connect = (opts) => {
      if (opts.config.role !== "host" || lost) return connect(opts);
      let end;
      const wire = connect({
        ...opts,
        receive(bytes) {
          const part = readPacket(bytes, 4);
          if (!lost && part?.kind === ACK && part.seq === end) {
            lost = true;
            console.log("Simulated loss of last receipt.");
            return true;
          }
          return opts.receive(bytes);
        },
      });
      return {
        ...wire,
        post(bytes) {
          const part = readPacket(bytes, 4);
          if (part?.kind === END) end = part.seq;
          wire.post(bytes);
        },
      };
    };
  }
  host = openTogetherWindow({
    ...options,
    onLan() {
      throw Error("unexpected LAN");
    },
  });
  guest = openTogetherWindow(options);
  await Promise.all([host.ready, guest.ready]);
  if (burst) {
    for (const w of [host, guest]) {
      await run(
        w,
        `(()=>{
        const factory=window.createPlaybackWindow;
        window.peakAhead=0;
        window.createPlaybackWindow=(...args)=>{
          const history=factory(...args),append=history.appended;
          history.appended=(size,b,pos)=>{
            if(b.length)window.peakAhead=Math.max(window.peakAhead,b.end(b.length-1)-pos);
            return append(size,b,pos);
          };
          return history;
        };
      })()`,
      );
    }
  }
  for (const w of [host, guest]) assert(w.window.webContents.isAudioMuted());
  for (const w of [host, guest]) {
    await visible(w, "buildVersion");
    const build = JSON.parse(w.stats.report()).build;
    assert.equal(await run(w, item("buildVersion") + ".textContent"), build);
    assert((await run(w, "document.title")).endsWith(build));
  }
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
  if (online) {
    for (let i = 0; i < 62; i++) {
      if (await run(host, item("allow") + "?.offsetWidth")) break;
      if (
        [host, guest].some(
          (w) => JSON.parse(w.stats.report()).stage === "STOPPED",
        )
      )
        throw Error("Not ready: public rendezvous");
      await wait(1000);
    }
  }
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
  if (process.argv.includes("--conversation")) {
    assert(!online);
    for (const [w, other, word] of [
      [host, guest, "Привет"],
      [guest, host, "Вижу!"],
    ]) {
      await run(
        w,
        `(()=>{
       const field=document.getElementById("chatDraft");
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,"${word}");
       field.dispatchEvent(new Event("input",{bubbles:true}));
       window.captureCalls=0;
       navigator.mediaDevices.getUserMedia=async opts=>{
        window.captureCalls++;
        if(window.denyTestMic)throw new DOMException("Test","NotAllowedError");
        if(opts.video!==false || !opts.audio)throw Error();
        const ac=new AudioContext(), dest=ac.createMediaStreamDestination(), tone=ac.createOscillator();
        tone.connect(dest);tone.start();await ac.resume();
        window.syntheticMic=dest.stream.getAudioTracks()[0];
        const stop=window.syntheticMic.stop.bind(window.syntheticMic);
        window.syntheticMic.stop=()=>{stop();tone.stop();void ac.close()};
        return dest.stream;
       }
      })()`,
      );
      await click(w, "sendChat");
      await until(
        other,
        item("directMessages") + ".textContent.includes('" + word + "')",
        "peer chat",
      );
      const voiceMode = item("voiceState") + ".dataset.mode";
      assert.equal(
        await run(w, item("listen") + ".textContent"),
        "Слушать собеседника",
      );
      await click(w, "listen");
      await until(w, voiceMode + "==='listen'", "listen only");
      assert.equal(await run(w, "window.captureCalls"), 0);
      await run(w, "window.denyTestMic=true");
      await click(w, "speak");
      await until(
        w,
        voiceMode +
          "==='off' && " +
          item("voiceState") +
          ".textContent.includes('разрешение')",
        "mic permission denied",
      );
      assert.equal(await run(w, "window.captureCalls"), 1);
      await run(w, "window.denyTestMic=false");
      await click(w, "speak");
      await until(
        w,
        item("voiceState") + ".dataset.mode==='speak'",
        "synthetic mic",
      );
    }
    for (const w of [host, guest])
      await until(
        w,
        item("voiceState") + ".dataset.receiving==='true'",
        "incoming voice",
      );
    for (const w of [host, guest]) {
      assert.equal(
        await run(w, item("listen") + ".textContent"),
        "Выключить микрофон",
      );
      await click(w, "listen");
      await until(
        w,
        item("voiceState") + ".dataset.mode==='listen'",
        "muted without leaving",
      );
      assert(
        await run(
          w,
          "window.syntheticMic.readyState==='ended' && window.captureCalls===2",
        ),
      );
      await click(w, "listen");
      await until(w, item("voiceState") + ".dataset.mode==='off'", "voice off");
      assert(await run(w, "window.syntheticMic.readyState==='ended'"));
      assert(!w.stats.report().includes("Привет"));
    }
    console.log("Both peers: chat, synthetic audio received, mics stopped");
  }
  const changed = changeHost ? host : guest;
  async function changePath() {
    const activePair = routes.counts().approved;
    assert(activePair === 2 || activePair === 4);
    const before = routes.counts().lookups;
    if (process.argv.includes("--conversation")) {
      await run(
        changed,
        `(()=>{
       const field=document.getElementById("chatDraft");
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,"Черновик");
       field.dispatchEvent(new Event("input",{bubbles:true}));
      })()`,
      );
      await click(changed, "speak");
      await until(
        changed,
        item("voiceState") + ".dataset.mode==='speak'",
        "voice before interruption",
      );
    }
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
    assert.equal(routes.counts().approved, activePair + 2);
    assert.equal(JSON.parse(changed.stats.report()).lastStop, "ROUTE_CHANGED");
    assert(routes.counts().lookups > before);
    assert.equal(routes.counts().blocked, 0);
    if (process.argv.includes("--conversation")) {
      assert(await run(changed, "window.syntheticMic.readyState==='ended'"));
      assert(await run(changed, item("voiceState") + ".dataset.mode==='off'"));
      assert(await run(changed, item("chatDraft") + ".value==='Черновик'"));
      assert(
        await run(
          changed,
          item("directMessages") + ".textContent.includes('Привет')",
        ),
      );
    }
    console.log("Same room: both peers re-admitted on the confirmed path.");
  }
  if (routes && !liveRoute && !atStartup) await changePath();
  const attempts = [host, guest].map(
    (w) => JSON.parse(w.stats.report()).attempts,
  );
  if (retryContact) assert.deepEqual(attempts, [2, 2]);
  else if (online) assert(attempts.every((n) => n === 1 || n === 2));
  else if (!routes) assert.deepEqual(attempts, [1, 1]);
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
    await until(guest, item("video") + ".currentTime>9", "demo tail");
    await run(guest, item("video") + ".currentTime-=1.1");
    await visible(host, "choose");
    assert(await run(host, item("monitorVideo") + ".ended"));
    assert(await run(guest, item("video") + ".ended"));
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
    if (atStartup) {
      assert(!repeat);
      // Delay only the first resume and settle its stale callback after rejoin.
      await run(
        host,
        `(()=>{
        const resume=AudioContext.prototype.resume;
        AudioContext.prototype.resume=function(){
          AudioContext.prototype.resume=resume;
          return new Promise(resolve=>{window.finishOldResume=resolve});
        };
      })()`,
      );
    }
    if (profile) await watchEncoder();
    if (profile && (pressure || captureGap || resumeHold)) {
      await watchDecoder(host, "monitorVideo");
      await watchDecoder(guest, "video");
    }
    await clip.start(repeat ? "replace-invalid" : "movie");
    if (repeat)
      console.log(
        "Rejected an audio-only file, selected the next movie without leaving.",
      );
    if (atStartup) {
      assert(await run(host, "typeof finishOldResume==='function'"));
      await changePath();
      await until(host, "!el('pause').disabled", "restarted audio");
      await run(host, "finishOldResume()");
      console.log(
        "Lost route at audio startup: restarted with the original file.",
      );
    }
    await visible(host, "pause");
    assert.equal(
      await run(host, "el('streamQuality').options[0].textContent"),
      fullHD ? "Авто · до 1080p" : "Авто · до 720p",
    );
    assert(
      await run(
        host,
        "el('pause').getBoundingClientRect().bottom<=innerHeight && el('streamQuality').getBoundingClientRect().bottom<=innerHeight",
      ),
    );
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
    console.log(format.toUpperCase() + ": file selection, pause and resume");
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
    for (const side of [host, guest]) {
      await until(
        side,
        "el('streamStats')?.textContent.includes('кадр/с')",
        "diagnostics",
      );
      const summary = JSON.parse(side.stats.report());
      assert(summary.screen.width > 0 && summary.screen.height > 0);
      assert(Number.isFinite(summary.videoKbps) && summary.videoKbps > 0);
    }
    const differences = [];
    for (let i = 0; i < 8; i++) {
      differences.push(await sample());
      await wait(400);
    }
    console.log("Host minus guest, ms:", JSON.stringify(differences));
    if (captureGap) {
      for (const w of [host, guest]) {
        const gap = await run(w, "window.gapProbe");
        console.log("Capture gap", w === host ? "host" : "guest", gap);
        assert(gap.done && gap.frames > 30 && gap.mediaMs >= captureGap - 50);
        assert(
          gap.wallMs < captureGap + 550 && gap.mediaMs < captureGap + 550,
          "clock advanced but video froze after capture gap",
        );
      }
    }
    if (field) {
      const auto = JSON.parse(guest.stats.report()).screen;
      console.log("Field auto", auto);
      assert(
        auto.height >= 720 && auto.fps >= 18,
        "low auto quality under sustained delay",
      );
      await run(
        host,
        "el('streamQuality').value='1080';el('streamQuality').dispatchEvent(new Event('change',{bubbles:true}))",
      );
      await until(
        guest,
        "el('video').videoHeight===1080 && !el('video').paused",
        "Full HD at field latency",
      );
      if (profile && rendering) {
        console.log(
          "Windows video output: compatibility / GPU composition",
          rendering.checked,
          app.getGPUFeatureStatus().gpu_compositing,
        );
      }
      if (profile) app.getAppMetrics(); // Seed the CPU usage interval.
      let previous = await samplePlayers();
      let lowCadence = 0;
      for (let i = 0; i < 6; i++) {
        await wait(4000);
        const { screen: s, stage } = JSON.parse(guest.stats.report());
        const current = await samplePlayers();
        const fps = cadence(previous, current);
        const delta = await sample();
        console.log(
          "Manual h/fps/reserve/waits/drift",
          s.height,
          s.fps,
          s.bufferMs,
          s.waits,
          delta,
        );
        assert.equal(stage, "TRANSFER");
        assert(
          current.viewer.seconds > previous.viewer.seconds + 3 &&
            current.viewer.audio > previous.viewer.audio &&
            Math.abs(delta) < 350,
        );
        assert(s.height === 1080 && s.bufferMs >= 2500);
        if (!(s.fps >= 18 && fps >= 18)) lowCadence++;
        previous = current;
      }
      // Keep all six intervals on a cadence dip; do not turn recovery into a pass.
      if (competition) {
        const count = previous.monitor.encoder.competition;
        console.log("Competing encoder video frames", count);
      }
      assert.equal(lowCadence, 0, "low playback cadence on host or guest");
      noFurtherSearch();
      if (recheck) {
        const sourcePosition = () =>
          run(
            host,
            "document.querySelector('#localPreview video').currentTime",
          );
        const beforeBreak = await sourcePosition();
        const selected = () => run(host, "el('streamQuality').value");
        assert.equal(await selected(), "1080", "manual profile before loss");
        const interruptedAt = performance.now();
        // Only this disposable loopback wire. The real verifier must
        // refuse to send during ICE revalidation; never force success.
        await guestWire.webContents.executeJavaScript(`(()=>{
          const proto = RTCPeerConnection.prototype;
          const original = proto.getStats;
          proto.getStats = async function(...args) {
            const stats = new Map(await original.apply(this,args));
            for (const [k,v] of stats)
              if(v.type==="candidate-pair" && v.state==="succeeded")
                stats.set(k,{...v,state:"in-progress"});
            return stats;
          };
        })()`);
        for (let i = 0; i < 200 && !timedOut; i++) await wait(100);
        assert(timedOut, "no ICE timeout");
        const lostAt = performance.now();
        for (const side of [host, guest]) {
          for (
            let i = 0;
            i < 300 && JSON.parse(side.stats.report()).attempts === 1;
            i++
          )
            await wait(100);
          assert.equal(JSON.parse(side.stats.report()).attempts, 2);
        }
        const searchingAt = performance.now();
        await until(
          guest,
          "el('video').currentTime>2 && !el('video').paused && el('video').webkitAudioDecodedByteCount>0",
          "same movie after ICE timeout",
          30000,
        );
        for (const side of [host, guest]) {
          const s = JSON.parse(side.stats.report());
          assert.equal(s.attempts, 2);
          assert.equal(s.stage, "TRANSFER");
        }
        const afterBreak = await sourcePosition();
        const resumedAt = performance.now();
        assert.equal(await selected(), "1080", "manual profile lost on rejoin");
        console.log(
          "Recovery ms: detection / retry / retry to guest playing past 2s / total",
          Math.round(lostAt - interruptedAt),
          Math.round(searchingAt - lostAt),
          Math.round(resumedAt - searchingAt),
          Math.round(resumedAt - interruptedAt),
        );
        assert(
          Math.abs(afterBreak - beforeBreak) < 12,
          "recovery skipped or rewound the scene",
        );
        const resumed = await samplePlayers();
        await wait(3000);
        const next = await samplePlayers();
        for (const role of ["viewer", "monitor"]) {
          assert(
            next[role].audio > resumed[role].audio,
            role + " audio did not resume",
          );
          assert(
            next[role].seconds > resumed[role].seconds,
            role + " video stalled",
          );
        }
        assert(
          cadence(resumed, next) >= 18,
          "low playback cadence after recovery",
        );
        console.log(
          "RECHECK_TIMEOUT: both peers resumed in the same room",
          beforeBreak,
          afterBreak,
        );
      }
    }
    assert(Math.max(...differences.map(Math.abs)) < 350);
    if (fullHD && !burst) {
      const inspect = async (h) => {
        await until(
          guest,
          "el('video').videoHeight===" + h + " && !el('video').paused",
          "decoded " + h + "p",
        );
        console.log(
          "Guest decoded",
          h,
          await run(host, "el('movieState').textContent"),
        );
      };
      await inspect(1080);
      if (pressure) {
        // Drop actual capture requests in this disposable renderer only.
        // Neither the playback counters nor any network checks are mocked.
        await run(
          host,
          `(()=>{
          const proto=CanvasCaptureMediaStreamTrack.prototype;
          const frame=proto.requestFrame;
          let n=0;
          window.skipped=window.skippedFull=0;
          const from=window.encoderHistory?.length;
          window.pressureCause=()=>window.encoderHistory?.slice(from).find(change=>change[2]===720)?.[1];
          proto.requestFrame=function(){
            const full=this.canvas.height===1080;
            // An early backoff can arrive after ~20 omissions at 24 Hz.
            // Finish the same minimum dose across the resize, not on
            // unrelated canvases or before Full HD was actually stressed.
            const finish=this.canvas.height===720 && window.skippedFull>0 && window.skipped<31;
            if((full || finish) && ++n%6){
              if(full) window.skippedFull++;
              window.skipped++;
              return;
            }
            return frame.call(this);
          };
          window.releasePressure=()=>{proto.requestFrame=frame};
        })()`,
        );
        await until(
          guest,
          "el('video').videoHeight===720",
          "backoff to 720p",
          30000,
        );
        const injection = await run(
          host,
          "({full:window.skippedFull,total:window.skipped,cause:window.pressureCause(),selected:el('streamQuality').value})",
        );
        console.log("Pressure injection", JSON.stringify(injection));
        assert(injection.full > 0 && injection.total > 30);
        assert.equal(injection.selected, "1080");
        if (profile) assert.equal(injection.cause, "recorded");
        await run(host, "window.releasePressure()");
        await wait(1000);
        const before = await samplePlayers();
        await wait(4000);
        const after = await samplePlayers();
        assert.equal(after.viewer.height, 720);
        assert(
          after.viewer.audio > before.viewer.audio &&
            cadence(before, after) >= 18,
        );
        await until(
          guest,
          "el('video').videoHeight===1080",
          "stable return to 1080p",
          40000,
        );
        const restored = await samplePlayers();
        await wait(4000);
        const end = await samplePlayers();
        assert(end.viewer.height === 1080 && cadence(restored, end) >= 18);
        noFurtherSearch();
        console.log(
          "Capture pressure: full HD -> smooth HD -> full HD without reconnect",
        );
      }
      for (const h of [360, 720, 1080, 0]) {
        await run(
          host,
          `el("streamQuality").value="${h}";el("streamQuality").dispatchEvent(new Event("change",{bubbles:true}))`,
        );
        if (h) await inspect(h);
      }
      if (resumeHold) {
        await until(
          guest,
          "el('video').currentTime >= 35",
          "resumed reserve",
          45000,
        );
        const pre = await samplePlayers();
        await run(host, "window.holdUntil=performance.now()+3950");
        await wait(14000);
        const post = await samplePlayers();
        const held = await run(host, "window.heldMs");
        const elapsed = ["monitor", "viewer"].map(
          (role) => post[role].seconds - pre[role].seconds,
        );
        console.log(
          "Resumed source hold ms / playback seconds / drift before and after ms",
          held,
          elapsed,
          [pre, post].map((s) =>
            Math.round((s.monitor.seconds - s.viewer.seconds) * 1000),
          ),
        );
        assert(held >= 3800 && held < 4500);
        assert(
          elapsed.every((seconds) => seconds > 12),
          "another refill after recovery",
        );
        for (const role of ["monitor", "viewer"]) {
          assert(post[role].audio > pre[role].audio);
        }
        assert(Math.abs(await sample()) < 350);
        // Run only after the normal Full HD and manual profile assertions.
        // The extra hold consumes four seconds, not just one ACK. At 0.98x
        // each second of missing reserve takes 50 s to earn back. Require
        // continuous HD during refill and an actual automatic return to FHD.
        let last = post;
        const from = performance.now();
        for (let n = 0; n < 32; n++) {
          await wait(4000);
          const current = await samplePlayers();
          for (const role of ["monitor", "viewer"]) {
            assert(current[role].audio > last[role].audio);
            assert(current[role].seconds > last[role].seconds + 3);
            assert(current[role].height >= 720);
          }
          assert(cadence(last, current) >= 18);
          assert(Math.abs(await sample()) < 350);
          last = current;
          if (current.viewer.height === 1080 && current.monitor.height === 1080)
            break;
        }
        assert(last.viewer.height === 1080 && last.monitor.height === 1080);
        console.log(
          "Both back in automatic Full HD, ms after probe",
          Math.round(performance.now() - from),
        );
        for (const w of [host, guest])
          assert.equal(JSON.parse(w.stats.report()).attempts, 2);
      }
    }
    if (sustain) {
      let previous = await samplePlayers(),
        minFps = Infinity,
        maxMs = 0,
        hd = 0;
      const start = previous;
      for (let n = 0; n < samples; n++) {
        await wait(intervalMs);
        const current = await samplePlayers();
        const fps = cadence(previous, current);
        const { height, seconds, audio } = current.viewer;
        const stalled = !(
          seconds > previous.viewer.seconds + 2 && audio > previous.viewer.audio
        );
        minFps = Math.min(minFps, fps);
        const delta = Math.abs(await sample());
        if (stalled || delta >= 550) {
          for (const [w, name] of [
            [host, "monitorVideo"],
            [guest, "video"],
          ])
            console.log(
              name,
              await run(
                w,
                `(()=>{const v=el("${name}");return [v.currentTime,v.paused,v.readyState,Array.from({length:v.buffered.length},(_,i)=>[v.buffered.start(i),v.buffered.end(i)]),el("movieState").textContent]})()`,
              ),
            );
        }
        assert(
          !stalled && Number.isFinite(delta),
          "stalled during sustained viewing",
        );
        previous = current;
        if (height >= 720) hd++;
        maxMs = Math.max(maxMs, delta);
        if (n % 5 === 1) {
          const metrics = app.getAppMetrics();
          console.log(
            "Elapsed / guest height / drift ms / combined working sets MiB",
            Math.round(seconds),
            height,
            delta,
            Math.round(
              metrics.reduce((n, m) => n + m.memory.workingSetSize, 0) / 1024,
            ),
          );
        }
      }
      console.log(
        "Sustained playback: HD samples",
        hd,
        "of " + samples + ", maximum sampled drift ms",
        maxMs,
      );
      console.log("Minimum paired FPS over 4-second intervals", minFps);
      if (repeated)
        assert.equal(applied.size, pulses.length, "missing backlog");
      if (field) {
        // Measure the stable window only, after the deliberate seeks and
        // profile changes. A 24 fps movie can lose 20% and still meet 18 fps.
        for (const key of ["monitor", "viewer"]) {
          const missed = previous[key].dropped - start[key].dropped;
          const shown = previous[key].frames - start[key].frames;
          console.log(
            "Sustained frames: player / shown / dropped",
            key,
            shown,
            missed,
          );
          assert(
            shown > 0 && missed >= 0 && missed * 20 <= shown + missed,
            key + ": invalid counters or more than 5% dropped frames",
          );
        }
        assert(minFps >= 18, "low sustained playback cadence on host or guest");
      }
      assert(maxMs < 550 && hd > 0);
      if (fullHD)
        assert(hd >= Math.ceil(samples * 0.8), "lost HD on local connection");
      await until(
        host,
        item("choose") + "?.offsetWidth",
        "sustained end",
        field ? 62000 : 40000,
      );
      for (const [w, id] of [
        [host, "monitorVideo"],
        [guest, "video"],
      ])
        assert(
          await run(
            w,
            item(id) +
              ".ended && " +
              item(id) +
              ".currentTime>" +
              (fixtures.duration - 2),
          ),
        );
      noFurtherSearch();
    }
    if (drift) {
      const guestBehind = process.argv.includes("--delay-guest");
      await run(
        guestBehind ? guest : host,
        item(guestBehind ? "video" : "monitorVideo") + ".currentTime-=1.2",
      );
      await wait(350);
      const before = await sample();
      assert(guestBehind ? before > 850 : before < -850);
      const trace = [];
      for (let n = 0; n < 21; n++) {
        await wait(1000);
        trace.push(await sample());
      }
      console.log("Injected drift (ms):", before, JSON.stringify(trace));
      assert(Math.max(...trace.slice(-3).map(Math.abs)) < 550);
      assert(await run(guest, item("video") + ".currentTime>22"));
    }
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
  if (slowLink) {
    hold = true;
    await until(
      host,
      "el('pause').disabled && el('pause').textContent==='Ждём сеть…' && document.querySelector('#localPreview video').paused",
      "source held",
    );
    assert(delayed);
    await until(
      host,
      "!el('pause').disabled && !document.querySelector('#localPreview video').paused",
      "source released",
    );
    if (burst) {
      await wait(3500);
      for (const [w, role] of [
        [host, "host"],
        [guest, "guest"],
      ]) {
        const ahead = await run(w, "window.peakAhead");
        console.log("Backlog peak seconds", role, ahead);
        assert(ahead > 0 && ahead <= 10);
      }
    }
    // The full-HD fixture is 60s; allow the rest to play in real time.
    await until(
      host,
      item("choose") + "?.offsetWidth",
      "end after slow ACK",
      burst ? 80000 : fullHD ? 60000 : 20000,
    );
    for (const [w, key] of [
      [host, "monitorVideo"],
      [guest, "video"],
    ]) {
      assert(
        await run(
          w,
          item(key) +
            ".ended && " +
            item(key) +
            ".currentTime>" +
            (fixtures.duration - 1),
        ),
      );
      assert.equal(JSON.parse(w.stats.report()).completedTransfers, 1);
    }
    noFurtherSearch();
    console.log(
      burst
        ? "Backlog drained: both decoders finished without reconnect."
        : "Slow link: 3.2 s receipt delay, held source, both decoders finished without reconnect.",
    );
  }
  if (liveRoute) {
    // Interrupt a plain pause before the guest can see the buffered tail.
    // A seek resets the checkpoint, so exercise that separately below.
    await click(host, "pause");
    const position =
      "document.querySelector('#localPreview video').currentTime";
    const ahead = await run(host, position);
    const shown = await run(guest, "el('video').currentTime");
    assert(ahead > shown + 3);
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
      host,
      "!el('pause').disabled && !document.querySelector('#localPreview video').seeking",
      "restored controls at pause",
    );
    assert(
      await run(host, "document.querySelector('#localPreview video').paused"),
    );
    const restored = await run(host, position);
    console.log("Paused / displayed / recovered", ahead, shown, restored);
    assert(restored < ahead - 2 && restored >= shown - 3);
    await click(host, "pause");
    await until(
      guest,
      "el('video').currentTime>1 && !el('video').paused && el('video').getVideoPlaybackQuality().totalVideoFrames>8 && el('video').webkitAudioDecodedByteCount>0",
      "resumed",
    );
    console.log(
      "Same movie resumed: playing, frames and audio decoded after route approval.",
    );
    await click(host, "pause");
    await run(
      host,
      `(()=>{const s=el("seek");s.value="4";s.dispatchEvent(new Event("input"));})()`,
    );
    const atPause =
      "(()=>{const v=document.querySelector('#localPreview video');return v?.paused && !v.seeking && Math.abs(v.currentTime-4)<0.2})()";
    await until(host, atPause, "seek while paused");
    await changePath();
    await until(host, "!el('pause').disabled", "recovered controls");
    assert(await run(host, atPause));
    await click(host, "pause");
    await until(
      host,
      "document.querySelector('#localPreview video').currentTime>5",
      "host continues from seek",
    );
    await until(
      guest,
      "!el('video').paused && el('video').currentTime>1 && el('video').webkitAudioDecodedByteCount>0",
      "guest after second recovery",
    );
    console.log(
      "Second interruption: user pause and seek retained; audio and frames resumed.",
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
    assert(await run(host, item("monitorVideo") + ".ended"));
    assert(await run(guest, item("video") + ".ended"));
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
  if (loseEnd) {
    await until(
      host,
      "document.querySelector('#localPreview video')?.ended",
      "source finished",
    );
    // Dropping the receipt requires the guest to present the buffered
    // tail first. Use the same 15 s deadline as the real END drain.
    const deadline = performance.now() + 15000;
    while (!lost && performance.now() < deadline) await wait(50);
    assert(lost);
    assert.equal(JSON.parse(host.stats.report()).completedTransfers, 0);
    await until(
      host,
      "document.body.innerText.includes('Переподключение')",
      "missing last receipt triggers recovery",
    );
    await visible(host, "choose");
    for (const w of [host, guest]) {
      const summary = JSON.parse(w.stats.report());
      assert(summary.attempts > 1);
      assert.equal(summary.stage, "DELIVERED");
    }
    assert.equal(JSON.parse(host.stats.report()).completedTransfers, 1);
    await until(
      guest,
      "el('video').ended && el('video').currentTime>0 && el('video').webkitAudioDecodedByteCount>0",
      "end replayed",
    );
    console.log(
      "Last receipt lost: rejoined and finished without another file selection.",
    );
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
  if (online) {
    console.log(
      "Public rendezvous: two clients on the same Mac, direct synthetic playback and leave.",
    );
    return;
  }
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
    if (profile || process.argv.includes("--burst")) {
      const location = e.stack?.match(/together-smoke\.mjs:\d+:\d+/)?.[0];
      const players = await Promise.all(
        [host, guest].map((w) => failureSnapshot(w).catch(() => null)),
      );
      console.error("Playback at failure", location, JSON.stringify(players));
    }
    console.error(
      e.message.startsWith("Not ready:") ? e.message : e.name,
      host?.stats.report(),
      guest?.stats.report(),
    );
  } finally {
    if (profile && host && !host.window.isDestroyed()) {
      const history = await Promise.race([
        run(
          host,
          "({cores:navigator.hardwareConcurrency,changes:window.encoderHistory,capturedPerSecond:window.captureHistory,ticks24NormalHalfLateMissed:window.captureTiming})",
        ).catch(() => null),
        wait(1000, null, { ref: false }),
      ]);
      console.log(
        "Encoder ms / method / height / selection",
        JSON.stringify(history),
      );
    }
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
    net?.close();
    for (const probe of probes) {
      const summary = await probe.finish();
      console.log("WebM before wire", JSON.stringify(summary));
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => {},
    );
    app.exit(status);
  }
})();
