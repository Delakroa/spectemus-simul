import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

function script(name) {
  return readFileSync(
    new URL("./direct-p2p-" + name + ".js", import.meta.url),
    "utf8",
  );
}
test("RC4: only a stable, playing source at exact EOF starts the missing-ended grace period", () => {
  const atEnd = runInNewContext(script("broadcast") + ";sourceAtEnd");
  const video = { currentTime: 60, duration: 60, readyState: 4, ended: false };
  const start = atEnd({ video }, 100);
  assert.equal(start, 100);
  assert.equal(atEnd({ video }, 750, start), start);
  for (const change of [
    { currentTime: 59.999 },
    { paused: true },
    { seeking: true },
    { readyState: 1 },
    { duration: 0, currentTime: 0 },
    { duration: Infinity, currentTime: Infinity },
  ]) {
    assert.equal(
      atEnd({ video: { ...video, ...change } }, 720, start),
      undefined,
    );
  }
  assert.equal(atEnd({ video, pauseRequested: true }, 850, start), undefined);
});
test("RC4 includes render cost and timer jitter in the capture period without catch-up bursts", () => {
  const next = runInNewContext(script("broadcast") + ";nextCaptureTime");
  let due = 0;
  for (let frame = 0; frame < 240; frame++) {
    const now = Math.ceil(due) + 4 + (frame % 3);
    due = next(due, now, 24);
    assert(due - now >= 1000 / 48);
  }
  assert(Math.abs(due - 10000) < 0.001);
  const late = due + 400;
  const resumed = next(due, late, 24);
  assert.equal(resumed, late + 1000 / 24);
  assert.equal(next(resumed, resumed + 4, 15), resumed + 1000 / 15);
});
test("RC4: partial timer delays do not discard a second half-period", () => {
  const next = runInNewContext(script("broadcast") + ";nextCaptureTime");
  const period = 1000 / 24;
  for (const jitter of [
    [27],
    [0, 27],
    [0, 37, 0],
    [0, 0, 37, 5, 0, 6, 36, 0, 0, 0, 32],
  ]) {
    const clock = {};
    const distinct = Array.from({ length: 4 }, () => new Set());
    let due = 0;
    for (let frame = 0; frame < 240; frame++) {
      const start = Math.ceil(due) + jitter[frame % jitter.length];
      distinct.forEach((seen, i) =>
        seen.add(Math.floor(start / period + i / 4)),
      );
      due = next(due, start + 6, 24, start, clock);
      assert(due - start >= period / 2 - 0.001);
    }
    const fps = 240000 / due;
    assert(fps <= 24);
    for (const seen of distinct) {
      const unique = (seen.size * 1000) / due;
      assert(unique >= (jitter.length <= 2 ? 19 : 18), String(unique));
    }
  }
  // A full missed tick still resets the schedule instead of chasing it.
  const clock = {};
  next(0, 33, 24, 27, clock);
  assert.equal(next(0, period + 6, 24, period, clock), period * 2);
  assert.equal(next(0, 33, 24, 27, clock), 27 + period);
  assert.equal(next(0, 6, 15, 0, clock), 1000 / 15);
});
test("RC4: a 25 ms draw fits a 24 Hz budget; overruns yield and never replay missed ticks", () => {
  const next = runInNewContext(script("broadcast") + ";nextCaptureTime");
  let due = 0;
  for (let frame = 0; frame < 240; frame++) {
    const start = Math.ceil(due);
    due = next(due, start + 25, 24, start);
    assert(due - start >= 40);
  }
  assert(Math.abs(due - 10000) < 0.001);
  const late = due + 400;
  assert.equal(next(due, late + 25, 24, late), late + 1000 / 24);
  const overrun = next(due, due + 52, 24, due);
  assert(overrun >= due + 56);
  assert.equal(next(overrun, overrun + 5, 24, overrun), overrun + 1000 / 24);
});
test("RC4: initial playout budgets the return trip once, without a seek", () => {
  const delay = runInNewContext(script("player") + ";directStartDelay");
  assert.equal(delay(), 350);
  assert.equal(delay(undefined, true), 200);
  for (const ms of [0, 10, 304, 308, 475, 563, 706]) {
    const skew = ms / 2 + delay(ms) - delay();
    assert(skew >= 0 && skew <= 3);
    const resumedSkew = ms / 2 + delay(ms, true) - delay(undefined, true);
    assert(resumedSkew >= 0 && resumedSkew <= 153);
  }
  assert.equal(450 + delay(900) - delay(), 100);
  assert.equal(delay(5000), 0);
  assert.equal(delay(NaN), delay());
});
test("RC4: drain before a sealed hole at startup and on refill, without counting future ranges", () => {
  const gap = runInNewContext(script("player") + ";directGap");
  for (const [position, end] of [
    [0, 4],
    [12, 18.5],
  ]) {
    const ranges = {
      length: 2,
      start: (i) => (i ? end + 0.1 : position),
      end: (i) => (i ? end + 1 : end),
    };
    assert.equal(gap(ranges, position, false, true), "drain");
    assert.equal(gap(ranges, end, false, true), end + 0.1 + 0.001);
    assert.equal(
      gap(
        { ...ranges, start: (i) => (i ? end + 0.8 : position) },
        position,
        false,
        true,
      ),
      undefined,
    );
  }
});
test("RC4: draining an early sealed gap preserves the reserve for the next range", () => {
  const { directGap, directReserve, createDirectBuffer } = runInNewContext(
    script("player") + ";({ directGap, directReserve, createDirectBuffer })",
    { performance },
  );
  const ranges = {
    length: 2,
    start: (i) => [0, 1.116][i],
    end: (i) => [0.532, 2.7][i],
  };
  for (const [mode, goal] of [
    ["initial", 7.4],
    ["resume", 5.4],
    ["refill", 7.8],
  ]) {
    const policy = createDirectBuffer(true, mode === "resume");
    if (mode === "refill") {
      policy(7.5, false);
      policy(0.1, false);
    }
    const gap = directGap(ranges, 0, false, true);
    assert.equal(gap, "drain");
    assert.equal(policy(0.532, false, gap, ranges, 0).target, goal);
    const primed = { ...ranges, end: (i) => (i ? 1.116 + goal + 0.01 : 0.532) };
    assert.equal(policy(0.532, false, gap, primed, 0).target, 0);
    const next = directGap(ranges, 0.532, false, true);
    assert.equal(policy(directReserve(ranges, next), false, next).target, goal);
    assert.equal(policy(goal, false).target, 0);
    assert.equal(policy(0.1, true, "drain").target, 0);
  }
});
test("RC4: playing a sealed prefix never re-arms buffering as the tail draws nearer", () => {
  const { directGap, createDirectBuffer } = runInNewContext(
    script("player") + ";({ directGap, createDirectBuffer })",
    { performance },
  );
  const ranges = {
    length: 2,
    start: (i) => [0, 4.1][i],
    end: (i) => [4, 7.8][i],
  };
  const policy = createDirectBuffer(true);
  for (const pos of [0, 0.046, 0.5, 3.9]) {
    const gap = directGap(ranges, pos, false, true);
    assert.equal(policy(4 - pos, false, gap, ranges, pos).target, 0);
  }
  assert.equal(
    policy(3.699, false, directGap(ranges, 4, false, true)).target,
    7.4,
  );
});
test("RC4: drain a short middle range before backpressure blocks the next append", async () => {
  const buffered = {
    length: 3,
    start: (i) => [0, 4.1, 4.6][i],
    end: (i) => [4, 4.5, 8.6][i],
  };
  const video = { buffered, currentTime: 0 };
  let now = 0;
  const { directGap, createDirectBuffer, waitForPlaybackRoom } =
    runInNewContext(
      script("player") +
        ";({directGap, createDirectBuffer, waitForPlaybackRoom})",
      {
        performance: { now: () => now },
        setTimeout(fn, ms) {
          now += ms;
          if (!video.paused) video.currentTime = now / 1000;
          fn();
        },
      },
    );
  const gap = (pos, b = buffered) => directGap(b, pos, false, true);
  const policy = createDirectBuffer(true);
  video.paused = policy(4, false, gap(0), buffered, 0).target > 0;
  await waitForPlaybackRoom(video, new AbortController().signal);
  assert(video.currentTime > 0);
  assert.equal(gap(4), 4.1 + 0.001);
  assert.equal(gap(4.101), "drain");
  assert.equal(gap(4.5), 4.6 + 0.001);
  assert.equal(gap(4, { ...buffered, length: 2 }), undefined);
  const longHole = {
    length: 3,
    start: (i) => [0, 4.8, 5.3][i],
    end: (i) => [4, 5.2, 8.6][i],
  };
  assert.equal(gap(4, longHole), undefined);
  const offset = (start) => ({
    length: 1,
    start: () => start,
    end: () => 8.55,
  });
  assert.equal(gap(0, offset(0.12)), 0.12);
  assert.equal(gap(0, offset(0.76)), undefined);
  assert.equal(gap(0.1, offset(0.25)), undefined);
  assert.equal(directGap(offset(0.12), 0, false, false), undefined);
});
test("RC4: do not seek a playing decoder into isolated WebM ranges", () => {
  const gap = runInNewContext(script("player") + ";directGap");
  const ranges = {
    length: 4,
    start: (i) => [32.036, 46.363, 47.143, 47.622][i],
    end: (i) => [46.184, 46.927, 47.432, 54.901][i],
  };
  for (const [pos, next] of [
    [46.17, 46.363],
    [46.92, 47.143],
    [47.43, 47.622],
  ]) {
    assert.equal(gap(ranges, pos, false, true, false, true), "drain");
    assert.equal(gap(ranges, pos, false, true, true, false), next + 0.001);
  }
  const windows = {
    length: 5,
    start: (i) => [31.374, 46.569, 46.843, 47.322, 47.822][i],
    end: (i) => [46.393, 46.64, 47.141, 47.644, 55.165][i],
  };
  for (const pos of [46.38, 46.63, 47.13, 47.64]) {
    assert.equal(gap(windows, pos, false, true, false, true), "drain");
  }
});
test("RC4: a waiting decoder can lose the range just played under encoder pressure", () => {
  const gap = runInNewContext(script("player") + ";directGap");
  const ranges = {
    length: 2,
    start: (i) => [14.295, 16.053][i],
    end: (i) => [15.337, 21.394][i],
  };
  for (const pos of [13.822292, 13.845456]) {
    assert.equal(gap(ranges, pos, false, true, true), 14.295);
    assert.equal(gap(ranges, pos, false, true, false), undefined);
    assert.equal(gap(ranges, pos, false, false, true), undefined);
  }
  assert.equal(gap(ranges, 14.295, false, true, true), "drain");
  assert.equal(gap(ranges, 13.5, false, true, true), undefined);
  const short = { ...ranges, length: 1, end: () => 14.4 };
  assert.equal(gap(short, 13.8, false, true, true), undefined);
  assert.equal(gap(short, 13.8, true, true, true), 14.295);
});
test("RC3: drain a short sealed hole without counting a later buffer or skipping a long gap", () => {
  const gap = runInNewContext(script("player") + ";directGap");
  const ranges = {
    length: 2,
    start: (i) => [28.281, 38.743][i],
    end: (i) => [38.378, 44.318][i],
  };
  assert.equal(gap(ranges, 38.075382), "drain");
  assert.equal(gap(ranges, 38.378), 38.743 + 0.001);
  assert.equal(gap(ranges, 38.743), undefined);
  assert.equal(gap(ranges, 32), undefined);
  assert.equal(
    gap({ ...ranges, start: (i) => [28.281, 40][i] }, 38.378),
    undefined,
  );
  assert.equal(
    gap({ ...ranges, end: (i) => [38.378, 38.99][i] }, 38.378),
    undefined,
  );
});
function sender(width = 1920, height = 1080) {
  let time = 0;
  const video = { videoWidth: width, videoHeight: height };
  const make = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => time },
  });
  const quality = make(video);
  function send(count = 1, delivery = 50, size = 28500, queued = 0) {
    for (let i = 0; i < count; i++) {
      const capturedAt = time;
      time += Math.max(delivery + queued, 480);
      quality.sample({
        capturedAt,
        sentAt: capturedAt + queued,
        now: capturedAt + queued + delivery,
        size,
      });
    }
    return quality.profile.height;
  }
  return { quality, send, video };
}

test("RC4: physical pair ACK jitter is not credit starvation; a blocked window still backs off", () => {
  let t = 0;
  const q = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  })({ videoWidth: 1920, videoHeight: 1080 }, true);
  for (const ms of [
    1445, 1454, 1753, 1612, 1399, 1060, 780, 740, 1163, 1061, 960, 1024, 958,
    985, 960, 972,
  ]) {
    assert(!q.stalled(t, t + ms, false));
    q.sample({ sentAt: t + 1, capturedAt: t, now: t + ms, size: 141000 });
    t += 460;
  }
  assert.equal(q.profile.height, 1080);
  assert(q.stalled(t, t + 1382, true));
  assert.equal(q.profile.height, 720);
  t += 2000;
  assert(q.stalled(t, t + 2250, false));
  assert.equal(q.profile.height, 360);
});
test("RC4: HD network fallback preserves motion until a further stall or byte pressure", () => {
  for (const mode of ["stall", "cap", "manual", "sd"]) {
    let t = 0;
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      performance: { now: () => t },
    })(
      mode === "sd"
        ? { videoWidth: 640, videoHeight: 360 }
        : { videoWidth: 1920, videoHeight: 1080 },
      true,
    );
    if (mode !== "sd") {
      t = 2300;
      assert(q.stalled(0, t));
      assert.equal(q.profile.height, 360);
      assert.equal(q.profile.fps, 20);
      if (mode === "stall") {
        t += 2300;
        assert(q.stalled(2300, t));
      } else if (mode === "cap") q.produced(4101 * 1024, t);
      else assert(q.choose(360));
    }
    assert.equal(q.profile.height, 360);
    assert.equal(q.profile.fps, 15, mode);
  }
});
test("RC4 lets HD take effect once, without trusting a gap or ignoring starvation", () => {
  for (const mode of ["drain", "gap", "empty", "hard", "expired"]) {
    let t = 0;
    const monitor = {
      currentTime: 100,
      readyState: 4,
      buffered: {
        length: 1,
        start: () => (mode === "gap" ? 101 : 92),
        end: () => (mode === "empty" ? 102 : 104.15),
      },
    };
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      performance: { now: () => t },
    })({ videoWidth: 1920, videoHeight: 1080 }, true, monitor);
    q.choose(1080);
    t = 1400;
    assert(q.stalled(0, t, true));
    assert.equal(q.profile.height, 720);
    if (mode === "hard") {
      assert(q.stalled(t, t + 2200, true));
    } else {
      if (mode === "expired") t += 5800;
      for (let i = 0; i < 3; i++) {
        const capturedAt = t;
        t += 480;
        q.sample({ capturedAt, sentAt: capturedAt + 300, now: t });
      }
    }
    assert.equal(q.profile.height, mode === "drain" ? 720 : 360, mode);
  }
});
test("RC4: a clean queue does not warrant Full HD before the playable reserve recovers", () => {
  let t = 0,
    ahead = 2.4,
    gap = false;
  const monitor = {
    currentTime: 100,
    readyState: 4,
    buffered: {
      length: 1,
      start: () => (gap ? 101 : 90),
      end: () => 100 + ahead,
    },
  };
  const q = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  })({ videoWidth: 1920, videoHeight: 1080 }, true, monitor);
  const send = (count) => {
    for (let i = 0; i < count; i++) {
      q.sample({ capturedAt: t, sentAt: t, now: t + 200, size: 125000 });
      t += 500;
    }
    return q.profile.height;
  };
  assert.equal(send(15), 720);
  ahead = 5;
  gap = true;
  assert.equal(send(15), 720);
  gap = false;
  assert.equal(send(11), 720);
  assert.equal(send(1), 1080);
  ahead = 0.6;
  assert(q.choose(360));
  assert(q.choose(0));
  assert.equal(send(15), 360);
  ahead = 2.4;
  assert.equal(send(12), 720);
  assert(q.choose(1080));
  assert.equal(q.profile.height, 1080);
});
test("RC4: a slowly draining pipeline is not a series of independent stalls", () => {
  let t = 0;
  const q = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  })({ videoWidth: 1920, videoHeight: 1080 }, true);
  assert(q.choose(1080));
  for (const [credit, age] of [
    [1, 2625],
    [1, 2620],
    [1, 2621],
    [1, 2978],
    [502, 3372],
    [452, 3089],
    [220, 2807],
    [196, 2650],
  ]) {
    assert(!q.stalled(t, t + age, true, t + age - 240));
    q.sample({ sentAt: t + credit, capturedAt: t, now: t + age, size: 119000 });
    t += 460;
  }
  assert.equal(q.profile.height, 1080);
  assert(q.stalled(t, t + 3000, true, t + 1200));
  assert.equal(q.profile.height, 720);
});
test("room: manual HD never invents source pixels; auto climbs, falls, and recovers", () => {
  let t = 0;
  const make = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  });
  const q = make({ videoWidth: 1920, videoHeight: 1080 }, true);
  const happy = () => {
    for (let i = 0; i < 45; i++) {
      q.sample({ sentAt: t, capturedAt: t, now: t + 60, size: 82000 });
      t += 450;
    }
  };
  happy();
  assert.equal(q.profile.height, 1080);
  assert(!q.stalled(t, t + 706));
  assert.equal(q.profile.height, 1080);
  assert(q.stalled(t, t + 1350, true));
  assert.equal(q.profile.height, 720);
  assert(q.choose(360));
  happy();
  assert.equal(q.profile.height, 360);
  assert(q.choose(0));
  happy();
  assert.equal(q.profile.height, 1080);
  assert(!q.choose(480));
  assert(!q.choose("720"));
  assert(!make({ videoWidth: 1280, videoHeight: 720 }, true).choose(1080));
  assert(!make({ videoWidth: 720, videoHeight: 1280 }, true).choose(720));
});
test("room: field delays do not trap auto; forced Full HD backs off on credit starvation and recovers", () => {
  let t = 0;
  const make = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  });
  const q = make({ videoWidth: 1920, videoHeight: 1080 }, true);
  const trace = [513, 304, 304, 308, 475, 563, 435, 706, 543, 307, 562, 435];
  function send(queued = 0) {
    for (let i = 0; i < 24; i++) {
      q.sample({
        sentAt: t + queued,
        capturedAt: t,
        now: t + queued + trace[i % trace.length],
        size: 14000,
      });
      t += 450;
    }
  }
  send();
  assert.equal(q.profile.height, 1080);
  assert(q.choose(1080));
  send(400);
  assert.equal(q.profile.height, 360);
  send();
  send();
  assert.equal(q.profile.height, 1080);
  assert(q.choose(720));
  send();
  assert.equal(q.profile.height, 720);
});
// Local recorder: audio first, video second. A payload containing actual
// block markers must not be reinterpreted as another block.
const tracks = [
  0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0x01, 255, 255, 255,
  255, 255, 255, 255, 0x16, 0x54, 0xae, 0x6b, 0x90, 0xae, 0x86, 0xd7, 0x81, 1,
  0x83, 0x81, 2, 0xae, 0x86, 0x83, 0x81, 1, 0xd7, 0x81, 2, 0x1f, 0x43, 0xb6,
  0x75, 0xff,
];
const picture = [0xa3, 0x40, 5, 0x82, 0, 10, 0x80, 0];
test("RC4: local packet counter survives arbitrary boundaries and never counts audio or marker bytes", () => {
  const make = runInNewContext(script("quality") + ";localVideoCounter");
  const partial = make();
  assert.equal(partial([...tracks, ...picture.slice(0, -1)]), 0);
  assert.equal(partial(picture.slice(-1)), 1);
  const stream = Uint8Array.from([
    ...tracks,
    0xa3,
    0x8c,
    0x81,
    0,
    0,
    0x80,
    ...picture,
    ...picture,
    ...picture,
  ]);
  for (let n = 1; n <= stream.length; n++) {
    const read = make();
    for (let i = 0; i < stream.length; i += n) read(stream.subarray(i, i + n));
    assert.equal(read([]), 2);
  }
  for (const extra of [
    [0],
    [0xa3, 0],
    [0xa3, 0x84, 0x82, 0, 0, 6],
    [0xa0, 0x80],
    [0xa3, 0xff, 0x01, 0, 0, 0],
  ]) {
    const read = make();
    assert.equal(read([...tracks, ...extra]), undefined);
    assert.equal(read(picture), undefined);
  }
});
test("RC4: early overload needs an active fast source and fresh, sparse WebM, not a dip, a pause or delayed reads", () => {
  for (const mode of [
    "overload",
    "normal",
    "short",
    "slow",
    "pause",
    "seek",
    "queue",
    "unknown",
    "inactive",
  ]) {
    let now = 0,
      input = 0;
    const source = {
      videoWidth: 1920,
      videoHeight: 1080,
      readyState: 4,
      getVideoPlaybackQuality: () => ({ totalVideoFrames: input }),
    };
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      performance: { now: () => now },
    })(source, true, { getVideoPlaybackQuality: () => ({}) });
    assert(q.choose(1080));
    q.recorded(mode === "unknown" ? [0] : tracks, 0, false);
    for (let i = 0; i <= 5; i++) {
      now = i * 450;
      input += mode === "slow" ? 4 : 11;
      source.paused = mode === "pause" && i === 2;
      source.seeking = mode === "seek" && i === 2;
      source.readyState = mode === "inactive" ? 1 : 4;
      const n = mode === "normal" || (mode === "short" && i > 1) ? 11 : 3;
      for (let j = 0; j < n; j++)
        q.recorded(picture, now - (mode === "queue" ? 350 : 0), j === n - 1);
      assert.equal(
        q.profile.height,
        i === 5 && mode === "overload" ? 720 : 1080,
        mode,
      );
    }
  }
});

test("RC4: consecutive near-empty slices warn before sparse frames reach the viewer", () => {
  for (const mode of [
    "severe",
    "dip",
    "slow-source",
    "delayed-read",
    "pause",
  ]) {
    let now = 0,
      input = 0;
    const source = {
      videoWidth: 1920,
      videoHeight: 1080,
      readyState: 4,
      getVideoPlaybackQuality: () => ({ totalVideoFrames: input }),
    };
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      performance: { now: () => now },
    })(source, true, { getVideoPlaybackQuality: () => ({}) });
    assert(q.choose(1080));
    q.recorded(tracks, 0, false);
    for (let i = 0; i <= 2; i++) {
      now = i * 450;
      input += mode === "slow-source" ? 2 : 11;
      source.paused = mode === "pause" && i === 1;
      const count = mode === "dip" && i === 2 ? 11 : 1;
      for (let j = 0; j < count; j++)
        q.recorded(
          picture,
          now - (mode === "delayed-read" && i === 1 ? 300 : 0),
          j === count - 1,
        );
      assert.equal(
        q.profile.height,
        i === 2 && mode === "severe" ? 720 : 1080,
        mode,
      );
    }
  }
});
test("RC4: sparse encoded video on a manual restart uses the same guarded recovery as slow drawing", () => {
  for (const condition of ["smooth", "sparse", "unsupported"]) {
    let t = 0,
      next = 0,
      input = 0;
    const source = {
      videoWidth: 1920,
      videoHeight: 1080,
      readyState: 4,
      getVideoPlaybackQuality: () => ({ totalVideoFrames: input }),
    };
    const monitor = {
      currentTime: 0,
      readyState: 4,
      videoHeight: 1080,
      buffered: {
        length: 1,
        start: () => 0,
        end: () => monitor.currentTime + 3.5,
      },
      getVideoPlaybackQuality: () => ({
        totalVideoFrames: input,
        droppedVideoFrames: 0,
      }),
    };
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      performance: { now: () => t },
    })(source, true, monitor, true);
    assert(q.choose(1080));
    q.recorded(tracks, 0, false);
    for (; t < 18000; t += 1000 / 24) {
      input++;
      q.capture(t, false);
      monitor.currentTime = t / 1000;
      q.observe(t);
      if (t >= next) {
        next += 450;
        const count =
          t < 3200 || (condition === "sparse" && t > 11800) ? 4 : 11;
        for (let j = 0; j < count; j++) q.recorded(picture, t, j === count - 1);
        if (condition === "unsupported" && t > 13900) q.recorded([0], t, false);
        q.sample({ capturedAt: t, sentAt: t, now: t + 60, size: 130000 });
      }
      if (t >= 3200) monitor.videoHeight = 720;
      if (t >= 3200 && (t < 13000 || condition !== "smooth"))
        assert.equal(q.profile.height, 720);
    }
    assert.equal(q.profile.height, condition === "smooth" ? 1080 : 720);
  }
});

function monitored(cores) {
  let t = 0,
    input = 0,
    output = 0,
    drops = 0;
  const source = {
    videoWidth: 1920,
    videoHeight: 1080,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: input }),
  };
  const monitor = {
    videoHeight: 1080,
    currentTime: 0,
    readyState: 4,
    getVideoPlaybackQuality: () => ({
      totalVideoFrames: output,
      droppedVideoFrames: drops,
    }),
  };
  const q = runInNewContext(script("quality") + ";createDirectQuality", {
    navigator: { hardwareConcurrency: cores },
    performance: { now: () => t },
  })(source, true, monitor);
  assert(q.choose(1080));
  q.observe(0);
  function seconds(n, fps, read = 24, lost = 0, onSlice) {
    for (let i = 0; i < n; i++) {
      t += 500;
      onSlice?.(t);
      t += 500;
      onSlice?.(t);
      input += read;
      output += fps;
      drops += lost;
      monitor.currentTime++;
      q.observe(t);
      for (let j = 0; j < 2; j++)
        q.sample({ sentAt: t, capturedAt: t, now: t + 60, size: 24000 });
    }
    return q.profile.height;
  }
  return { q, source, monitor, seconds };
}

test("RC4: manual Full HD rides out the Windows host trace only with advancing playback", () => {
  for (const mode of [
    "normal",
    "hard",
    "low",
    "waiting",
    "stale",
    "frozen",
    "audio-only",
    "all-dropped",
    "severe",
  ]) {
    const { q, monitor } = monitored();
    let reserve = 4.326;
    monitor.buffered = {
      length: 1,
      start: () => 0,
      end: () => monitor.currentTime + reserve,
    };
    const play = (ms) => {
      if (mode !== "frozen") monitor.currentTime = ms / 1000;
      const frames = Math.floor(ms * 0.024);
      monitor.getVideoPlaybackQuality = () => ({
        totalVideoFrames: mode === "audio-only" ? 1 : frames,
        droppedVideoFrames: mode === "all-dropped" ? frames : 0,
      });
      q.observe(ms);
    };
    // The preview can still show the HD buffered before the selection.
    monitor.videoHeight = 720;
    for (let t = 1000; t <= (mode === "stale" ? 2000 : 3000); t += 1000)
      play(t);
    if (mode === "low") reserve = 3.49;
    if (mode === "waiting") monitor.readyState = 2;
    const backedOff = q.stalled(
      1200,
      3657,
      true,
      mode === "hard" ? 1457 : 2045,
    );
    if (!["normal", "severe"].includes(mode)) {
      assert.equal(backedOff, true, mode);
      assert.equal(q.profile.height, 720);
      continue;
    }
    assert.equal(backedOff, false);
    for (let t = 4000; t <= 8000; t += 1000) play(t);
    // Measured queue, delivery and continuous reserve. First two
    // sampling times are synthetic; use the recorder's nominal cadence.
    for (const [i, [queued, delivery, ahead]] of [
      [311, 2148, 4214],
      [584, 1845, 4264],
      [mode === "severe" ? 1350 : 554, 1731, 4385],
    ].entries()) {
      const now = 8615 + 450 * i;
      reserve = ahead / 1000;
      play(now);
      q.sample({
        now,
        sentAt: now - delivery,
        capturedAt: now - delivery - queued,
        size: 125000,
      });
    }
    assert.equal(q.profile.height, mode === "severe" ? 720 : 1080, mode);
  }
});
test("RC4: Auto absorbs a blocked window while acknowledged video still plays", () => {
  const { q, monitor } = monitored();
  assert(q.choose(0));
  monitor.buffered = { length: 1, start: () => 168, end: () => 177.017 };
  // Mac -> Windows: oldest slice 1700 ms, no progress for 1565 ms,
  // then an ACK 601 ms later. The same range drains during the wait.
  monitor.currentTime = 172;
  assert.equal(q.stalled(0, 1700, true, 135), false);
  monitor.currentTime += 0.6;
  assert.equal(q.stalled(0, 2300, true, 135), false);
  q.sample({ capturedAt: 0, sentAt: 0, now: 2301, size: 125000 });
  assert.equal(q.stalled(450, 2340, true, 2301), false);
  assert.equal(q.profile.height, 1080);
  assert.equal(q.stalled(450, 4501, true, 2301), true);
  assert.equal(q.profile.height, 720);
});
test("RC4: early backoff still applies without playable reserve or outside Auto", () => {
  for (const mode of [
    "low",
    "gap",
    "paused",
    "seeking",
    "waiting",
    "ended",
    "manual",
  ]) {
    const { q, monitor } = monitored();
    if (mode !== "manual") assert(q.choose(0));
    monitor.currentTime = 10;
    monitor.buffered = {
      length: 2,
      start: (i) => (i ? 14 : 9),
      end: (i) => (i ? 24 : mode === "gap" ? 11 : mode === "low" ? 12.999 : 13),
    };
    if (mode === "waiting") monitor.readyState = 2;
    if (["paused", "seeking", "ended"].includes(mode)) monitor[mode] = true;
    assert.equal(q.stalled(0, 1349, true), false, mode);
    assert.equal(q.stalled(0, 1350, true), true, mode);
    assert.equal(q.profile.height, 720, mode);
  }
});
test("RC4: only the cold HD start gets one bounded wait for the first receipt", () => {
  for (const mode of [
    "cold",
    "resuming",
    "manual",
    "buffered",
    "advanced",
    "acked",
    "no-monitor",
  ]) {
    let t = 0;
    const monitor = {
      currentTime: mode === "advanced" ? 1 : 0,
      paused: true,
      buffered: { length: mode === "buffered" ? 1 : 0 },
    };
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      performance: { now: () => t },
    })(
      { videoWidth: 1920, videoHeight: 1080 },
      true,
      mode === "no-monitor" ? undefined : monitor,
      mode === "resuming",
    );
    q.choose(mode === "manual" ? 720 : 0);
    if (mode === "acked") {
      q.sample({ capturedAt: 0, sentAt: 3, now: 1776, size: 59351 });
      t = 1776;
      q.reset();
    }
    assert.equal(q.stalled(t, t + 1722, true), mode !== "cold", mode);
    if (mode !== "cold") continue;
    assert.equal(q.stalled(t, t + 2199, true), false);
    assert.equal(q.stalled(t, t + 2200, true), true);
    assert.equal(q.profile.height, 360);
  }
});
test("RC4: Auto rechecks contiguous reserve on every blocked frame", () => {
  const { q, monitor } = monitored();
  assert(q.choose(0));
  monitor.currentTime = 10;
  monitor.buffered = { length: 1, start: () => 0, end: () => 13 };
  assert.equal(q.stalled(0, 1350, true), false);
  monitor.currentTime += 0.04;
  assert.equal(q.stalled(0, 1390, true), true);
  assert.equal(q.profile.height, 720);
});
test("RC4: Auto keeps Full HD through late receipts while the acknowledged range plays", () => {
  for (const [reserve, wait] of [
    [4.083, 357],
    [4.682, 280],
  ]) {
    const { q, monitor } = monitored();
    assert(q.choose(0));
    monitor.buffered = { length: 1, start: () => 0, end: () => reserve };
    let t = 0;
    for (const queued of [810, 580, wait, 270, 0]) {
      q.sample({
        capturedAt: t,
        sentAt: t + queued,
        now: t + 2000,
        size: 90000,
      });
      assert.equal(q.profile.height, 1080);
      t += 450;
    }
  }
});
test("RC4: Auto protects HD during the Windows startup backlog only with playable reserve", () => {
  for (const mode of ["normal", "low", "severe", "paused", "gap", "manual"]) {
    const { q, monitor } = monitored();
    assert(q.choose(720));
    if (mode !== "manual") assert(q.choose(0));
    monitor.videoHeight = 720;
    monitor.currentTime = 1;
    monitor.paused = mode === "paused";
    // Queue, delivery and reserve from PAIRW7F. Slice spacing is modelled.
    const samples = [
      [335, 1936, 5860],
      [459, 1610, 6039],
      [574, 1531, 6025],
    ];
    for (const [i, [delay, ack, reserve]] of samples.entries()) {
      const capturedAt = i * 480;
      const sentAt = capturedAt + (mode === "severe" && i === 2 ? 1350 : delay);
      monitor.buffered = {
        length: 1,
        start: () => (mode === "gap" ? 2 : 0),
        end: () => 1 + (mode === "low" && i === 2 ? 2.99 : reserve / 1000),
      };
      q.sample({ capturedAt, sentAt, now: sentAt + ack, size: 150000 });
    }
    assert.equal(q.profile.height, mode === "normal" ? 720 : 360, mode);
  }
});
test("RC4: only a moving Auto HD monitor may absorb the Windows guest backlog below 3s", () => {
  for (const mode of [
    "queue",
    "stall",
    "hard",
    "low",
    "slow",
    "stale",
    "gap",
    "manual",
    "severe",
  ]) {
    const { q, monitor } = monitored();
    q.choose(720);
    if (mode !== "manual") q.choose(0);
    monitor.videoHeight = 720;
    let reserve = 2.243;
    monitor.buffered = {
      length: 1,
      start: () => (mode === "gap" ? monitor.currentTime + 0.1 : 0),
      end: () => monitor.currentTime + reserve,
    };
    // Measure local playout while the receipts are still in flight.
    for (let second = 1; second <= 3; second++) {
      monitor.currentTime = second;
      monitor.getVideoPlaybackQuality = () => ({
        totalVideoFrames: second * 24,
        droppedVideoFrames: mode === "slow" && second === 3 ? 8 : 0,
      });
      q.observe(second * 1000);
    }
    assert.equal(q.profile.height, 720, mode);
    if (mode === "stall" || mode === "hard") {
      reserve = 2.981;
      q.stalled(2000, mode === "hard" ? 4200 : 3847, true);
    } else {
      if (mode === "low") reserve = 2.199;
      for (const [i, queued] of [
        503,
        1354,
        mode === "severe" ? 1350 : 1343,
      ].entries()) {
        const capturedAt = 1500 + i * 450;
        const sentAt = capturedAt + queued;
        q.sample({
          capturedAt,
          sentAt,
          now: 3450 + i * 350 + (mode === "stale" ? 200 : 0),
          size: 125000,
        });
      }
    }
    assert.equal(
      q.profile.height,
      ["queue", "stall"].includes(mode) ? 720 : 360,
      mode,
    );
    if (mode === "queue") {
      q.sample({ capturedAt: 2850, sentAt: 4040, now: 4190, size: 125000 });
      assert.equal(q.profile.height, 720);
      q.sample({ capturedAt: 3300, sentAt: 4090, now: 4240, size: 125000 });
      assert.equal(q.profile.height, 360);
    }
  }
});
test("RC4: protect Auto HD for one startup window, never past a hard stall", () => {
  for (const ms of [6300, 7399, 7400]) {
    const { q, monitor } = monitored();
    q.choose(0);
    monitor.buffered = { length: 1, start: () => 0, end: () => 7.4 };
    assert(q.stalled(0, 2200, true));
    for (const offset of [-900, -450, 0]) {
      const now = 2200 + ms + offset;
      q.sample({
        capturedAt: now - 1750,
        sentAt: now - 400,
        now,
        size: 125000,
      });
    }
    assert.equal(q.profile.height, ms < 7400 ? 720 : 360);
    if (ms < 7400) {
      assert(q.stalled(2200 + ms, 4400 + ms, true));
      assert.equal(q.profile.height, 360);
    }
  }
});
test("RC4: Windows gradual ACK recovery keeps Auto in Full HD with over four seconds of video", () => {
  const { q, monitor } = monitored();
  assert(q.choose(0));
  // Recorded queue delays. Use the smallest observed reserve throughout;
  // the receipt timestamps here are synthetic, not a reconstruction of RTT.
  monitor.buffered = {
    length: 1,
    start: () => 0,
    end: () => monitor.currentTime + 4.31,
  };
  for (const [i, queued] of [253, 453, 641, 836, 701].entries()) {
    const capturedAt = i * 450;
    monitor.currentTime = capturedAt / 1000;
    q.sample({
      capturedAt,
      sentAt: capturedAt + queued,
      now: capturedAt + 1850,
      size: 125000,
    });
    assert.equal(q.profile.height, 1080);
  }
});
test("RC4: queued slices still count when reserve runs low, the queue is severe or the choice is manual", () => {
  for (const mode of ["low", "gap", "severe", "manual"]) {
    const { q, monitor } = monitored();
    if (mode !== "manual") assert(q.choose(0));
    monitor.buffered = {
      length: 2,
      start: (i) => (i ? 6 : 0),
      end: (i) => (i ? 12 : mode === "gap" ? 1 : 4),
    };
    for (let i = 0; i < 3; i++) {
      const t = i * 450;
      if (mode === "low" && i === 2) monitor.currentTime = 1.01;
      const wait = mode === "severe" ? 450 * (i + 1) : 350;
      q.sample({ capturedAt: t, sentAt: t + wait, now: t + 1800, size: 90000 });
    }
    assert.equal(q.profile.height, 720, mode);
  }
});
test("RC4: release of the queue brake is not a recorder stall before playing fires", () => {
  const { q, source, monitor } = monitored();
  assert(q.choose(0));
  monitor.buffered = { length: 1, start: () => 0, end: () => 3.687 };
  q.produced(95000, 50);
  source.paused = true;
  q.observe(100, true, 500);
  q.observe(1900, true, 500);
  source.paused = false;
  q.observe(2100, false);
  assert.equal(q.profile.height, 1080);
  q.observe(3449, false);
  assert.equal(q.profile.height, 1080);
  q.observe(3450, false);
  assert.equal(q.profile.height, 720);
});
test("RC4: a cold rejoin gets just one earlier manual retry, only after near-full HD cadence and clean ACKs", () => {
  function run(resuming, first, steady) {
    let now = 0,
      next = 0;
    const source = {
      videoWidth: 1920,
      videoHeight: 1080,
      readyState: 4,
      getVideoPlaybackQuality: () => ({
        totalVideoFrames: Math.floor(now * 0.024),
      }),
    };
    const monitor = {
      currentTime: 0,
      readyState: 4,
      buffered: {
        length: 1,
        start: () => 0,
        end: () => monitor.currentTime + 3.6,
      },
      videoHeight: 1080,
      getVideoPlaybackQuality: () => ({
        totalVideoFrames: Math.floor(now * 0.024),
        droppedVideoFrames: 0,
      }),
    };
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      performance: { now: () => now },
    })(source, true, monitor, resuming);
    assert(q.choose(1080));
    q.recorded(tracks, 0, false);
    let upAt, downAt;
    while (now < 40000) {
      monitor.currentTime = now / 1000;
      monitor.videoHeight = q.profile.height;
      q.capture(now, false);
      q.observe(now);
      if (now >= next) {
        for (let j = 0; j < 11; j++) q.recorded(picture, now, j === 10);
        q.sample({ capturedAt: now, sentAt: now, now: now + 60, size: 130000 });
        next += 450;
      }
      if (q.profile.height === 720) downAt ??= now;
      else if (downAt) upAt ??= now;
      now += 1000 / (now < 3050 ? first : upAt ? 18 : steady);
    }
    assert(downAt >= 3000 && downAt < 3200);
    if (upAt && upAt < 20000) assert.equal(q.profile.height, 720);
    return upAt;
  }
  assert(run(false, 19, 24) > 28000);
  assert(run(true, 19, 22) > 28000);
  assert.equal(run(true, 19, 20), undefined);
  const resumed = run(true, 19, 24);
  assert(resumed > 14000 && resumed < 16000);
});

test("RC4: a slow draw loop backs off before the monitor drains old smooth frames", () => {
  const { q, source } = monitored();
  let now = 0;
  const draws = (n, fps, held = false) => {
    for (let i = 0; i < n; i++) {
      q.capture(now, held);
      now += 1000 / fps;
    }
    return q.profile.height;
  };
  assert.equal(draws(100, 23), 1080);
  assert.equal(draws(80, 16, true), 1080);
  source.paused = true;
  assert.equal(draws(80, 16), 1080);
  source.paused = false;
  assert.equal(draws(10, 16), 1080);
  assert.equal(draws(90, 24), 1080);
  assert.equal(draws(90, 19), 720);
  assert.equal(draws(100, 16), 720);
  assert(q.choose(1080));
  assert.equal(draws(100, 22), 1080);
  assert(q.choose(0));
  assert.equal(draws(100, 22), 720);
});
test("RC4: Auto sheds sustained late Full HD captures, not a single jittery window", () => {
  const { q, source } = monitored();
  let t = 0;
  const start = () => {
    assert(q.choose(1080));
    assert(q.choose(0));
    q.capture(t, false);
  };
  // Model the two consecutive 3s buckets before the macOS saturation:
  // 68 and 70 ticks, with seven at least half a frame late in each.
  const window = (ticks, late) => {
    const from = t;
    for (let i = 1; i <= ticks; i++) {
      t = from + (3000 * i) / ticks;
      q.capture(t, false, i <= late ? 22 : 0);
    }
    return q.profile.height;
  };
  start();
  assert.equal(window(68, 7), 1080);
  assert.equal(window(70, 7), 720);
  start();
  assert.equal(window(68, 7), 1080);
  assert.equal(window(72, 7), 1080);
  assert.equal(window(70, 7), 1080);
  assert.equal(window(68, 1), 1080);
  assert.equal(window(70, 7), 1080);
  source.paused = true;
  q.capture(t, false);
  source.paused = false;
  q.capture(t, false);
  assert.equal(window(68, 7), 1080);
  assert(q.choose(1080));
  q.capture(t, false);
  assert.equal(window(68, 7), 1080);
  assert.equal(window(70, 7), 1080);
});
test("RC4: Full HD leaves CPU headroom only after a strained HD capture on small hosts", () => {
  function run(cores, count, late) {
    let t = 0;
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      navigator: { hardwareConcurrency: cores },
      performance: { now: () => t },
    })({ videoWidth: 1920, videoHeight: 1080, readyState: 4 }, true);
    for (let i = 0; i <= count; i++) {
      t = (3000 * i) / count;
      q.capture(t, false, i <= late ? 25 : 0);
    }
    assert.equal(q.profile.fps, 24);
    q.choose(1080);
    const rate = q.profile.fps;
    q.choose(0);
    for (let i = 0; i < 10 * rate; i++)
      q.capture(3000 + (1000 * i) / rate, false);
    assert.equal(q.profile.height, 1080);
    return rate;
  }
  assert.equal(run(3, 66, 10), 22);
  assert.equal(run(4, 70, 6), 22);
  assert.equal(run(8, 66, 10), 24);
  assert.equal(run(undefined, 66, 10), 24);
  assert.equal(run(3, 72, 10), 24);
  assert.equal(run(3, 68, 0), 24);
});
test("RC4: the lower capture rate does not excuse dropped frames at the decoder", () => {
  for (const manual of [true, false]) {
    for (const [sourceFps, drops, expected] of [
      [24, 5, 720],
      [24, 4, 1080],
      [20, 5, 1080],
    ]) {
      const { q, source, seconds, monitor } = monitored(4);
      source.readyState = 4;
      monitor.buffered = {
        length: 1,
        start: () => 0,
        end: () => monitor.currentTime + 5,
      };
      assert(q.choose(720));
      for (let i = 0; i <= 70; i++)
        q.capture((3000 * i) / 70, false, i > 0 && i <= 6 ? 25 : 0);
      assert(q.choose(1080));
      if (!manual) assert(q.choose(0));
      assert.equal(q.profile.fps, 22);
      assert.equal(seconds(4, 22, sourceFps, drops), expected);
    }
  }
});
test("RC4: sustained slow capture at 720p cannot keep pushing Auto back to 1080p", () => {
  let t = 0.1;
  const q = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  })({ videoWidth: 1920, videoHeight: 1080, readyState: 4 }, true);
  let next = t;
  function run(fps, n) {
    const seen = new Set();
    for (let i = 0; i < n; i++) {
      q.capture(t, false);
      if (t >= next) {
        q.sample({ capturedAt: t, sentAt: t, now: t + 60, size: 80000 });
        next += 450;
      }
      seen.add(q.profile.height);
      t += 1000 / fps;
    }
    return [...seen];
  }
  assert.deepEqual(run(21, 2300), [720]);
  assert.deepEqual(run(24, 480), [720, 1080]);
  assert.deepEqual(run(22.5, 800), [1080]);
  assert(q.choose(1080));
  assert.deepEqual(run(20, 800), [1080]);
});
test("RC4: Auto needs sustained capture headroom to retry a failed Full HD profile", () => {
  let t = 0,
    ack = 0;
  const source = { videoWidth: 1920, videoHeight: 1080, readyState: 4 };
  const q = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  })(source, true);
  const run = (fps, seconds) => {
    const seen = new Set();
    const end = t + seconds * 1000;
    for (; t < end; t += 1000 / fps) {
      q.capture(t, false);
      if (t >= ack) {
        q.sample({ capturedAt: t, sentAt: t, now: t + 60, size: 80000 });
        ack += 450;
      }
      seen.add(q.profile.height);
    }
    return [...seen];
  };
  assert.deepEqual(run(24, 12), [720, 1080]);
  assert.deepEqual(run(22, 7), [1080, 720]);
  assert.deepEqual(run(23.2, 45), [720]);
  assert.deepEqual(run(24, 6), [720]);
  assert.deepEqual(run(23, 8), [720]);
  assert.deepEqual(run(24, 13), [720]);
  source.readyState = 1;
  assert.deepEqual(run(24, 7), [720]);
  source.readyState = 4;
  assert.deepEqual(run(24, 10), [720]);
  assert.deepEqual(run(24, 12), [720, 1080]);
  assert.deepEqual(run(22, 7), [1080, 720]);
  assert(q.choose(1080));
  assert.deepEqual(run(22, 12), [1080]);
});
test("RC4: a Full HD encoder cooldown must not postpone HD after a separate network outage", () => {
  let t = 0;
  const q = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  })({ videoWidth: 1920, videoHeight: 1080, readyState: 4 }, true);
  assert(q.choose(1080));
  assert(q.choose(0));
  // A slow encoder drops to HD. The network then stalls independently.
  for (; t <= 3000; t += 50) q.capture(t, false);
  assert.equal(q.profile.height, 720);
  assert(q.stalled(t, t + 2250, true));
  t += 2250;
  assert.equal(q.profile.height, 360);
  let next = t;
  function advance(end) {
    for (; t < end; t += 1000 / q.profile.fps) {
      q.capture(t, false);
      if (t >= next) {
        q.sample({ capturedAt: t, sentAt: t, now: t + 60, size: 80000 });
        next += 450;
      }
    }
    return q.profile.height;
  }
  assert.equal(advance(10000), 360);
  assert.equal(advance(12000), 720);
  assert.equal(advance(23000), 720);
  assert.equal(advance(32000), 1080);
});
test("RC4: a second Auto overload spaces out Full HD probes but still recovers HD", () => {
  let t = 0,
    ack = 0;
  const q = runInNewContext(script("quality") + ";createDirectQuality", {
    performance: { now: () => t },
  })({ videoWidth: 1920, videoHeight: 1080, readyState: 4 }, true);
  const changes = [];
  let prior = 720;
  function until(end) {
    for (; t < end; t += 1000 / (q.profile.height === 1080 ? 12 : 24)) {
      q.capture(t, false);
      if (t >= ack) {
        q.sample({ capturedAt: t, sentAt: t, now: t + 60, size: 80000 });
        ack += 450;
      }
      if (q.profile.height !== prior) changes.push(q.profile.height);
      prior = q.profile.height;
    }
  }
  until(50000);
  assert.deepEqual(changes, [1080, 720, 1080, 720]);
  assert(q.stalled(t, t + 2300, true));
  t += 2300;
  ack = t;
  until(110000);
  assert.deepEqual(changes.slice(4), [360, 720]);
  until(160000);
  assert.deepEqual(changes.slice(6), [1080, 720]);
});
test("RC4: a late recorder can exhaust the reserve before the next ACK", () => {
  const { q, source, monitor } = monitored();
  let reserve = 5.2;
  monitor.buffered = {
    length: 1,
    start: () => 0,
    end: () => monitor.currentTime + reserve,
  };
  q.produced(95000, 50);
  q.observe(1500);
  assert.equal(q.profile.height, 1080);
  reserve = 3.9;
  source.seeking = true;
  q.observe(1600);
  source.seeking = false;
  q.produced(96000, 1700);
  q.observe(3000);
  assert.equal(q.profile.height, 1080);
  q.observe(3100);
  assert.equal(q.profile.height, 720);
  q.observe(7100);
  assert.equal(q.profile.height, 720);
});
test("RC4: waiting for fresh recorder data is independent of old held frames", () => {
  for (const fresh of [true, false]) {
    let t = 0;
    const source = { videoWidth: 1920, videoHeight: 1080 };
    const monitor = {
      videoHeight: 1080,
      readyState: 4,
      currentTime: 9,
      buffered: { length: 1, start: () => 0, end: () => 13 },
    };
    const q = runInNewContext(script("quality") + ";createDirectQuality", {
      performance: { now: () => t },
    })(source, true, monitor);
    q.choose(1080);
    q.produced(95000, 50);
    q.observe(100, true);
    q.observe(550, true);
    t = 800;
    q.reset(); // playing after a hold or seek
    if (fresh) q.produced(96000, 910);
    q.observe(2100);
    assert.equal(q.profile.height, 1080);
    q.observe(2300);
    assert.equal(q.profile.height, 720);
  }
});
test("RC4: a sustained network brake while draining the monitor reduces Full HD only once", () => {
  const { q, source, monitor } = monitored();
  let reserve = 4.12;
  monitor.buffered = {
    length: 1,
    start: () => 0,
    end: () => monitor.currentTime + reserve,
  };
  source.paused = true;
  q.observe(0, true);
  q.observe(1200, true);
  assert.equal(q.profile.height, 1080);
  reserve = 2.46;
  q.observe(1400, false);
  q.observe(4000, false); // user pause
  assert.equal(q.profile.height, 1080);
  q.observe(5000, true);
  q.observe(5400, true);
  assert.equal(q.profile.height, 1080);
  q.observe(6000, true);
  assert.equal(q.profile.height, 720);
  q.observe(8670, true);
  assert.equal(q.profile.height, 720);
});
test("RC4: an automatic queue brake cannot restart the blocked ACK deadline", () => {
  for (const reserve of [2.41, 5.017]) {
    const { q, source, monitor } = monitored();
    assert(q.choose(0));
    monitor.buffered = { length: 1, start: () => 0, end: () => reserve };
    source.paused = true;
    q.reset();
    q.observe(1826, true, 1826);
    assert.equal(q.profile.height, reserve < 3 ? 720 : 1080);
    q.observe(2199, true, 2199);
    assert.equal(q.profile.height, reserve < 3 ? 720 : 1080);
    q.observe(2200, true, 2200);
    q.observe(2600, true, 2600);
    assert.equal(q.profile.height, 720);
  }
});
test("RC4: held frames reach the monitor later, not a second encoder failure", () => {
  const { q, seconds } = monitored();
  q.observe(0, true);
  assert.equal(seconds(6, 24), 1080);
  assert.equal(seconds(3, 5), 1080);
  assert.equal(seconds(2, 5), 720);
});
test("RC4: hidden source counters can stall; only smooth output earns a step up", () => {
  const { q, monitor, seconds } = monitored();
  assert(q.choose(720));
  assert(q.choose(0));
  monitor.videoHeight = 720;
  assert.equal(seconds(8, 8, 0), 720);
  assert.equal(seconds(10, 23, 0), 1080);
});
test("RC4: a brief HD output dip with a full buffer must not force 15 fps", () => {
  for (const [reserve, fps, afterTwo] of [
    [6, 14, 720],
    [2, 14, 360],
    [6, 0, 360],
  ]) {
    const { q, monitor, seconds } = monitored();
    assert(q.choose(720));
    assert(q.choose(0));
    monitor.videoHeight = 720;
    monitor.buffered = {
      length: 1,
      start: () => 0,
      end: () => monitor.currentTime + reserve,
    };
    assert.equal(seconds(3, 23), 720);
    assert.equal(seconds(2, fps), afterTwo);
    if (afterTwo === 720) {
      assert.equal(seconds(2, 23), 720);
      assert.equal(seconds(3, 14), 720);
      assert.equal(seconds(1, 14), 360);
    }
  }
});
test("RC4: only fresh smooth HD protects an old sparse buffer; a real decoder failure still wins", () => {
  for (const mode of ["smooth", "sparse", "stale", "drops", "pause"]) {
    const { q, monitor, seconds } = monitored();
    assert(q.choose(720));
    assert(q.choose(0));
    monitor.videoHeight = 720;
    monitor.buffered = {
      length: 1,
      start: () => 0,
      end: () => monitor.currentTime + 6,
    };
    seconds(3, 24);
    q.recorded(tracks, 3000, false);
    for (let i = 1; i <= 6; i++) {
      if (i === 4 && mode === "pause") q.reset();
      const height = seconds(1, 6, 24, mode === "drops" ? 3 : 0, (at) => {
        if (mode === "stale" && i > 3) return;
        const n = mode === "sparse" ? 4 : 12;
        for (let j = 0; j < n; j++) q.recorded(picture, at, j === n - 1);
      });
      if (mode === "pause") {
        assert.equal(height, 720);
        continue;
      }
      const limit = mode === "smooth" ? 6 : 4;
      assert.equal(height, i >= limit ? 360 : 720, mode);
    }
  }
});

test("RC4: a starving encoder backs off despite fast ACKs and recovers only after stable playback", () => {
  const { seconds, monitor } = monitored();
  assert.equal(seconds(1, 4), 1080);
  assert.equal(seconds(1, 3), 720);
  assert.equal(seconds(8, 3), 720); // old buffered 1080 frames
  monitor.videoHeight = 720;
  assert.equal(seconds(11, 23), 720);
  assert.equal(seconds(8, 23), 1080);
});
test("RC4: do not confuse low-rate content, pauses, seeks or one dip with overload", () => {
  const { seconds, monitor, source, q } = monitored();
  assert.equal(seconds(4, 10, 10), 1080);
  assert.equal(seconds(1, 0), 1080);
  assert.equal(seconds(1, 23), 1080);
  for (const [v, k] of [
    [source, "paused"],
    [source, "seeking"],
    [monitor, "paused"],
    [monitor, "seeking"],
  ]) {
    v[k] = true;
    assert.equal(seconds(4, 0), 1080);
    v[k] = false;
    assert.equal(seconds(1, 0), 1080);
  }
  assert.equal(seconds(2, 24, 24, 21), 720);
  monitor.videoHeight = 720;
  assert.equal(seconds(4, 6), 360);
  assert(q.choose(720));
  assert.equal(seconds(40, 23), 720);
});
test("delivery, not a few fast ACKs or a low volume, earns each quality step", () => {
  const { quality, send } = sender();
  assert.equal(quality.profile.height, 360);
  assert.equal(send(14), 360);
  assert.equal(send(40, 100, 6500), 360);
  assert.equal(send(15), 720);
  assert.equal(send(1, 420), 720);
  assert.equal(send(), 720);
  assert.equal(send(2, 420), 360);
  assert.equal(send(2, 70, 25000, 340), 180);
  assert.equal(send(12), 360);
  assert.equal(send(15), 720);
});
test("lower quality while still awaiting ACK; ignore the delayed observation", () => {
  const { quality, send } = sender();
  assert.equal(send(15), 720);
  assert.equal(quality.stalled(7200, 7779), false);
  assert.equal(quality.stalled(7200, 7780), true);
  assert.equal(quality.profile.height, 180);
  assert.equal(send(12), 360);
  assert.equal(quality.stalled(7200, 15000), false);
  assert.equal(quality.profile.height, 360);
});
test("fast ACKs cannot override encoder pressure; old output ages out", () => {
  const { quality, send } = sender();
  assert.equal(send(15), 720);
  for (let i = 0; i < 20; i++) quality.produced(47 * 1024, i * 450);
  assert.equal(quality.profile.height, 360);
  quality.reset();
  quality.produced(47 * 1024, 9000);
  assert.equal(quality.profile.height, 180);
  quality.produced(47 * 1024, 19000);
  assert.equal(send(12), 360);
  quality.produced(47 * 1024, 19100);
  assert.equal(quality.profile.height, 360);
});
test("pause and seek discard stale samples; a small source cannot be promoted to HD", () => {
  const { quality, video, send } = sender();
  assert.equal(send(14), 360);
  quality.reset();
  assert.equal(send(), 360);
  for (const key of ["paused", "seeking"]) {
    video[key] = true;
    assert.equal(send(30), 360);
    assert.equal(send(1, 1300), 360);
    video[key] = false;
  }
  quality.reset();
  quality.sample({ capturedAt: 100, sentAt: 120, now: 25000, size: 30000 });
  assert.equal(quality.profile.height, 360);
  assert.equal(sender(320, 240).send(40), 180);
  assert.equal(sender(1024, 576).send(40), 360);
});

const { createDirectBuffer, directReserve } = runInNewContext(
  script("player") + ";({createDirectBuffer,directReserve})",
  { performance },
);
test("start, refill, catch up gently and drain even a very short last clip", () => {
  const next = createDirectBuffer();
  assert.equal(next(0.5).target, 1.65);
  assert.equal(next(1.7).target, 0);
  assert.equal(next(0.22).target, 0);
  assert.equal(next(0.1).target, 2);
  assert.equal(next(1.8).target, 2);
  assert.equal(next(2).target, 0);
  assert.equal(next(4).rate, 1.04);
  assert.equal(next(2.5).rate, 1.04);
  assert.equal(next(1.9).rate, 1);
  assert.equal(next(0.1).target, 2.5);
  assert.equal(next(0.1, true).target, 0);
  assert.equal(createDirectBuffer()(0.5, true).target, 0);
});
test("room: preload before playback and refill without waiting at the end", () => {
  const next = createDirectBuffer(true);
  assert.equal(next(2, false).target, 7.4);
  assert.equal(next(6, false).target, 7.4);
  assert.equal(next(7.39, false).target, 7.4);
  assert.equal(next(7.4, false).target, 0);
  assert.equal(next(0.1, false).target, 7.8);
  assert.equal(next(5.9, false).target, 7.8);
  assert.equal(next(0.4, true).target, 0);
});
test("RC4 restarts a movie sooner and rebuilds, but never shortens a starvation refill", () => {
  const resumed = createDirectBuffer(true, true);
  assert.equal(resumed(0.8).target, 5.4);
  assert.equal(resumed(2.4).target, 5.4);
  assert.equal(resumed(3.5).target, 5.4);
  assert.equal(resumed(5.4).target, 0);
  assert.equal(resumed(5.4).rate, 0.98);
  assert.equal(resumed(6.2).rate, 1);
  assert.equal(resumed(0.1).target, 7.8);
  assert.equal(resumed(2.8).target, 7.8);
  assert.equal(resumed(0.5, true).target, 0);
  assert.equal(createDirectBuffer(false, true)(0.5).target, 1.65);
});
test("RC4: resume leaves one recorder slice above the quality guard, but drains a short tail", () => {
  const resume = createDirectBuffer(true, true);
  assert.equal(resume(5.39).target, 5.4);
  assert.equal(resume(5.4).target, 0);
  assert.equal(resume(5.4 - 0.45).target, 0);
  const tail = createDirectBuffer(true, true);
  assert.equal(tail(3.15).target, 5.4);
  assert.deepEqual({ ...tail(3.15, true) }, { target: 0, rate: 1 });
});
test("RC4: a restored movie absorbs a 3.5 s source hold plus one late slice", () => {
  for (const phase of [0, 150, 300]) {
    let now = 0,
      position = 0;
    const policy = runInNewContext(
      script("player") + ";createDirectBuffer(true, true)",
      {
        performance: { now: () => now },
      },
    );
    // Twelve 450 ms slices at the short restart. Playback continues
    // during the hold; afterwards data arrives at normal speed again.
    for (; now < 47000; now += 50) {
      const missed = Math.min(3950, Math.max(0, now - 35000 - phase));
      const tail = 5.4 + Math.floor((now - missed) / 450) * 0.45;
      const step = policy(
        tail - position,
        false,
        undefined,
        undefined,
        position,
      );
      assert.equal(step.target, 0, "starved at " + now);
      assert(step.rate >= 0.98);
      assert(tail - position > 1, "too little headroom for the decoder");
      position += step.rate * 0.05;
    }
    assert.equal(
      policy(0.1, false, undefined, undefined, position).target,
      7.8,
    );
  }
});

test("RC4: a lagging monitor still catches a guest draining excess reserve", () => {
  const [next, rate] = runInNewContext(
    script("player") + ";[createDirectBuffer(true),directPlayoutRate]",
    { performance },
  );
  const normal = next(8.2);
  const drain = next(8.7);
  assert.equal(rate(drain), 1.015);
  // Either peer can enter and leave catch-up alone. A correction must
  // close a sustained drift even before the other buffer changes state.
  assert(rate(normal, 1.025) > rate(drain));
  assert(rate(drain, 0.975) < rate(normal));
  assert(rate(drain, 1.025) > rate(drain));
  assert(rate(drain, 0.975) < rate(drain));
  assert.equal(rate(drain, 1.08), 1.08);
  assert.equal(rate(drain, 1.025, true), 1);
  assert.equal(rate(next(7.2), 1.025), 1.025);
});

test("RC4 rebuilds a depleted movie reserve without reacting to jitter or overriding EOF", () => {
  let now = 0;
  const [next, rate] = runInNewContext(
    script("player") + ";[createDirectBuffer(true),directPlayoutRate]",
    { performance: { now: () => now } },
  );
  assert.equal(next(7.5).rate, 1);
  assert.equal(next(2).rate, 1);
  now += 1900;
  assert.equal(next(3.1).rate, 1);
  now += 2500;
  assert.equal(next(1.62).rate, 1);
  now += 2000;
  let ahead = 2;
  const low = next(ahead);
  assert.equal(rate(low), 0.98);
  assert.equal(rate(low, 1.02), 0.98 * 1.02);
  assert.equal(rate(low, 0.92), 0.92);
  assert.equal(rate(low, 1.04, true), 1);
  for (let i = 0; i < 160; i++) {
    now += 1000;
    ahead += 1 - rate(next(ahead));
  }
  assert(ahead >= 5 && ahead <= 5.03);
  assert.equal(next(ahead).rate, 1);
  assert.equal(next(0.1).target, 7.8);
  assert.equal(next(1.9, true).rate, 1);
});
test("RC4: rebuild a persistently thin reserve before the next backlog, not on jitter", () => {
  let now = 0;
  const next = runInNewContext(script("player") + ";createDirectBuffer(true)", {
    performance: { now: () => now },
  });
  assert.equal(next(7.5).rate, 1);
  assert.equal(next(4.4).rate, 1);
  now += 1900;
  assert.equal(next(4.5).rate, 1);
  now += 1000;
  assert.equal(next(3.55).rate, 1);
  now += 1999;
  assert.equal(next(4.1).rate, 1);
  now += 1;
  assert.equal(next(4.2).rate, 0.98);
  assert.equal(next(4.8).rate, 0.98);
  assert.equal(next(5).rate, 1);
  assert.equal(next(3.8).rate, 1);
  assert.equal(next(0.1).target, 7.8);
  assert.equal(next(4, true).rate, 1);
});
test("RC4: a 450 ms slice crossing the HD threshold cannot reset a thin reserve", () => {
  let now = 0;
  const next = runInNewContext(script("player") + ";createDirectBuffer(true)", {
    performance: { now: () => now },
  });
  next(7.5);
  for (now = 0; now <= 4000; now += 250) {
    const ahead = 3.25 - (now % 450) / 1000;
    assert.equal(next(ahead).rate, now < 2000 ? 1 : 0.98);
  }
  assert.equal(next(5).rate, 1);
  next(3.2);
  now += 2001;
  assert.equal(next(3.2).rate, 1);
  now += 2000;
  assert.equal(next(3.2).rate, 0.98);
});
test("repeated starvation grows the reserve, stable playback resets it, END never waits", () => {
  let now = 0;
  const next = runInNewContext(script("player") + ";createDirectBuffer()", {
    performance: { now: () => now },
  });
  for (const refill of [2, 2.5, 3, 3.5, 3.5]) {
    assert.equal(next(4).target, 0);
    now += 3000;
    assert.equal(next(0.1).target, refill);
    assert.equal(next(refill - 0.1).target, refill);
  }
  assert.equal(next(4).rate, 1);
  now += 21000;
  assert.equal(next(0.1).target, 2);
  assert.equal(next(0, true).target, 0);
});

test("RC4: absorb a short ACK gap without recording a pause, still brake before queue exhaustion", () => {
  const brake = runInNewContext(script("broadcast") + ";createSourceBrake");
  for (const limit of [
    [2300, 0, 1],
    [500, 896 * 1024, 20],
    [800, 70000, 28],
  ]) {
    const video = {
      paused: false,
      pause() {
        this.paused = true;
      },
    };
    const update = brake({ video }, {}, () => true, true);
    assert(!update(2299, 827 * 1024, 21));
    assert(!video.paused);
    assert(update(...limit));
    assert(video.paused);
  }
});
test("source brake drains the queue and ignores late play results on a new encoder", async () => {
  const brake = runInNewContext(script("broadcast") + ";createSourceBrake");
  let active = true,
    plays = 0;
  const request = Promise.withResolvers(),
    button = { disabled: false };
  const video = {
    paused: false,
    pause() {
      this.paused = true;
    },
    play() {
      plays++;
      return request.promise;
    },
  };
  const clip = { video, pauseRequested: false };
  const update = brake(clip, button, () => active);
  assert(!update(1499, 0, 0));
  assert(update(1500, 0, 0));
  assert(video.paused && button.disabled);
  assert(update(399, 0, 2));
  assert(update(300, 65536, 1));
  assert(!update(300, 0, 1));
  update(300, 0, 1);
  assert.equal(plays, 1);
  active = false;
  button.textContent = "next";
  request.reject(Error("late"));
  await Promise.resolve();
  assert.equal(button.textContent, "next");
  assert(!clip.pauseRequested);
});

test("backpressure never restarts a user pause and a denied play leaves manual resume", async () => {
  const brake = runInNewContext(script("broadcast") + ";createSourceBrake");
  const button = { disabled: false };
  let calls = 0;
  const video = {
    paused: true,
    pause() {
      this.paused = true;
    },
    play() {
      calls++;
      return Promise.reject(Error("blocked"));
    },
  };
  const clip = { video, pauseRequested: true };
  const update = brake(clip, button, () => true);
  assert(!update(3000, 0, 8));
  update(0, 0, 0);
  assert.equal(calls, 0);
  clip.pauseRequested = video.paused = false;
  assert(update(0, 196608, 0));
  update(0, 0, 0);
  await Promise.resolve();
  assert(clip.pauseRequested && !button.disabled);
  assert.equal(button.textContent, "Продолжить");
});

test("RC4: pace burst appends, cancel on leave and bound a stalled decoder", async () => {
  let now = 0;
  const controller = new AbortController();
  const video = { currentTime: 0, buffered: { length: 1, end: () => 9.5 } };
  let advance = true;
  const wait = runInNewContext(script("player") + ";waitForPlaybackRoom", {
    performance: { now: () => now },
    setTimeout(fn, ms) {
      now += ms;
      if (advance) video.currentTime = now / 1000;
      fn();
    },
  });
  await wait(video, controller.signal);
  assert.equal(now, 1000);
  advance = false;
  video.currentTime = 0;
  await assert.rejects(wait(video, controller.signal), /BUFFER_STALLED/);
  assert.equal(now, 3400);
  controller.abort();
  await wait(video, controller.signal);
  assert.equal(now, 3400);
});
test("never count a future range across a gap as playable reserve", () => {
  const ranges = { length: 2, start: (i) => [0, 8][i], end: (i) => [4, 12][i] };
  assert.equal(directReserve(ranges, 3), 1);
  assert.equal(directReserve(ranges, 6), 0);
  assert.equal(directReserve(ranges, 9), 3);
  assert.equal(directReserve({ length: 0 }, 0), 0);
});

function waitingPlayer(bufferedMovie = false, presented = () => -1) {
  let time = 0,
    timer,
    active = true;
  const controller = new AbortController();
  const video = Object.assign(new EventTarget(), {
    paused: false,
    seeking: false,
    ended: false,
    readyState: 2,
    currentTime: 185,
    buffered: { length: 1, start: () => 171, end: () => 187 },
  });
  const install = runInNewContext(script("player") + ";watchBufferedWait", {
    performance: { now: () => time },
    setTimeout(fn, delay) {
      assert.equal(delay, 240);
      assert(!timer);
      return (timer = fn);
    },
    clearTimeout(id) {
      if (id === timer) timer = undefined;
    },
  });
  const blocked = install(
    video,
    controller.signal,
    () => active,
    () => bufferedMovie,
    presented,
  );
  return {
    video,
    blocked,
    wait: () => video.dispatchEvent(new Event("waiting")),
    fire(ms = 240) {
      time += ms;
      const current = timer;
      timer = undefined;
      current?.();
    },
    scheduled: () => !!timer,
    leave: () => controller.abort(),
    finish: () => {
      active = false;
    },
  };
}

test("RC4: a moving clock with a frozen picture re-primes once per crossed movie gap", () => {
  for (const next of [0.877, 1.116]) {
    let frame = 0.483;
    const p = waitingPlayer(true, () => frame);
    const v = p.video;
    v.readyState = 4;
    v.buffered = {
      length: 3,
      start: (i) => [0, next, 6.4][i],
      end: (i) => [0.551, 6, 9][i],
    };
    const advance = (t) => {
      v.currentTime = t;
      v.dispatchEvent(new Event("timeupdate"));
      return v.currentTime;
    };
    assert.equal(advance(next - 0.02), next - 0.02);
    assert.equal(advance(next + 0.15), next + 0.15 + 0.001);
    assert.equal(advance(next + 0.25), next + 0.25);
    assert.equal(advance(6.6), 6.6, "no frame in preceding range");
    frame = 5.94;
    assert.equal(advance(6.7), 6.7 + 0.001);
    p.leave();
  }
});

test("RC4: no moving-clock seek without positive evidence of a stranded picture", () => {
  for (const mode of [
    "fresh",
    "no-frame",
    "early",
    "long",
    "island",
    "continuous",
    "paused",
    "seeking",
    "ended",
    "waiting",
    "inactive",
    "demo",
    "abort",
  ]) {
    const frame = mode === "fresh" ? 1.05 : mode === "no-frame" ? -1 : 0.48;
    const p = waitingPlayer(mode !== "demo", () => frame);
    const v = p.video;
    v.readyState = mode === "waiting" ? 2 : 4;
    v.buffered = {
      length: mode === "continuous" ? 1 : 2,
      start: (i) => [0, mode === "long" ? 1.4 : 0.88][i],
      end: (i) => [0.55, mode === "island" ? 1.3 : 8][i],
    };
    const pos = (v.currentTime =
      mode === "early" ? 0.89 : mode === "long" ? 1.65 : 1.2);
    if (mode === "inactive") p.finish();
    if (mode === "abort") p.leave();
    if (["paused", "seeking", "ended"].includes(mode)) v[mode] = true;
    v.dispatchEvent(new Event("timeupdate"));
    assert.equal(v.currentTime, pos, mode);
    p.leave();
  }
});

test("RC4: a decoder stranded just before a sealed gap can release a full append queue", async () => {
  for (const [movie, tail, after, end, resume] of [
    [true, 0.069, 185.26, 193.64, true],
    [false, 0.069, 185.26, 193.64, false],
    [true, 0.18, 185.26, 193.64, false],
    [true, 0.069, 185.87, 193.64, false],
    [true, 0.069, 185.26, 185.5, false],
  ]) {
    const p = waitingPlayer(movie);
    p.video.buffered = {
      length: 2,
      start: (i) => [170, after][i],
      end: (i) => [185 + tail, end][i],
    };
    p.wait();
    assert.equal(p.video.currentTime, 185);
    p.fire();
    assert.equal(p.video.currentTime, resume ? after + 0.001 : 185);
    if (resume) {
      const wait = runInNewContext(script("player") + ";waitForPlaybackRoom", {
        performance,
        setTimeout: () => assert.fail("append did not resume"),
      });
      await wait(p.video, new AbortController().signal);
    }
    p.leave();
  }
});
test("RC4: only a full, stationary movie can leave a stranded WebM slice", async () => {
  for (const mode of [
    "frozen",
    "moving",
    "pause",
    "gap",
    "ready",
    "demo",
    "abort",
    "long",
  ]) {
    let ms = 0;
    const p = waitingPlayer(mode !== "demo");
    const v = p.video;
    const ctrl = new AbortController();
    v.buffered = {
      length: 2,
      start: (i) => [170, mode === "gap" ? 185.8 : 185.495][i],
      end: (i) => [mode === "long" ? 185.47 : 185.277, 193.64][i],
    };
    const wait = runInNewContext(script("player") + ";waitForPlaybackRoom", {
      performance: { now: () => ms },
      setTimeout(fn, delay) {
        ms += delay;
        if (mode === "moving") v.currentTime = 185 + ms / 1000;
        if (mode === "pause") v.paused = true;
        if (mode === "ready") v.readyState = 4;
        if (mode === "abort") ctrl.abort();
        fn();
      },
    });
    const result = wait(v, ctrl.signal, p.blocked);
    if (mode === "frozen") {
      await result;
      assert.equal(v.currentTime, 185.495 + 0.001);
      assert(ms >= 500 && ms < 1000);
    } else if (mode === "moving" || mode === "abort") {
      await result;
      assert.equal(v.currentTime, mode === "abort" ? 185 : 185 + ms / 1000);
    } else {
      await assert.rejects(result, /BUFFER_STALLED/);
      assert.equal(ms, 2400);
      assert.equal(v.currentTime, 185);
    }
    p.leave();
  }
});
test("RC4: a second sealed range cannot inherit the first range's cooldown", () => {
  const p = waitingPlayer(true);
  p.video.buffered = {
    length: 3,
    start: (i) => [170, 185.26, 185.55][i],
    end: (i) => [185.069, 185.33, 194][i],
  };
  p.wait();
  p.fire();
  assert.equal(p.video.currentTime, 185.26 + 0.001);
  p.wait();
  p.fire();
  assert.equal(p.video.currentTime, 185.55 + 0.001);
  // Neither a duplicate wait nor a seek that lands back on the same
  // edge may trigger another jump.
  p.wait();
  p.fire();
  assert.equal(p.video.currentTime, 185.55 + 0.001);
  p.video.currentTime = 185.26 + 0.001;
  p.wait();
  p.fire();
  assert.equal(p.video.currentTime, 185.26 + 0.001);
  p.leave();
});
test("RC4: waiting during a gap seek needs no second notification after seeked", () => {
  for (const action of ["wait", "progress", "pause", "abort"]) {
    const p = waitingPlayer(true);
    const v = p.video;
    v.buffered = {
      length: 3,
      start: (i) => [170, 185.26, 185.55][i],
      end: (i) => [185.069, 185.33, 194][i],
    };
    p.wait();
    p.fire();
    assert.equal(v.currentTime, 185.26 + 0.001);
    v.seeking = true;
    v.dispatchEvent(new Event("seeking"));
    p.wait();
    assert(!p.scheduled());
    v.seeking = false;
    v.dispatchEvent(new Event("seeked"));
    if (action === "abort") p.leave();
    if (action === "progress") v.currentTime += 0.03;
    if (action === "pause") v.dispatchEvent(new Event("pause"));
    const previous = v.currentTime;
    p.fire();
    assert.equal(v.currentTime, action === "wait" ? 185.55 + 0.001 : previous);
    p.leave();
  }
});
test("a persistent buffered wait re-primes one decoder once, with a cooldown", () => {
  const p = waitingPlayer();
  p.wait();
  p.wait();
  assert(p.scheduled());
  p.fire();
  assert.equal(p.video.currentTime, 185.001);
  p.wait();
  assert(!p.scheduled());
  p.fire(4001);
  p.wait();
  assert(p.scheduled());
  p.leave();
  assert(!p.scheduled());
});

test("never seek across a gap, through starvation, after progress or after leaving", () => {
  for (const change of [
    ({ video }) =>
      (video.buffered = {
        length: 2,
        start: (i) => [179, 185.03][i],
        end: (i) => [184, 188][i],
      }),
    ({ video }) => (video.buffered.end = () => 185.4),
    ({ video }) => (video.currentTime += 0.1),
    ({ video }) => (video.readyState = 4),
    ({ video }) => (video.paused = true),
    ({ video }) => (video.seeking = true),
    ({ video }) => (video.ended = true),
    (p) => p.finish(),
    (p) => p.leave(),
    ...["pause", "playing", "seeking", "ended"].map(
      (event) =>
        ({ video }) =>
          video.dispatchEvent(new Event(event)),
    ),
  ]) {
    const p = waitingPlayer();
    p.wait();
    change(p);
    const position = p.video.currentTime;
    p.fire();
    assert.equal(p.video.currentTime, position);
  }
});

test("early unmute respects buffering, late play failures cannot replace a new session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const codecs = [];
  const controls = {
    volume: { value: "0.5" },
    sound: {},
    still: {},
    movie: {},
    movieState: {},
    reserve: {},
  };
  let onPart,
    buffered = 0;
  const pending = [];
  const ranges = { length: 1, start: () => 0, end: () => buffered };
  const video = (controls.video = Object.assign(new EventTarget(), {
    currentTime: 0,
    buffered: ranges,
    load() {},
    removeAttribute() {},
    pause() {},
    play() {
      return new Promise((_ok, reject) => pending.push(reject));
    },
  }));
  class Source extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("sourceopen")));
    }
    static isTypeSupported() {
      return true;
    }
    addSourceBuffer(mime) {
      codecs.push(mime);
      return Object.assign(new EventTarget(), {
        buffered: ranges,
        appendBuffer() {
          this.dispatchEvent(new Event("updateend"));
        },
      });
    }
  }
  const api = {
    onPart: (fn) => {
      onPart = fn;
    },
    appended: () => true,
    failVideo: () => assert.fail("unexpected abort"),
  };
  const player = runInNewContext(script("player") + ";createDirectPlayer", {
    performance,
    setTimeout,
    clearTimeout,
    window: new EventTarget(),
    MediaSource: Source,
    Uint8Array,
    AbortController,
    URL: { createObjectURL: () => "blob:fixture", revokeObjectURL() {} },
  })(api, (id) => controls[id]);
  player.authorize("a");
  async function part(seq, seconds) {
    buffered = seconds;
    await onPart("a", seq, Uint8Array.of(1), false);
  }
  controls.volume.value = "0.15";
  controls.volume.oninput();
  controls.sound.onclick();
  await part(0, 0.5);
  assert.equal(codecs.at(-1), 'video/webm; codecs="vp8,opus"');
  assert.equal(video.volume, 0.15);
  assert.equal(video.muted, false);
  assert.equal(pending.length, 0);
  await part(1, 1.9);
  pending.shift()(Error("autoplay"));
  await Promise.resolve();
  assert.equal(controls.sound.textContent, "Запустить со звуком");
  controls.sound.onclick();
  assert.equal(video.muted, false);
  video.currentTime = 1.85;
  video.dispatchEvent(new Event("timeupdate"));
  assert.match(controls.movieState.textContent, /Буферизация/);
  await part(2, 5.5);
  assert.equal(video.playbackRate, 1.04);
  assert.equal(pending.length, 2);
  pending.shift()(Error("old attempt"));
  await Promise.resolve();
  assert.equal(controls.sound.textContent, "Выключить звук");
  player.authorize("b");
  pending.shift()(Error("old session"));
  await Promise.resolve();
  assert.equal(controls.movieState.textContent, "Ждём запуска видео у хоста");
  assert.equal(controls.reserve.textContent, "");
  assert.equal(video.playbackRate, 1);
  assert.equal(video.muted, true);

  api.waitForEnd = true;
  video.currentTime = 0;
  buffered = 7.5;
  await onPart("b", 0, Uint8Array.of(1), false);
  assert.equal(codecs.at(-1), 'video/webm; codecs="vp9,opus"');
  t.mock.timers.tick(100);
  player.authorize("c");
  await onPart("c", 0, Uint8Array.of(1), false);
  video.dispatchEvent(new Event("resize"));
  t.mock.timers.tick(349);
  assert.equal(pending.length, 0);
  t.mock.timers.tick(1);
  assert.equal(pending.length, 1);
  assert.equal(video.currentTime, 0);
  player.authorize(undefined, true);
  player.authorize(undefined, true);
  player.authorize("rejoined");
  buffered = 2.6;
  await onPart("rejoined", 0, Uint8Array.of(1), false);
  assert.equal(codecs.at(-1), 'video/webm; codecs="vp9,opus"');
  t.mock.timers.tick(200);
  assert.equal(pending.length, 1);
  buffered = 3.5;
  video.dispatchEvent(new Event("resize"));
  t.mock.timers.tick(200);
  assert.equal(pending.length, 1);
  buffered = 5.4;
  video.dispatchEvent(new Event("resize"));
  t.mock.timers.tick(200);
  assert.equal(pending.length, 2);
  assert.equal(video.playbackRate, 0.98);
  player.authorize("next");
  await onPart("next", 0, Uint8Array.of(1), false);
  t.mock.timers.tick(350);
  assert.equal(pending.length, 2);
  assert.match(controls.movieState.textContent, /7\.4/);
  player.authorize("demo");
  await onPart("demo", 0, Uint8Array.of(1), true);
  assert.equal(codecs.at(-1), 'video/webm; codecs="vp8,opus"');
  assert.equal(video.muted, true);
});
