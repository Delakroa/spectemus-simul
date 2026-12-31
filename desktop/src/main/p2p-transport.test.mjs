import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as tick } from "node:timers/promises";
import { createProbeAccess } from "./p2p-access.mjs";
import { decodeProbe, selectedPath } from "./p2p-channel.mjs";
import { startProbe } from "./p2p-transport.mjs";
import { STUN, SIGNAL } from "./p2p-network.mjs";

const route = {
  verified: true,
  signature: "same",
  vpn: true,
  addresses: ["192.0.2.1"],
};
const allowed = (overrides = {}) =>
  createProbeAccess({
    env: { SPECTEMUS_P2P_PROBE: "1" },
    consent: true,
    expiresAt: Date.now() + 15000,
    observeRoute: () => route,
    ...overrides,
  });
function stats() {
  return new Map([
    ["transport", { type: "transport", selectedCandidatePairId: "chosen" }],
    [
      "chosen",
      {
        type: "candidate-pair",
        state: "succeeded",
        localCandidateId: "a",
        remoteCandidateId: "b",
      },
    ],
    [
      "a",
      {
        type: "local-candidate",
        candidateType: "host",
        address: "192.0.2.1",
        protocol: "udp",
      },
    ],
    [
      "b",
      { type: "remote-candidate", candidateType: "srflx", protocol: "udp" },
    ],
  ]);
}
test("consent, flag and unexpired permission are required before loading discovery", async () => {
  for (const overrides of [
    { env: {} },
    { env: { SPECTEMUS_P2P_PROBE: "true" } },
    { consent: false },
    { expiresAt: 1 },
  ]) {
    const access = allowed(overrides);
    assert.equal(access, null);
    const calls = [];
    startProbe({
      access,
      onState: (s) => calls.push(s.code),
      loadRoom: () => calls.push("load"),
    });
    await tick();
    assert.deepEqual(calls, ["DISABLED"]);
  }
});
test("revoked and expired permissions cannot be revived by delayed observation", async () => {
  let t = 200,
    resolve;
  const lease = allowed({
    now: () => t,
    expiresAt: 500,
    observeRoute: () => new Promise((r) => (resolve = r)),
  });
  const pending = lease.check();
  lease.close();
  resolve(route);
  assert.equal(await pending, null);
  const expiring = allowed({ now: () => t, expiresAt: 500 });
  assert.equal((await expiring.check()).deadline, 500);
  t = 500;
  assert.equal(await expiring.check(), null);
  t = 400;
  assert.equal(await expiring.check(), null);
});
test("probe fixture: known version only, no binary or ambiguous fields", async () => {
  const data = JSON.parse(
    await readFile(
      new URL(
        "../../../contracts/examples/direct/p2p-probe.json",
        import.meta.url,
      ),
    ),
  );
  assert.deepEqual(decodeProbe(JSON.stringify(data)), data);
  for (const bad of [
    null,
    new Uint8Array(100),
    "{",
    " ".repeat(512),
    '{"type":"ack",' + JSON.stringify(data).slice(1),
    ...[
      { schemaVersion: 2 },
      { type: "play" },
      { nonce: "a".repeat(33) },
      { url: "turn:invalid" },
    ].map((extra) => JSON.stringify({ ...data, ...extra })),
  ])
    assert.equal(decodeProbe(bad), null);
});

test("only one selected, successful UDP pair with a checked local interface", () => {
  assert.equal(selectedPath(stats(), route.addresses).id, "chosen");
  for (const [id, delta] of [
    ["transport", { selectedCandidatePairId: null }],
    ["transport", { selectedCandidatePairId: "absent" }],
    ["chosen", { state: "in-progress", nominated: true }],
    ["a", { address: "host.local" }],
    ["a", { address: "192.0.2.7" }],
    ["a", { candidateType: "relay" }],
    ["b", { candidateType: "relay" }],
    ["b", { protocol: "tcp" }],
    ["b", { candidateType: "other" }],
    ["b", { relayProtocol: "udp" }],
    ["other", { type: "transport" }],
  ]) {
    const report = stats();
    report.set(id, { ...report.get(id), ...delta });
    assert.equal(selectedPath(report, route.addresses), null);
  }
});
function setup(
  t,
  {
    role = "host",
    access = allowed(),
    report = stats,
    early,
    direct = true,
    waitForInvite = false,
    firstContactRetry = false,
    resuming = false,
    admission,
    onNetwork,
  } = {},
) {
  const calls = [],
    sent = [],
    modes = [];
  let options,
    pc,
    joined,
    cleanup = 0;
  const dc = {
    readyState: "open",
    bufferedAmount: 0,
    send: (raw) => sent.push(JSON.parse(raw)),
    close() {
      this.readyState = "closed";
    },
  };
  const ice = new EventTarget();
  class Peer extends EventTarget {
    sctp = { transport: { iceTransport: ice } };
    connectionState = "connected";
    createDataChannel(name, config) {
      if (admission && config.id !== 42) return {};
      assert.equal(name, "spectemus-probe-v1");
      assert.deepEqual(config, { negotiated: true, ordered: true, id: 42 });
      return dc;
    }
    getStats() {
      return report();
    }
    close() {
      this.connectionState = "closed";
    }
  }
  const room = {
    onPeerJoin: (cb) => (joined = cb),
    onPeerLeave: () => {},
    getPeers: () => ({ peer: { connection: pc, direct } }),
    leave: () => {
      cleanup++;
    },
  };
  const entry = startProbe({
    role,
    waitForInvite,
    firstContactRetry,
    resuming,
    continuous: firstContactRetry || resuming,
    admission,
    onNetwork,
    access,
    roomId: "a".repeat(32),
    password: "b".repeat(64),
    PeerConnection: Peer,
    onState: (s) => calls.push(s.code),
    loadRoom: () => ({
      setRelayConnectivity: (mode) => modes.push(mode),
      joinRoom: (config) => {
        options = config;
        pc = new config.rtcPolyfill(config.rtcConfig);
        if (early) dc.onmessage({ data: early });
        return room;
      },
    }),
  });
  t.after(() => entry.close());
  return {
    calls,
    sent,
    dc,
    ice,
    modes,
    entry,
    get pc() {
      return pc;
    },
    get options() {
      return options;
    },
    get cleanup() {
      return cleanup;
    },
    join: async (id = "peer") => {
      await tick();
      await joined({ peerId: id });
      await tick();
    },
  };
}

const probe = JSON.stringify({
  schemaVersion: 1,
  type: "probe",
  nonce: "d".repeat(32),
});
function continuousRoom(t, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const report = stats();
  Object.assign(report.get("transport"), {
    dtlsState: "connected",
    localCertificateId: "local",
    remoteCertificateId: "remote",
  });
  for (const [id, byte] of [
    ["local", "01"],
    ["remote", "02"],
  ])
    report.set(id, {
      type: "certificate",
      fingerprintAlgorithm: "sha-256",
      fingerprint: Array(32).fill(byte).join(":"),
    });
  report.get("b").address = "192.0.2.2";
  const checked = [],
    stages = [];
  const x = setup(t, {
    firstContactRetry: true,
    admission: {},
    onNetwork: (stage) => stages.push(stage),
    report: () => report,
    access: {
      check(address) {
        if (address) checked.push(address);
        return {
          addresses: route.addresses,
          signals: SIGNAL,
          deadline: Number.MAX_SAFE_INTEGER,
        };
      },
    },
    ...options,
  });
  const change = () =>
    x.ice.dispatchEvent(new Event("selectedcandidatepairchange"));
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await tick();
  };
  return { x, report, change, advance, checked, stages };
}
test("RC4 first probe waits for the exact pending pair, including across a monitor tick", async (t) => {
  const { x, report, advance, stages } = continuousRoom(t);
  report.get("chosen").state = "in-progress";
  const joining = x.join();
  await tick();
  await advance(600);
  for (let i = 0; i < 3; i++) await advance(150);
  assert.deepEqual(x.sent, []);
  assert.deepEqual(stages, []);
  report.get("chosen").state = "succeeded";
  await advance(150);
  await joining;
  assert.equal(x.sent.length, 1);
});
for (const condition of ["changed", "relay", "timeout"]) {
  test("RC4 first pending pair does not admit on " + condition, async (t) => {
    const { x, report, advance, stages } = continuousRoom(t);
    report.get("chosen").state = "in-progress";
    const joining = x.join();
    await tick();
    await advance(600);
    if (condition === "changed") {
      report.set("other", { ...report.get("chosen"), state: "succeeded" });
      report.get("transport").selectedCandidatePairId = "other";
    }
    if (condition === "relay") report.get("b").candidateType = "relay";
    for (let i = 0; i < 4; i++) await advance(150);
    await joining;
    assert.deepEqual(x.sent, []);
    assert.equal(x.calls.at(-1), "NOT_DIRECT");
    const reasons = {
      changed: "PAIR_CHANGED",
      relay: "PAIR_UNVERIFIED",
      timeout: "RECHECK_TIMEOUT",
    };
    assert.deepEqual(stages, [reasons[condition]]);
  });
}
test("RC4: a long invitation wait cannot spend the initial ICE guard", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { x, advance, change, checked, stages } = continuousRoom(t, {
    waitForInvite: true,
  });
  await tick();
  now = 60000;
  x.pc.iceConnectionState = "checking";
  x.pc.dispatchEvent(new Event("iceconnectionstatechange"));
  const joining = x.join();
  await tick();
  await advance(1200);
  assert.deepEqual(x.sent, []);
  change();
  await advance(200);
  assert.deepEqual(checked, []);
  await advance(600);
  await joining;
  assert.equal(x.sent.length, 1);
  change();
  assert.deepEqual(stages, ["ICE_CHECKING", "PAIR_CHANGED"]);
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
});
test("RC4: a late nomination on a fast reconnect precedes the pin, never follows it", async (t) => {
  t.mock.method(performance, "now", () => 0);
  const { x, advance, change, checked, stages } = continuousRoom(t, {
    firstContactRetry: false,
    resuming: true,
  });
  const joining = x.join();
  await tick();
  await advance(1224);
  change();
  await advance(176);
  assert.deepEqual(checked, []);
  assert.deepEqual(x.sent, []);
  assert.deepEqual(stages, []);
  await advance(600);
  await joining;
  assert.equal(x.sent.length, 1);
  change();
  assert.deepEqual(stages, ["PAIR_CHANGED"]);
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
});
test("RC4: slow discovery absorbs the extra reconnect guard", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { x, advance } = continuousRoom(t, {
    firstContactRetry: false,
    resuming: true,
  });
  await tick();
  now = 2400;
  const joining = x.join();
  await tick();
  await advance(599);
  assert.equal(x.sent.length, 0);
  await advance(1);
  await joining;
  assert.equal(x.sent.length, 1);
});
test("RC4 waits for stable ICE before binding; a later switch revokes immediately", async (t) => {
  const { x, report, advance, checked, change, stages } = continuousRoom(t);
  const joining = x.join();
  await tick();
  await advance(172);
  report.set("final", {
    ...report.get("b"),
    address: "192.0.2.3",
    candidateType: "host",
  });
  report.get("chosen").remoteCandidateId = "final";
  change();
  await advance(428);
  await advance(599); // includes the main route monitor tick
  assert.deepEqual(checked, []);
  assert.deepEqual(x.sent, []);
  await advance(1);
  await joining;
  assert.equal(x.sent.length, 1);
  assert.deepEqual(checked, ["192.0.2.3", "192.0.2.3"]);
  change();
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
  assert.deepEqual(stages, ["PAIR_CHANGED"]);
});
test("RC4 revokes a switch during the first stats read, even before the probe", async (t) => {
  const pending = Promise.withResolvers();
  const { x, report, advance, change, stages } = continuousRoom(t, {
    report: () => pending.promise,
  });
  const joining = x.join();
  await tick();
  await advance(600);
  change();
  pending.resolve(report);
  await joining;
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
  assert.deepEqual(stages, ["PAIR_CHANGED"]);
  assert.deepEqual(x.sent, []);
});
test("RC4 early probes cannot bypass settling, revocation or relay checks", async (t) => {
  const { x, report, advance, change } = continuousRoom(t, {
    role: "guest",
    early: probe,
  });
  const joining = x.join();
  await tick();
  change();
  report.get("b").candidateType = "relay";
  await advance(600);
  await advance(600);
  await joining;
  assert.equal(x.calls.at(-1), "NOT_DIRECT");
  assert.deepEqual(x.sent, []);
});
test("RC4 rechecks OS permission even while ICE is switching pairs", async (t) => {
  let allowed = true;
  const { x, advance, change, stages } = continuousRoom(t, {
    access: {
      check: () =>
        allowed
          ? {
              addresses: route.addresses,
              signals: SIGNAL,
              deadline: Number.MAX_SAFE_INTEGER,
            }
          : null,
    },
  });
  const joining = x.join();
  await tick();
  change();
  await advance(600);
  allowed = false;
  await advance(400);
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
  await advance(200);
  await joining;
  assert.deepEqual(stages, ["LEASE_CHANGED"]);
  assert.deepEqual(x.sent, []);
});
test("RC4 must revoke even when route diagnostics cannot be delivered", async (t) => {
  const { x, advance, change } = continuousRoom(t, {
    onNetwork() {
      throw Error("diagnostic channel unavailable");
    },
  });
  const joining = x.join();
  await tick();
  for (let i = 0; i < 5; i++) {
    change();
    await advance(600);
  }
  await joining;
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
  assert.equal(x.cleanup, 1);
  assert.deepEqual(x.sent, []);
});
test("RC4 repeated ICE switches cannot postpone admission indefinitely", async (t) => {
  const { x, advance, checked, change, stages } = continuousRoom(t);
  const joining = x.join();
  await tick();
  for (let i = 0; i < 5; i++) {
    change();
    await advance(600);
  }
  await joining;
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
  assert.deepEqual(stages, ["PAIR_UNSTABLE"]);
  assert.deepEqual(checked, []);
  assert.deepEqual(x.sent, []);
});
test("first direct timeout starts at ICE and never treats an unanswered packet as a connection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const stages = [];
  const x = setup(t, {
    firstContactRetry: true,
    waitForInvite: true,
    access: {
      check: async () => ({
        addresses: route.addresses,
        deadline: Number.MAX_SAFE_INTEGER,
      }),
    },
    onNetwork: (stage) => stages.push(stage),
    report: () =>
      new Map([
        [
          "pair",
          { type: "candidate-pair", requestsSent: 7, responsesReceived: 0 },
        ],
      ]),
  });
  await tick();
  t.mock.timers.tick(50000);
  assert.equal(x.calls.at(-1), "SEARCHING");
  x.pc.iceConnectionState = "checking";
  x.pc.dispatchEvent(new Event("iceconnectionstatechange"));
  t.mock.timers.tick(17999);
  await tick();
  assert.deepEqual(stages, ["ICE_CHECKING", "ICE_UNANSWERED"]);
  assert.equal(x.calls.at(-1), "SEARCHING");
  t.mock.timers.tick(1);
  assert.equal(x.calls.at(-1), "NO_DIRECT_PATH");
  assert.equal(x.sent.length, 0);
});
test("a probe arriving before peer join waits for the selected path", async (t) => {
  const x = setup(t, { role: "guest", early: probe });
  await tick();
  assert.equal(x.sent.length, 0);
  await x.join();
  assert.deepEqual(x.sent, [{ ...JSON.parse(probe), type: "ack" }]);
  assert.equal(x.calls.at(-1), "DIRECT");
  await x.dc.onmessage({ data: probe });
  assert.equal(x.calls.at(-1), "INVALID_RESPONSE");
  assert.equal(x.sent.length, 1);
});
test("rechecking the same selected pair holds a frame until fresh success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const report = stats();
  const x = setup(t, { role: "guest", report: () => report });
  await x.join();
  report.get("chosen").state = "in-progress";
  const request = x.dc.onmessage({ data: probe });
  await tick();
  assert.equal(x.sent.length, 0);
  t.mock.timers.tick(150);
  await tick();
  assert.equal(x.sent.length, 0);
  report.get("chosen").state = "succeeded";
  t.mock.timers.tick(150);
  await request;
  assert.equal(x.sent.length, 1);
  assert.equal(x.calls.at(-1), "DIRECT");
});
test("continuous: survive a one second recheck but never send before success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const report = stats();
  const x = setup(t, {
    role: "guest",
    firstContactRetry: true,
    report: () => report,
  });
  await x.join();
  report.get("chosen").state = "in-progress";
  const request = x.dc.onmessage({ data: probe });
  await tick();
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(150);
    await tick();
    assert.equal(x.sent.length, 0);
  }
  report.get("chosen").state = "succeeded";
  t.mock.timers.tick(150);
  await request;
  assert.equal(x.sent.length, 1);
});
test("persistent ICE recheck, another endpoint or a route change cannot release the held frame", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const reason of ["timeout", "endpoint", "route", "relay"]) {
    const report = stats();
    const x = setup(t, { role: "guest", report: () => report });
    await x.join();
    report.get("chosen").state = "in-progress";
    const request = x.dc.onmessage({ data: probe });
    await tick();
    if (reason === "route")
      x.ice.dispatchEvent(new Event("selectedcandidatepairchange"));
    if (reason === "endpoint") {
      report.set("other", { ...report.get("b") });
      report.get("chosen").remoteCandidateId = "other";
      report.get("chosen").state = "succeeded";
    }
    if (reason === "relay") {
      report.get("b").candidateType = "relay";
      report.get("chosen").state = "succeeded";
    }
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(150);
      await tick();
    }
    await request;
    assert.equal(
      x.calls.at(-1),
      reason === "route" ? "ROUTE_CHANGED" : "NOT_DIRECT",
    );
    assert.equal(x.sent.length, 0);
  }
});

test("no application messages on a relayed or unknown route", async (t) => {
  for (const options of [
    { direct: false },
    { report: () => new Map() },
    {
      report: () => {
        const result = stats();
        result.get("b").candidateType = "relay";
        return result;
      },
    },
  ]) {
    const x = setup(t, { role: "guest", early: probe, ...options });
    await x.join();
    assert.deepEqual(x.sent, []);
    assert.equal(x.calls.at(-1), "NOT_DIRECT");
    assert.equal(x.cleanup, 1);
  }
});

test("host requires the matching nonce, refuses a second peer and closes once", async (t) => {
  const x = setup(t);
  await x.join();
  assert.deepEqual(x.options.relayConfig.urls, [...SIGNAL]);
  assert.deepEqual(x.options.rtcConfig.iceServers, [{ urls: STUN }]);
  assert.deepEqual(x.options.turnConfig, []);
  assert.equal(x.sent.length, 1);
  assert.equal(x.sent[0].type, "probe");
  const ack = JSON.stringify({ ...x.sent[0], type: "ack" });
  await x.dc.onmessage({ data: ack });
  assert.equal(x.calls.at(-1), "DIRECT");
  assert.deepEqual(x.modes, ["auto", "offline"]);
  await x.join("unexpected");
  x.entry.close();
  assert.equal(x.calls.at(-1), "NOT_DIRECT");
  assert.equal(x.cleanup, 1);
  assert.equal(x.pc.connectionState, "closed");
  assert.equal(x.dc.readyState, "closed");
});
test("a reply to another challenge never establishes a connection", async (t) => {
  const x = setup(t);
  await x.join();
  await x.dc.onmessage({
    data: JSON.stringify({ ...JSON.parse(probe), type: "ack" }),
  });
  assert.equal(x.calls.at(-1), "INVALID_RESPONSE");
  assert(!x.calls.includes("DIRECT"));
});
test("route loss during guest acknowledgement cancels transmission", async (t) => {
  let active = route;
  const x = setup(t, {
    role: "guest",
    access: allowed({ observeRoute: () => active }),
  });
  await x.join();
  active = { ...route, vpn: false };
  await x.dc.onmessage({ data: probe });
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
  assert.deepEqual(x.sent, []);
});
test("a route switch during stats or close during discovery cannot resurrect the channel", async (t) => {
  let resolve;
  const pending = new Promise((r) => (resolve = r));
  const x = setup(t, { role: "guest", early: probe, report: () => pending });
  const joining = x.join();
  await tick();
  x.ice.dispatchEvent(new Event("selectedcandidatepairchange"));
  resolve(stats());
  await joining;
  assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
  assert.equal(x.cleanup, 1);
  assert.deepEqual(x.sent, []);
  const y = setup(t);
  y.entry.close();
  await tick();
  assert.equal(y.options, undefined);
  assert.deepEqual(y.calls, ["CLOSED"]);
});
test("unapproved ICE server or a new candidate on another interface fails closed", async (t) => {
  const x = setup(t);
  await tick();
  assert.throws(
    () => new x.options.rtcPolyfill({ iceServers: [{ urls: "turn:invalid" }] }),
    /ICE_POLICY/,
  );
  assert.equal(x.calls.at(-1), "NOT_DIRECT");
  const y = setup(t);
  await tick();
  y.pc.dispatchEvent(
    Object.assign(new Event("icecandidate"), {
      candidate: { type: "host", address: "192.0.2.2" },
    }),
  );
  assert.equal(y.calls.at(-1), "NOT_DIRECT");
  assert.deepEqual(y.sent, []);
});
test("no path times out once; retry starts an independent probe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const first = setup(t, {
    access: allowed({ expiresAt: Date.now() + 60000 }),
  });
  await tick();
  t.mock.timers.tick(45000);
  assert.equal(first.calls.at(-1), "NO_PATH");
  assert.equal(first.cleanup, 1);
  const second = setup(t);
  await second.join();
  assert.equal(second.sent.length, 1);
  assert.equal(first.sent.length, 0);
});

test("discovery is constrained to the preflight subset, without any implicit fallback", async (t) => {
  for (const signals of [
    [SIGNAL[1]],
    [],
    ["wss://unlisted.invalid"],
    [SIGNAL[1], "wss://other.invalid"],
  ]) {
    const access = {
      check: async () => ({
        addresses: route.addresses,
        deadline: Number.MAX_SAFE_INTEGER,
        signals,
      }),
    };
    const x = setup(t, { access });
    await tick();
    if (signals.length === 1 && signals[0] === SIGNAL[1]) {
      assert.deepEqual(x.options.relayConfig.urls, [SIGNAL[1]]);
      assert.deepEqual(x.options.rtcConfig.iceServers, [{ urls: STUN }]);
      assert.deepEqual(x.options.turnConfig, []);
    } else {
      assert.equal(x.options, undefined);
      assert(x.calls.includes("DENIED"));
    }
  }
});

test("WebRTC uses the preflight STUN address and refuses a changed or non-STUN profile", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  for (const stun of [
    "stun:1.0.0.1:3478",
    "turn:1.0.0.1:3478",
    "stun:other.invalid:3478",
    "stun:1.0.0.1:5000",
  ]) {
    let value = stun;
    const access = {
      check: async () => ({
        addresses: route.addresses,
        deadline: Number.MAX_SAFE_INTEGER,
        signals: [SIGNAL[0]],
        stun: value,
      }),
    };
    const x = setup(t, { access });
    await tick();
    if (stun === "stun:1.0.0.1:3478") {
      assert.deepEqual(x.options.rtcConfig.iceServers, [{ urls: stun }]);
      assert.deepEqual(x.options.turnConfig, []);
      value = "stun:1.1.1.1:3478";
      t.mock.timers.tick(1000);
      await tick();
      assert.equal(x.calls.at(-1), "ROUTE_CHANGED");
    } else {
      assert.equal(x.options, undefined);
      assert(x.calls.includes("DENIED"));
    }
  }
});

test("an ICE check without a working channel is distinct from an absent invitee", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const access = {
    check: async () => ({
      addresses: route.addresses,
      deadline: Number.MAX_SAFE_INTEGER,
      signals: [SIGNAL[0]],
    }),
  };
  const idle = setup(t, { waitForInvite: true, access });
  const host = setup(t, { waitForInvite: true, access });
  const guest = setup(t, { role: "guest", access });
  await tick();
  for (const x of [host, guest]) {
    x.pc.iceConnectionState = "checking";
    x.pc.dispatchEvent(new Event("iceconnectionstatechange"));
  }
  t.mock.timers.tick(45001);
  await tick();
  assert.equal(idle.calls.at(-1), "SEARCHING");
  for (const x of [host, guest]) {
    assert.equal(x.calls.at(-1), "NO_DIRECT_PATH");
    assert.equal(x.sent.length, 0);
  }
});
