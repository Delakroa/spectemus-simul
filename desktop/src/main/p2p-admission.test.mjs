import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { createDirectHostIdentity } from "./direct-invite.mjs";
import { parseP2pInvitation } from "./p2p-invite.mjs";
import { createAdmission } from "./p2p-admission.mjs";
import { createP2pHostRoom } from "./p2p-host-room.mjs";
import { createGuestEntry, createHostEntry } from "./p2p-entry.mjs";
import { liveBinding, prepareAdmission } from "./p2p-binding.mjs";
import { ACK, packet } from "./p2p-video-packet.mjs";
import { setImmediate as tick } from "node:timers/promises";

test("a fast approval during request IPC waits for the next path check", async () => {
  const order = [];
  const channel = {
    readyState: "open",
    bufferedAmount: 0,
    send: () => order.push("sent"),
  };
  let approve;
  const wire = prepareAdmission(
    { createDataChannel: () => channel },
    "host",
    () => order.push("stop"),
  );
  wire.connect(
    {
      onDecision(fn) {
        approve = fn;
      },
      async exchange({ kind }) {
        order.push(kind);
        if (kind === "frame") {
          approve();
          await tick();
        }
        return kind === "decision" ? "result" : null;
      },
    },
    binding(),
    async () => {
      order.push("checked");
      return true;
    },
    () => true,
  );
  await tick();
  channel.onmessage({ data: "request" });
  await tick();
  await tick();
  assert.deepEqual(order, [
    "checked",
    "bind",
    "checked",
    "frame",
    "checked",
    "decision",
    "checked",
    "sent",
  ]);
});

const binding = () => randomBytes(64).toString("hex");
async function setup(t) {
  let link;
  const room = createP2pHostRoom({
    loadIdentity: createDirectHostIdentity,
    writeClipboard: (text) => (link = text),
  });
  t.after(room.dispose);
  await room.start();
  const { inviteId: id, hostFingerprint } = room.snapshot();
  assert(room.copy(id));
  const invite = parseP2pInvitation(link, {
    expectedHostFingerprint: hostFingerprint,
  });
  function pair(b = binding(), other = b) {
    const h = room.bind(id, b);
    const g = createAdmission({ invite, binding: other, name: "Гость 1" });
    return { h, g };
  }
  return { id, room, pair, invite, link };
}
function pending({ h, g }) {
  const request = g.receive(h.hello);
  h.receive(request);
  const { requestId, code } = h.snapshot();
  assert(code && code === g.snapshot().code);
  return { h, g, request, requestId };
}

for (const allow of [true, false]) {
  test("explicit decision and authenticated receipt: " + allow, async (t) => {
    const { room, pair, id } = await setup(t);
    const root = createRequire(
      new URL("../../../package.json", import.meta.url),
    );
    const Ajv = root("ajv/dist/2020.js").default;
    const valid = new Ajv({ strict: true }).compile(
      root("./contracts/schemas/p2p-admission.schema.json"),
    );
    const { h, g, request, requestId } = pending(pair());
    assert.equal(h.snapshot().phase, "PENDING");
    assert.equal(g.snapshot().phase, "WAITING");
    assert(!h.decide("old", true));
    assert(!h.decide(requestId, 1));
    assert(room.copy(id));
    const answer = h.decide(requestId, allow);
    assert.equal(h.snapshot().phase, "RECEIPT");
    assert(!h.decide(requestId, true));
    assert(!room.copy(id));
    const receipt = g.receive(answer);
    for (const frame of [h.hello, request, answer, receipt])
      assert(valid(JSON.parse(frame)));
    h.receive(receipt);
    assert.equal(h.snapshot().phase, allow ? "ADMITTED" : "DECLINED");
    assert.equal(g.snapshot().phase, h.snapshot().phase);
    assert.throws(() => room.bind(id, binding()));
    assert.throws(() => h.receive(receipt), /INVALID_ADMISSION/);
  });
}
test("a signed greeting is useless on another channel or with a different invitation", async (t) => {
  const { pair } = await setup(t);
  const { h, g } = pair(binding(), binding());
  assert.throws(() => g.receive(h.hello), /INVALID_ADMISSION/);
  const other = await setup(t);
  assert.throws(() => other.pair().g.receive(h.hello), /INVALID_ADMISSION/);
});

test("tampering with name, approval or receipt is terminal", async (t) => {
  const { pair } = await setup(t);
  for (const edit of [
    (raw) => raw.replace("Гость 1", "Гость 2"),
    (raw) => raw.replace("Гость 1", "\\n"),
    (raw) => raw + " ",
    (raw) => raw.replace("{", '{"type":"request",'),
    () => null,
    () => "a".repeat(385),
  ]) {
    const { h, g } = pair();
    const request = g.receive(h.hello);
    assert.throws(() => h.receive(edit(request)), /INVALID_ADMISSION/);
    assert.throws(() => h.receive(request), /INVALID_ADMISSION/);
  }
  const { h, g, requestId } = pending(pair());
  const answer = h.decide(requestId, false);
  assert.throws(
    () => g.receive(answer.replace("false", "true")),
    /INVALID_ADMISSION/,
  );
  assert.throws(
    () =>
      h.receive(
        JSON.stringify({
          schemaVersion: 1,
          type: "receipt",
          proof: "A".repeat(43),
        }),
      ),
    /INVALID_ADMISSION/,
  );
});

test("race and replay: at most one connection can use a link", async (t) => {
  const { pair } = await setup(t);
  const a = pending(pair()),
    b = pending(pair());
  const result = a.h.decide(a.requestId, true);
  assert.throws(() => b.h.decide(b.requestId, true), /INVALID_ADMISSION/);
  assert.throws(() => b.g.receive(result), /INVALID_ADMISSION/);
  const copy = await setup(t);
  const channel = binding();
  const first = pending(copy.pair(channel)),
    second = copy.pair(channel);
  assert.throws(() => second.h.receive(first.request), /INVALID_ADMISSION/);
});
test("stale prompts fail after rotation, revocation, closing or timeout", async (t) => {
  for (const change of ["issue", "revoke", "stop", "dispose"]) {
    const { pair, room, id } = await setup(t);
    const a = pending(pair());
    room[change](id);
    assert.throws(() => a.h.decide(a.requestId, true), /INVALID_ADMISSION/);
  }
  let time = Date.now(),
    link;
  const room = createP2pHostRoom({
    wall: () => time,
    loadIdentity: createDirectHostIdentity,
    writeClipboard: (text) => (link = text),
  });
  t.after(room.dispose);
  await room.start();
  const { inviteId, hostFingerprint } = room.snapshot(),
    b = binding();
  room.copy(inviteId);
  const invite = parseP2pInvitation(link, {
    expectedHostFingerprint: hostFingerprint,
  });
  const a = pending({
    h: room.bind(inviteId, b),
    g: createAdmission({ invite, binding: b, name: "Guest" }),
  });
  time += 601000;
  assert.throws(() => a.h.decide(a.requestId, true), /INVALID_ADMISSION/);
});

test("guest preview is offline, rejects a stale confirmation and never publishes the link", async (t) => {
  const { link } = await setup(t);
  let starts = 0,
    old;
  const guest = createGuestEntry({
    publish: (s) => assert(!JSON.stringify(s).includes(link)),
    connect: (opts) => {
      old = opts;
      starts++;
      return { close() {} };
    },
  });
  guest.preview(link, "\u202eGuest");
  assert.equal(guest.snapshot().phase, "badName");
  guest.preview(link, "Guest");
  const id = guest.snapshot().reviewId;
  guest.preview(link + "=", "Guest");
  guest.confirm(id);
  assert.equal(guest.snapshot().phase, "invalid");
  guest.preview(link, "Guest");
  guest.confirm(id);
  assert.equal(starts, 0);
  guest.confirm(guest.snapshot().reviewId);
  assert.equal(starts, 1);
  guest.stop();
  assert.throws(() => old.exchange({ kind: "bind", binding: binding() }));
  old.onClose("LINK_LOST");
  assert.equal(guest.snapshot().phase, "input");
  guest.dispose();
});

test("host revocation wins against a pending transport recheck", async (t) => {
  let link,
    wire,
    asked = 0,
    stopped = 0;
  const host = createHostEntry({
    publish() {},
    loadIdentity: createDirectHostIdentity,
    writeClipboard: (text) => (link = text),
    connect: (options) => {
      wire = options;
      return {
        decide() {
          asked++;
        },
        close() {
          stopped++;
        },
      };
    },
  });
  t.after(host.dispose);
  await host.start();
  const { inviteId, hostFingerprint } = host.snapshot();
  host.copy(inviteId);
  host.wait(inviteId);
  const b = binding();
  const guest = createAdmission({
    invite: parseP2pInvitation(link, {
      expectedHostFingerprint: hostFingerprint,
    }),
    name: "Guest",
    binding: b,
  });
  const hello = wire.exchange({ kind: "bind", binding: b });
  wire.exchange({ kind: "frame", data: guest.receive(hello) });
  const { requestId } = host.snapshot().connection;
  host.decide("stale", true);
  assert.equal(asked, 0);
  host.decide(requestId, true);
  host.decide(requestId, false);
  assert.equal(asked, 1);
  host.revoke(inviteId);
  assert.equal(stopped, 1);
  assert.throws(() => wire.exchange({ kind: "decision" }));
  assert.equal(host.snapshot().phase, "revoked");
});
test("admitted stream survives link expiry; host cancellation beats a late ACK", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let link,
    wire,
    posts = 0;
  const host = createHostEntry({
    publish() {},
    loadIdentity: createDirectHostIdentity,
    writeClipboard: (text) => (link = text),
    connect: (options) => {
      wire = options;
      return {
        decide() {},
        enableMedia() {},
        post() {
          posts++;
        },
        close() {},
      };
    },
  });
  t.after(host.dispose);
  await host.start();
  const { inviteId, hostFingerprint } = host.snapshot();
  host.copy(inviteId);
  host.wait(inviteId);
  const b = binding();
  const guest = createAdmission({
    invite: parseP2pInvitation(link, {
      expectedHostFingerprint: hostFingerprint,
    }),
    binding: b,
    name: "Guest",
  });
  const hello = wire.exchange({ kind: "bind", binding: b });
  wire.exchange({ kind: "frame", data: guest.receive(hello) });
  host.decide(host.snapshot().connection.requestId, true);
  const decision = wire.exchange({ kind: "decision" });
  wire.exchange({ kind: "frame", data: guest.receive(decision) });
  const { mediaId } = host.snapshot().connection;
  const data = new Uint8Array([5]);
  for (let i = 0; i < 22; i++) {
    t.mock.timers.tick(30000);
    const sent = host.sendPart(mediaId, i, data);
    assert(wire.receive(packet(ACK, i)));
    assert(await sent);
  }
  assert.throws(() => parseP2pInvitation(link, { expectedHostFingerprint }));
  const remaining = host.snapshot().roomSecondsLeft;
  assert(remaining >= 2938 && remaining <= 2940);
  assert(wire.permit());
  const pending = host.sendPart(mediaId, 22, data);
  host.cancel();
  assert(!wire.permit());
  assert(!wire.receive(packet(ACK, 22)));
  assert.equal(await pending, false);
  assert.equal(host.sendPart(mediaId, 23, data), false);
  assert.equal(posts, 23);
});

test("channel binding uses the actual selected DTLS certificates and matching ICE ports", () => {
  const stats = new Map([
    [
      "t",
      {
        type: "transport",
        dtlsState: "connected",
        selectedCandidatePairId: "p",
        localCertificateId: "a",
        remoteCertificateId: "b",
      },
    ],
    [
      "a",
      {
        type: "certificate",
        fingerprintAlgorithm: "sha-256",
        fingerprint: "AB:".repeat(31) + "AB",
      },
    ],
    [
      "b",
      {
        type: "certificate",
        fingerprintAlgorithm: "sha-256",
        fingerprint: "CD:".repeat(31) + "CD",
      },
    ],
    ["p", { localCandidateId: "l", remoteCandidateId: "r" }],
    ["l", { port: 3020 }],
    ["r", { candidateType: "host", port: 5000 }],
  ]);
  const pair = {
    local: { port: 3020 },
    remote: {
      protocol: "udp",
      type: "host",
      address: "192.168.0.4",
      port: 5000,
    },
  };
  assert.throws(() => liveBinding(stats, "guest"), /NO_PEER_ROUTE/);
  assert.equal(
    liveBinding(stats, "host", pair).binding,
    "ab".repeat(32) + "cd".repeat(32),
  );
  pair.remote.port = 3030;
  assert.throws(() => liveBinding(stats, "host", pair), /NO_PEER_ROUTE/);
  stats.get("t").dtlsState = "closed";
  assert.throws(() => liveBinding(stats, "host", pair), /NO_DTLS/);
});
