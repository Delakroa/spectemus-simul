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
  assert.equal(next(0.1).target, 2);
  assert.equal(next(0.1, true).target, 0);
  assert.equal(createDirectBuffer()(0.5, true).target, 0);
});
test("never count a future range across a gap as playable reserve", () => {
  const ranges = { length: 2, start: (i) => [0, 8][i], end: (i) => [4, 12][i] };
  assert.equal(directReserve(ranges, 3), 1);
  assert.equal(directReserve(ranges, 6), 0);
  assert.equal(directReserve(ranges, 9), 3);
  assert.equal(directReserve({ length: 0 }, 0), 0);
});

test("early unmute respects buffering, late play failures cannot replace a new session", async () => {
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
    addSourceBuffer() {
      return Object.assign(new EventTarget(), {
        buffered: ranges,
        appendBuffer() {
          this.dispatchEvent(new Event("updateend"));
        },
      });
    }
  }
  const player = runInNewContext(script("player") + ";createDirectPlayer", {
    window: new EventTarget(),
    MediaSource: Source,
    Uint8Array,
    AbortController,
    URL: { createObjectURL: () => "blob:fixture", revokeObjectURL() {} },
  })(
    {
      onPart: (fn) => {
        onPart = fn;
      },
      appended: () => true,
      failVideo: () => assert.fail("unexpected abort"),
    },
    (id) => controls[id],
  );
  player.authorize("a");
  async function part(seq, seconds) {
    buffered = seconds;
    await onPart("a", seq, Uint8Array.of(1), false);
  }
  controls.volume.value = "0.15";
  controls.volume.oninput();
  controls.sound.onclick();
  await part(0, 0.5);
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
});
