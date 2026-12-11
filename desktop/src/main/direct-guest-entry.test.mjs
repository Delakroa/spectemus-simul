import assert from "node:assert/strict";
import test from "node:test";
import { createDirectGuestEntry } from "./direct-guest-entry.mjs";

const summary = Object.freeze({
  roomId: "test-room",
  hostFingerprint: "fingerprint",
  expiresAt: 123,
});
const problem = (code) =>
  Object.assign(new Error("raw private detail"), { code });

function fixture() {
  const states = [],
    tasks = new Map(),
    calls = [];
  let count = 0,
    watcher,
    currentSignal,
    joinResult,
    restoreError,
    checkError;
  const session = {
    summary: () => summary,
    close: () => calls.push("close"),
    watchDisconnect: (listener) => {
      watcher = listener;
      return () => {
        watcher = undefined;
      };
    },
    checkAccess: async () => {
      calls.push("check");
      if (checkError) throw checkError;
    },
    restoreAccess: async () => {
      calls.push("restore");
      if (restoreError) throw restoreError;
    },
  };
  const entry = createDirectGuestEntry({
    publish: (state) => states.push(state),
    parse: (link) => {
      if (link !== "fixture") throw problem("DIRECT_INVITE_INVALID");
      return { summary: () => summary };
    },
    connect: async (_verified, { signal }) => {
      currentSignal = signal;
      calls.push("join");
      return joinResult ? await joinResult : session;
    },
    schedule: (callback, delay) => {
      tasks.set(++count, { callback, delay });
      return count;
    },
    cancelTimer: (id) => tasks.delete(id),
  });
  return {
    entry,
    states,
    tasks,
    calls,
    session,
    signal: () => currentSignal,
    disconnect: () => watcher(),
    setJoin: (value) => {
      joinResult = value;
    },
    setRestoreError: (value) => {
      restoreError = value;
    },
    setCheckError: (value) => {
      checkError = value;
    },
    join: async () => {
      entry.preview("fixture");
      await entry.join(summary.hostFingerprint);
    },
    tick: async (delay) => {
      assert.equal(tasks.size, 1);
      const [[id, job]] = tasks;
      assert.equal(job.delay, delay);
      tasks.delete(id);
      await job.callback();
    },
  };
}

test("preview is offline, requires the confirmed fingerprint, and cannot rejoin twice", async () => {
  const f = fixture();
  f.entry.preview(" fixture ");
  assert.deepEqual(f.entry.snapshot(), {
    phase: "confirm",
    roomId: "test-room",
    hostFingerprint: "fingerprint",
  });
  await f.entry.join("different");
  assert.deepEqual(f.calls, []);
  await Promise.all([f.entry.join("fingerprint"), f.entry.join("fingerprint")]);
  assert.deepEqual(f.calls, ["join"]);
  assert.deepEqual(f.entry.snapshot(), {
    phase: "connected",
    roomId: "test-room",
    expiresAt: 123,
  });
});

test("invalid link clears previous preview without returning raw input or errors", async () => {
  const f = fixture();
  f.entry.preview("fixture");
  f.entry.preview("private link");
  await f.entry.join("fingerprint");
  assert.deepEqual(f.entry.snapshot(), {
    phase: "failed",
    code: "DIRECT_INVITE_INVALID",
  });
  assert.deepEqual(f.calls, []);
  assert.equal(JSON.stringify(f.states).includes("private"), false);
});

test("transient disconnect uses a bounded backoff and manual retry, never redeems again", async () => {
  const f = fixture();
  await f.join();
  f.setRestoreError(problem("DIRECT_CONNECTION_FAILED"));
  f.disconnect();
  for (const delay of [500, 1500, 3500]) await f.tick(delay);
  assert.equal(f.entry.snapshot().phase, "offline");
  assert.equal(f.tasks.size, 0);
  f.setRestoreError(undefined);
  f.entry.retry();
  await f.tick(500);
  assert.equal(f.entry.snapshot().phase, "connected");
  await f.tick(20_000);
  assert.deepEqual(f.calls, [
    "join",
    "restore",
    "restore",
    "restore",
    "restore",
    "check",
  ]);
});

test("revoked and expired sessions stop reconnect/heartbeat and drop the credential", async () => {
  for (const code of [
    "DIRECT_SESSION_UNAVAILABLE",
    "DIRECT_SESSION_EXPIRED",
    "DIRECT_CONNECTION_UNTRUSTED",
  ]) {
    const f = fixture();
    await f.join();
    f.disconnect();
    f.setRestoreError(problem(code));
    await f.tick(500);
    assert.deepEqual(f.entry.snapshot(), { phase: "failed", code });
    f.entry.retry();
    assert.equal(f.tasks.size, 0);
    assert.equal(f.signal().aborted, true);
    assert.deepEqual(f.calls, ["join", "restore", "close"]);
  }
});

test("terminal heartbeat failure and an uncertain initial redeem never retry", async () => {
  const f = fixture();
  await f.join();
  f.setCheckError(problem("DIRECT_ROOM_UNAVAILABLE"));
  await f.tick(20_000);
  assert.equal(f.entry.snapshot().code, "DIRECT_ROOM_UNAVAILABLE");
  assert.equal(f.tasks.size, 0);
  const g = fixture();
  g.setJoin(Promise.reject(problem("DIRECT_TRANSPORT_FAILED")));
  await g.join();
  assert.deepEqual(g.calls, ["join"]);
  assert.equal(g.tasks.size, 0);
});

test("reset or disposal abort pending operations and discard late results", async () => {
  for (const action of ["reset", "dispose"]) {
    const f = fixture();
    let done;
    f.setJoin(
      new Promise((resolve) => {
        done = resolve;
      }),
    );
    const joining = f.join();
    f.entry[action]();
    done(f.session);
    await joining;
    assert.equal(f.signal().aborted, true);
    assert.deepEqual(f.calls, ["join", "close"]);
    assert.equal(f.tasks.size, 0);
    assert.notEqual(f.entry.snapshot().phase, "connected");
  }
});
