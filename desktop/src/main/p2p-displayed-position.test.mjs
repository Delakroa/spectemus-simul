import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function renderer(name, fn) {
  const script = readFileSync(
    new URL("./direct-p2p-" + name + ".js", import.meta.url),
    "utf8",
  );
  return runInNewContext(script + ";" + fn);
}
const watch = renderer("player", "createDisplayedParts");
const checkpoints = renderer("broadcast", "createDirectCheckpoints");
const ranges = (end) => ({ length: 1, end: () => end });

test("buffering, gaps in frame feedback and partial appends cannot imply viewing", () => {
  const player = watch();
  assert.equal(player.lastFrameTime, -1);
  assert.equal(player.appended(0, { length: 0 }), 0);
  assert.equal(player.appended(1, ranges(0.5)), 0);
  assert.equal(player.appended(2, ranges(0.5)), 0);
  assert.equal(player.appended(3, ranges(1)), 0);
  player.frame(Infinity);
  player.frame(0.499);
  assert.equal(player.lastFrameTime, 0.499);
  assert.equal(player.appended(4, ranges(1.5)), 0);
  player.frame(0.5);
  assert.equal(player.appended(5, ranges(2)), 2);
  player.frame(1.75);
  player.frame(NaN);
  player.frame(0.2);
  assert.equal(player.lastFrameTime, 1.75);
  assert.equal(player.appended(6, ranges(2.5)), 5);
  assert.equal(player.appended(7, ranges(3)), 5);
  assert.equal(watch().appended(0, ranges(1)), 0);
  assert.equal(watch().lastFrameTime, -1);
});

test("the first presented frame permits gap recovery, not a whole-part receipt", () => {
  const player = watch();
  const gap = renderer("player", "directGap");
  const remaining = { ...ranges(7.75), start: () => 1 };
  assert.equal(player.appended(0, ranges(0.45)), 0);
  assert.equal(gap(remaining, 0.45, false, true, player.hasFrame), undefined);
  player.frame(0.375);
  assert.equal(player.appended(1, remaining), 0);
  assert.equal(gap(remaining, 0.45, false, true, player.hasFrame), 1);
  assert.equal(watch().hasFrame, false);
});

test("checkpoint trails presented frames, never the end of the delivery queue", () => {
  const host = checkpoints(15);
  for (let i = 1; i <= 12; i++)
    host.acknowledge(0, i, host.capture(15 + i / 2));
  assert.equal(host.position, 15);
  // Only prefix 6 has been presented. The latest slice spans packets 13 and 14.
  const mark = host.capture(21.5);
  host.acknowledge(6, 13, false);
  assert.equal(host.position, 17.5);
  host.acknowledge(13, 14, mark);
  assert.equal(host.position, 20.5);
  host.acknowledge(14, 15, host.capture(22));
  assert.equal(host.position, 21);
});

test("a forward or backward seek supersedes buffered and in-flight frames", () => {
  const host = checkpoints(8);
  for (const target of [40, 2]) {
    host.acknowledge(0, 1, host.capture(9));
    const old = host.capture(10);
    host.seek(target);
    host.acknowledge(2, 2, old);
    assert.equal(host.position, target);
    host.acknowledge(3, 3, host.capture(target + 0.5));
    assert.equal(host.position, target);
    host.acknowledge(4, 4, host.capture(target + 1));
    assert.equal(host.position, target + 0.5);
  }
});

test("display history remains usable across many rolling windows", () => {
  const host = checkpoints(25),
    player = watch();
  for (let i = 0; i < 5000; i++) {
    player.frame((i - 6) * 0.5);
    const count = player.appended(i, ranges((i + 1) * 0.5));
    host.acknowledge(count, i + 1, host.capture(25 + (i + 1) * 0.5));
    assert.equal(host.position, 25 + Math.max(i - 7, 0) * 0.5);
  }
});

const align = renderer("player", "createMonitorAlignment");

test("small receipt jitter does not retune the monitor on every packet", () => {
  const update = align();
  const rates = new Set();
  const latency = [183, 223, 174, 257, 194, 228];
  for (let i = 0; i < 200; i++) {
    const end = 0.45 * (1 + Math.floor(i / 3));
    rates.add(
      update(i, ranges(end), i + 1, i + 1, latency[i % latency.length]),
    );
  }
  assert.deepEqual([...rates], [1.01]);
  // When the clocks agree, release the correction instead of pinning 1.01x.
  let rate;
  for (let i = 200; i < 230; i++)
    rate = update(i, ranges(i * 0.45), i + 1, i + 1, 0);
  assert.equal(rate, undefined);
});

test("monitor does not alternate between adjacent correction steps near a boundary", () => {
  for (const midpoint of [150, 250, 350, 450]) {
    const update = align();
    const rates = new Set();
    for (let i = 0; i < 200; i++) {
      const end = 0.45 * (1 + Math.floor(i / 3));
      const rate = update(
        i,
        ranges(end),
        i + 1,
        i + 1,
        midpoint + (i % 2 ? 4 : -4),
      );
      if (i >= 50) rates.add(rate);
    }
    assert.equal(rates.size, 1, "oscillation at " + midpoint + " ms");
  }
});

test("isolated large gaps across many healthy receipts are not a trend", () => {
  const update = align();
  for (let i = 0; i <= 202; i++) {
    const guest = Math.max(0, i - 12);
    const behind = i === 31 || i >= 201 ? 2 : 0;
    const rate = update(i, ranges((i + 1) * 0.45), guest, guest - behind, 40);
    if (i === 31 || i === 201) assert.equal(rate, undefined);
    if (i === 202) assert(rate > 1);
  }
});

test("monitor follows persistent frame drift, not receipt time or individual delayed frames", () => {
  const update = align();
  for (let n = 0; n < 6; n++)
    assert.equal(update(n, ranges((n + 1) * 0.5), 0, 0), undefined);
  assert.equal(update(6, ranges(3.5), 5, 3), undefined);
  assert.equal(update(7, ranges(4), 6, 4), 1.08);
  assert.equal(update(8, ranges(4.5), 4, 7), undefined);
  assert.equal(update(9, ranges(5), 5, 8), 0.92);
  assert.equal(update(10, ranges(5.1), 11, 10), undefined);
  assert.equal(update(11, ranges(5.1), 11, 12), undefined);
  assert.equal(update(12, ranges(5.5), 0, 9), undefined);
});

test("monitor discards old prefixes and converges after either decoder stalls", () => {
  for (const sign of [-1, 1]) {
    const update = align();
    let local = -2 + sign * 1.25;
    for (let n = 0; n < 260; n++) {
      const guest = n * 0.45 - 2;
      const rate =
        update(
          n,
          ranges((n + 1) * 0.45),
          Math.floor(guest / 0.45),
          Math.floor(local / 0.45),
        ) ?? 1;
      local += 0.45 * rate;
    }
    assert(Math.abs(local - (260 * 0.45 - 2)) < 0.5);
    assert.equal(update(260, ranges(120), 1, 256), undefined);
    assert.equal(update(261, ranges(121), 2, 257), undefined);
  }
});
