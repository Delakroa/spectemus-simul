import test from "node:test";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  createDirectHostIdentity,
  restoreDirectHostIdentity,
  parseDirectInvitation,
  DIRECT_INVITE_PREFIX,
} from "./direct-invite.mjs";
import { createP2pHostRoom } from "./p2p-host-room.mjs";
import {
  P2P_INVITE_PREFIX,
  p2pDiscovery,
  parseP2pInvitation,
  signP2pInvitation,
} from "./p2p-invite.mjs";

const issuedAt = 1_800_000_000;
const now = () => issuedAt * 1000;
const options = () => ({
  roomId: randomBytes(16).toString("base64url"),
  issuedAt,
  expiresAt: issuedAt + 600,
});
function payloadOf(url) {
  return JSON.parse(
    Buffer.from(url.slice(P2P_INVITE_PREFIX.length).split(".")[1], "base64url"),
  );
}

test("real signed payload and header conform to the contract after host key restore", () => {
  const root = createRequire(new URL("../../../package.json", import.meta.url));
  const Ajv = root("ajv/dist/2020.js").default;
  const ajv = new Ajv({ strict: true });
  const schema = root("./contracts/schemas/p2p-invite.schema.json");
  const identity = createDirectHostIdentity();
  const restored = restoreDirectHostIdentity(
    identity.exportPrivateKeyForStorage(),
  );
  const url = restored.createP2pInvitation(options());
  const encoded = url.slice(P2P_INVITE_PREFIX.length).split(".")[0];
  assert(ajv.compile(schema)(payloadOf(url)));
  const roomLink = restored.createP2pInvitation({
    ...options(),
    mediaVersion: 4,
  });
  assert(ajv.compile(schema)(payloadOf(roomLink)));
  assert.equal(parseP2pInvitation(roomLink, { now }).mediaVersion, 4);
  assert.throws(
    () => restored.createP2pInvitation({ ...options(), mediaVersion: 3 }),
    /P2P_INVITE_INVALID/,
  );
  assert(
    ajv.compile({ $ref: schema.$id + "#/$defs/protectedHeader" })(
      JSON.parse(Buffer.from(encoded, "base64url")),
    ),
  );
  assert(
    parseP2pInvitation(url, {
      now,
      expectedHostFingerprint: identity.summary().hostFingerprint,
    }),
  );
});

test("P2P v1: only a separately confirmed host yields discovery credentials", () => {
  const identity = createDirectHostIdentity();
  const url = identity.createP2pInvitation(options());
  const preview = parseP2pInvitation(url, { now });
  const expectedHostFingerprint = identity.summary().hostFingerprint;
  assert.equal(preview.hostFingerprint, expectedHostFingerprint);
  assert.throws(() => p2pDiscovery(preview, now), /P2P_INVITE_INVALID/);
  assert.throws(
    () =>
      parseP2pInvitation(url, {
        now,
        expectedHostFingerprint:
          createDirectHostIdentity().summary().hostFingerprint,
      }),
    /P2P_HOST_MISMATCH/,
  );
  const info = parseP2pInvitation(url, { now, expectedHostFingerprint });
  assert(Object.isFrozen(info));
  assert.throws(() => p2pDiscovery({ ...info }, now), /P2P_INVITE_INVALID/);
  const discovery = p2pDiscovery(info, now);
  assert(/^[0-9a-f]{32}$/.test(discovery.roomId));
  assert(/^[0-9a-f]{64}$/.test(discovery.password));
  assert(
    !JSON.stringify([preview, info, discovery]).includes(
      payloadOf(url).guestCapability,
    ),
  );
  assert.deepEqual(Object.keys(payloadOf(url)), [
    "schemaVersion",
    "roomId",
    "inviteId",
    "hostPublicKey",
    "guestCapability",
    "issuedAt",
    "expiresAt",
  ]);
  assert.throws(() => parseDirectInvitation(url, { now }));
  assert.throws(
    () =>
      parseP2pInvitation(url.replace(P2P_INVITE_PREFIX, DIRECT_INVITE_PREFIX), {
        now,
      }),
    /P2P_INVITE_INVALID/,
  );
});

test("reject altered signatures, wrong profile and malformed links, even extra signed fields", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const url = signP2pInvitation(privateKey, options());
  const [header, data, sig] = url.slice(P2P_INVITE_PREFIX.length).split(".");
  const payload = payloadOf(url);
  const encode = (text) => Buffer.from(text).toString("base64url");
  function signed(text, profile = header) {
    const input = profile + "." + encode(text);
    return (
      P2P_INVITE_PREFIX +
      input +
      "." +
      sign(null, Buffer.from(input), privateKey).toString("base64url")
    );
  }
  const raw = JSON.stringify(payload);
  const other = encode(JSON.stringify({ ...payload, expiresAt: issuedAt + 1 }));
  for (const candidate of [
    null,
    {},
    url + "=",
    url + "\n",
    url + ".".repeat(810),
    url + ".ignored",
    P2P_INVITE_PREFIX + header + "." + other + "." + sig,
    P2P_INVITE_PREFIX +
      header +
      "." +
      data +
      "." +
      (sig[0] === "A" ? "B" : "A") +
      sig.slice(1),
    signed(raw, encode(JSON.stringify({ alg: "none" }))),
    signed(raw.replace("{", '{"schemaVersion":1,')),
    signed(raw + " "),
    ...[
      { role: "HOST" },
      { host: "localhost" },
      { schemaVersion: 2 },
      { expiresAt: issuedAt + 601 },
      { expiresAt: issuedAt },
      { roomId: "bad" },
      { guestCapability: payload.guestCapability + "=" },
      { hostPublicKey: randomBytes(44).toString("base64url") },
    ].map((extra) => signed(JSON.stringify({ ...payload, ...extra }))),
  ])
    assert.throws(
      () => parseP2pInvitation(candidate, { now }),
      /^Error: P2P_INVITE_INVALID$/,
    );
});

test("clock skew is bounded and discovery rechecks expiry", () => {
  const identity = createDirectHostIdentity();
  const link = identity.createP2pInvitation(options());
  const parse = (delta) =>
    parseP2pInvitation(link, {
      now: () => now() + delta,
      expectedHostFingerprint: identity.summary().hostFingerprint,
    });
  assert.throws(() => parse(-30001), /INACTIVE/);
  const guest = parse(-30000);
  assert(parse(599999));
  assert.throws(() => parse(600000), /INACTIVE/);
  assert.throws(() => p2pDiscovery(guest, () => now() + 600000), /INACTIVE/);
});

async function fixture(t, overrides = {}) {
  const events = [];
  let copy,
    wall = now(),
    ticks = 0;
  const identity = createDirectHostIdentity();
  const host = createP2pHostRoom({
    loadIdentity: async () => identity,
    writeClipboard: (text) => {
      copy = text;
    },
    publish: (event) => events.push(event),
    wall: () => wall,
    monotonic: () => ticks,
    ...overrides,
  });
  t.after(host.dispose);
  await host.start();
  const guest = () => {
    assert(host.copy(host.snapshot().inviteId));
    return parseP2pInvitation(copy, {
      now: () => wall,
      expectedHostFingerprint: identity.summary().hostFingerprint,
    });
  };
  return {
    host,
    guest,
    events,
    advance(ms) {
      ticks += ms;
      wall += ms;
    },
    setWall(ms) {
      wall = ms;
    },
    link: () => copy,
  };
}

test("rotation replaces discovery keys, stale actions and revoked invites fail closed", async (t) => {
  const { host, guest, events, link } = await fixture(t);
  const a = guest();
  const before = host.discovery(a.inviteId);
  const remote = p2pDiscovery(a, now);
  assert(
    before.roomId === remote.roomId && before.password === remote.password,
  );
  assert(!JSON.stringify(events).includes(payloadOf(link()).guestCapability));
  assert(!JSON.stringify(events).includes(before.password));
  assert(host.qr(a.inviteId).size > 0);
  host.issue(a.inviteId);
  host.issue(a.inviteId);
  host.revoke(a.inviteId);
  assert(
    !host.qr(a.inviteId) &&
      !host.copy(a.inviteId) &&
      !host.discovery(a.inviteId),
  );
  assert(!host.consume(a));
  const b = guest();
  assert.equal(a.roomId, b.roomId);
  const next = host.discovery(b.inviteId);
  assert(next.roomId !== remote.roomId && next.password !== remote.password);
  host.revoke(b.inviteId);
  assert.equal(host.snapshot().phase, "revoked");
  assert(!host.consume(b) && !host.copy(b.inviteId));
  host.issue(undefined);
  assert(guest().inviteId !== b.inviteId);
});

test("only one atomic local claim, not a preview, clone or other room; restart forgets old grants", async (t) => {
  const { host, guest, link } = await fixture(t);
  const handle = guest();
  assert(!host.consume(parseP2pInvitation(link(), { now })));
  assert(!host.consume(structuredClone(handle)));
  assert(!host.consume((await fixture(t)).guest()));
  const race = await Promise.all([0, 1].map(async () => host.consume(handle)));
  assert.deepEqual(race, [true, false]);
  host.issue(undefined);
  assert.equal(host.snapshot().phase, "used");
  assert(!host.copy(handle.inviteId));
  host.stop();
  await host.start();
  assert.notEqual(guest().roomId, handle.roomId);
  const abandoned = guest();
  host.stop();
  await host.start();
  assert(!host.consume(abandoned));
  host.dispose();
  await host.start();
  assert.equal(host.snapshot().phase, "idle");
});

test("expiry works without a timer tick, clips to room lifetime and cannot be extended by clock rollback", async (t) => {
  const { host, guest, advance, setWall } = await fixture(t);
  const old = guest();
  advance(600000);
  setWall(now() - 200);
  assert(!host.copy(old.inviteId) && !host.consume(old));
  assert.equal(host.snapshot().phase, "expired");
  setWall(now() + 3590000);
  host.issue(undefined);
  const last = guest();
  assert.equal(last.expiresAt - last.issuedAt, 10);
  advance(10000);
  assert(!host.consume(last));
  assert.equal(host.snapshot().phase, "closed");
  assert(!host.snapshot().hostFingerprint);
});

test("closing during key load does not resurrect room and duplicate start shares pending operation", async () => {
  let finish,
    calls = 0;
  const host = createP2pHostRoom({
    loadIdentity: () =>
      new Promise((resolve) => {
        calls++;
        finish = resolve;
      }),
  });
  const pending = host.start();
  await host.start();
  assert.equal(calls, 1);
  host.dispose();
  finish(createDirectHostIdentity());
  await pending;
  assert.equal(host.snapshot().phase, "idle");
});
test("lost renderer invalidates a just-created invitation without throwing", async (t) => {
  let issued;
  const { host } = await fixture(t, {
    publish: (state) => {
      if (state.phase === "ready") {
        issued = state.inviteId;
        throw Error("destroyed renderer");
      }
    },
  });
  assert(issued);
  assert(!host.discovery(issued) && !host.copy(issued));
  assert.equal(host.snapshot().phase, "idle");
});

test("a forward clock correction followed by rollback cannot freeze the countdown", async (t) => {
  const { host, advance, setWall } = await fixture(t);
  setWall(now() + 500000);
  assert.equal(host.snapshot().secondsLeft, 100);
  setWall(now());
  advance(100000);
  assert.equal(host.snapshot().phase, "expired");
});

test("storage and clipboard failures do not expose platform errors", async (t) => {
  const fail = () => {
    throw Error("sensitive platform error");
  };
  const { host, events } = await fixture(t, { loadIdentity: fail });
  assert.equal(host.snapshot().phase, "failed");
  assert(!JSON.stringify(events).includes("sensitive"));
  const other = await fixture(t, { writeClipboard: fail });
  assert.equal(other.host.copy(other.host.snapshot().inviteId), false);
});
