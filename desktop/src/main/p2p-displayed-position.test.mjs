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
  assert.equal(player.appended(0, { length: 0 }), 0);
  assert.equal(player.appended(1, ranges(0.5)), 0);
  assert.equal(player.appended(2, ranges(0.5)), 0);
  assert.equal(player.appended(3, ranges(1)), 0);
  player.frame(Infinity);
  player.frame(0.499);
  assert.equal(player.appended(4, ranges(1.5)), 0);
  player.frame(0.5);
  assert.equal(player.appended(5, ranges(2)), 2);
  player.frame(1.75);
  player.frame(NaN);
  player.frame(0.2);
  assert.equal(player.appended(6, ranges(2.5)), 5);
  assert.equal(player.appended(7, ranges(3)), 5);
  assert.equal(watch().appended(0, ranges(1)), 0);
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
