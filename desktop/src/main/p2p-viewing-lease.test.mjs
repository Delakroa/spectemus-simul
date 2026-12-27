import test from "node:test";
import assert from "node:assert/strict";
import { createViewingLease, VIEWING_LIMIT_MS } from "./p2p-viewing-lease.mjs";
import { createProbeAccess } from "./p2p-access.mjs";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function setup(t, waitForInvite = false) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let offset = 0,
    stops = 0;
  const wall = () => Date.now() + offset;
  const lease = createViewingLease(
    () => stops++,
    wall,
    Date.now,
    waitForInvite,
  );
  t.after(lease.close);
  return {
    lease,
    advance: (ms) => t.mock.timers.tick(ms),
    shift: (ms) => (offset += ms),
    stops: () => stops,
    wall,
  };
}

test("room host waits for a valid invitation, admission grants a single bounded picking period", (t) => {
  const { lease, advance, stops } = setup(t, true);
  advance(599999);
  assert(lease.admitted());
  advance(299999);
  assert(lease.admitted());
  advance(1);
  assert.equal(stops(), 1);
  assert(!lease.active());
});
test("shorter admission and media deadlines replace the long host timer", (t) => {
  const { lease, advance, stops } = setup(t, true);
  assert(lease.admitted());
  assert(lease.progress());
  advance(60000);
  assert.equal(stops(), 1);
});
test("initial 60s expire even when route checks continue; late progress cannot reopen", (t) => {
  const { lease, advance, stops } = setup(t);
  advance(59999);
  assert(lease.active());
  advance(1);
  assert.equal(stops(), 1);
  assert(!lease.active());
  assert(!lease.progress());
});
test("progress crosses the invitation lifetime but never the room limit", (t) => {
  const { lease, advance, stops } = setup(t);
  assert.equal(VIEWING_LIMIT_MS, 3600000);
  for (let second = 30; second < 3600; second += 30) {
    advance(30000);
    assert(lease.progress());
  }
  advance(29999);
  assert(lease.active());
  advance(1);
  assert.equal(stops(), 1);
  assert(!lease.progress());
});
test("clock rollback cannot extend the window", (t) => {
  const { lease, advance, shift, stops } = setup(t);
  advance(30000);
  assert(lease.progress());
  shift(-15000);
  advance(59999);
  assert(lease.active());
  advance(1);
  assert(!lease.progress());
  assert.equal(stops(), 1);
});
test("a late route observation cannot renew or resurrect a lease", async (t) => {
  const { lease, shift, wall } = setup(t);
  const route = {
    verified: true,
    signature: "bench",
    vpn: false,
    addresses: ["192.0.2.1"],
  };
  const options = {
    env: { SPECTEMUS_P2P_PROBE: "1" },
    consent: true,
    now: wall,
    expiresAt: lease.hardDeadline,
    observeRoute: () => route,
  };
  assert.equal(
    (await createProbeAccess(options).check()).deadline,
    wall() + 60000,
  );
  let resolve;
  const access = createProbeAccess({
    ...options,
    lease,
    observeRoute: () => new Promise((r) => (resolve = r)),
  });
  const pending = access.check();
  shift(61000);
  resolve(route);
  assert.equal(await pending, null);
  shift(-61000);
  assert(!lease.progress());
  assert.equal(await access.check(), null);
});
test("closing cancels the scheduled expiry and ignores late confirmations", (t) => {
  const { lease, advance, stops } = setup(t);
  lease.close();
  advance(90000);
  assert.equal(stops(), 0);
  assert(!lease.progress());
});

const makeHistory = runInNewContext(
  readFileSync(new URL("./direct-p2p-player.js", import.meta.url), "utf8") +
    ";createPlaybackWindow",
);
const range = (start, end) => ({
  length: 1,
  start: () => start,
  end: () => end,
});
test("keep playback history bounded through an hour of continuous delivery", () => {
  const history = makeHistory();
  let start = 0;
  for (let i = 1; i <= 7200; i++) {
    const position = i / 2;
    history.reserve(40000);
    const cutoff = history.appended(
      40000,
      range(start, position + 1),
      position,
    );
    if (cutoff) start = cutoff;
    history.trimmed(range(start, position + 1), position);
    assert(position - start <= 16);
  }
});
test("stalled playback, unapplied eviction and partial packets stay bounded", () => {
  let h = makeHistory();
  assert.throws(() => h.appended(1, range(0, 12), 1), /BUFFER_AHEAD/);
  assert.throws(() => h.trimmed(range(0, 22), 21), /BUFFER_STALLED/);
  for (let i = 0; i < 64; i++) {
    h.reserve(49152);
    h.appended(49152, { length: 0 }, 0);
  }
  assert.throws(() => h.reserve(1), /BUFFER_LIMIT/);
  h = makeHistory();
  for (let i = 0; i < 192; i++) {
    h.reserve(1);
    h.appended(1, range(0, 1), 0);
  }
  assert.throws(() => h.reserve(1), /BUFFER_LIMIT/);
});
