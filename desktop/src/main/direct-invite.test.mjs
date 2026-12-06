import assert from "node:assert/strict";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  X509Certificate,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { connect, createServer } from "node:tls";
import { inspect } from "node:util";

import { createTestCertificate } from "../test-support/direct-certificates.mjs";

import {
  createDirectHostIdentity,
  parseDirectInvitation,
  DirectInvitationError,
  DIRECT_INVITE_PREFIX,
  MAX_DIRECT_INVITE_LENGTH,
  DEFAULT_DIRECT_INVITE_TTL_SECONDS,
  MAX_DIRECT_INVITE_TTL_SECONDS,
  DIRECT_TLS_SERVER_NAME,
} from "./direct-invite.mjs";

const root = createRequire(new URL("../../../package.json", import.meta.url));
const Ajv = root("ajv/dist/2020.js").default;
const ajv = new Ajv({ strict: true, strictTypes: false });
root("ajv-formats")(ajv);
const schema = JSON.parse(
  await readFile(
    new URL(
      "../../../contracts/schemas/direct-native-invite.schema.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const validateSchema = ajv.compile(schema);
const validateHeader = ajv.compile({
  $ref: `${schema.$id}#/$defs/protectedHeader`,
});
const example = JSON.parse(
  await readFile(
    new URL(
      "../../../contracts/examples/direct/invitation-payload.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const TLS_FIXTURE = await createTestCertificate();
const TLS_CERTIFICATE = TLS_FIXTURE.certificate;
const TLS_KEYS = {
  publicKey: TLS_CERTIFICATE.publicKey,
  privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey,
};
const NOW = Math.floor(Date.now() / 1000) * 1000;
const ISSUED_AT = NOW / 1000;
const clock = () => NOW;
const HEADER = { alg: "EdDSA", typ: "spectemus-direct-invite.v1+jws" };
const SIGNING_KEYS = generateKeyPairSync("ed25519");

function spki(key) {
  return key.export({ type: "spki", format: "der" });
}
function pin(key) {
  return createHash("sha256").update(spki(key)).digest("base64url");
}
function basePayload(changes = {}) {
  return {
    ...example,
    hostPublicKey: spki(SIGNING_KEYS.publicKey).toString("base64url"),
    tlsCertificate: TLS_CERTIFICATE.raw.toString("base64url"),
    tlsSpkiSha256: pin(TLS_KEYS.publicKey),
    issuedAt: ISSUED_AT,
    expiresAt: ISSUED_AT + 600,
    ...changes,
  };
}
function externalLink(
  payload = basePayload(),
  {
    header = HEADER,
    text = JSON.stringify(payload),
    bytes = Buffer.from(text),
  } = {},
) {
  const first = Buffer.from(JSON.stringify(header)).toString("base64url");
  const second = bytes.toString("base64url");
  const input = `${first}.${second}`;
  return `${DIRECT_INVITE_PREFIX}${input}.${sign(null, Buffer.from(input), SIGNING_KEYS.privateKey).toString("base64url")}`;
}
function fixture(changes = {}) {
  const identity = createDirectHostIdentity();
  const issued = identity.createInvitation(
    {
      roomId: example.roomId,
      endpoint: { address: "1.1.1.1", port: 9443 },
      tlsCertificate: TLS_CERTIFICATE,
      ...changes,
    },
    { now: clock },
  );
  return { identity, issued, url: issued.getLinkForSharing() };
}
function payloadOf(url) {
  return JSON.parse(
    Buffer.from(
      url.slice(DIRECT_INVITE_PREFIX.length).split(".")[1],
      "base64url",
    ).toString(),
  );
}
function expectCode(action, code = "DIRECT_INVITE_INVALID") {
  assert.throws(action, (error) => {
    assert.ok(error instanceof DirectInvitationError);
    assert.equal(error.code, code);
    return true;
  });
}
function noncanonical(value) {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  return value.slice(0, -1) + alphabet[alphabet.indexOf(value.at(-1)) ^ 1];
}

test("native invitation round-trip binds endpoint, room, identity and peer key", () => {
  const { identity, issued, url } = fixture();
  const guest = parseDirectInvitation(url, { now: clock });
  assert.equal(guest.summary().trust, "INVITATION_KEY_ONLY");
  assert.equal(
    guest.summary().hostFingerprint,
    identity.summary().hostFingerprint,
  );
  assert.deepEqual(guest.getEndpoint(), { address: "1.1.1.1", port: 9443 });
  assert.equal(guest.getTrustedCertificate(), TLS_CERTIFICATE.toString());
  assert.equal(
    new X509Certificate(guest.getTrustedCertificate()).checkHost(
      DIRECT_TLS_SERVER_NAME,
    ),
    DIRECT_TLS_SERVER_NAME,
  );
  assert.deepEqual(
    guest.getCredentialForPeerKey(TLS_KEYS.publicKey, { now: clock }),
    issued.getCredentialForHost(),
  );
  assert.equal(
    guest.summary().expiresAt - guest.summary().issuedAt,
    DEFAULT_DIRECT_INVITE_TTL_SECONDS,
  );
  assert.ok(url.length < MAX_DIRECT_INVITE_LENGTH);
  assert.equal(new URL(url).search, "");
  assert.equal(new URL(url).pathname, "/");
});

test("generated payload matches the shared contract and an independent verifier", () => {
  const { url } = fixture();
  const payload = payloadOf(url);
  assert.equal(
    validateSchema(payload),
    true,
    JSON.stringify(validateSchema.errors),
  );
  const [header, body, signature] = url
    .slice(DIRECT_INVITE_PREFIX.length)
    .split(".");
  assert.equal(
    validateHeader(JSON.parse(Buffer.from(header, "base64url").toString())),
    true,
  );
  const key = createPublicKey({
    key: Buffer.from(payload.hostPublicKey, "base64url"),
    format: "der",
    type: "spki",
  });
  assert.equal(
    verify(
      null,
      Buffer.from(`${header}.${body}`),
      key,
      Buffer.from(signature, "base64url"),
    ),
    true,
  );
});

test("parser accepts a fixed-profile JWS created independently of the issuer", () => {
  const guest = parseDirectInvitation(externalLink(), { now: clock });
  assert.equal(
    guest.getCredentialForPeerKey(TLS_KEYS.publicKey, { now: clock })
      .guestCapability,
    example.guestCapability,
  );
  assert.equal(guest.summary().hostFingerprint, pin(SIGNING_KEYS.publicKey));
});

test("known host fingerprint must match and first-use trust is not overstated", () => {
  const { identity, url } = fixture();
  const expectedHostFingerprint = identity.summary().hostFingerprint;
  assert.equal(
    parseDirectInvitation(url, {
      now: clock,
      expectedHostFingerprint,
    }).summary().trust,
    "KNOWN_HOST_KEY_MATCHED",
  );
  expectCode(
    () =>
      parseDirectInvitation(url, {
        now: clock,
        expectedHostFingerprint: pin(SIGNING_KEYS.publicKey),
      }),
    "DIRECT_HOST_KEY_MISMATCH",
  );
  // Whole-link replacement can only be detected with prior/out-of-band trust.
  const replacement = fixture({ endpoint: { address: "9.9.9.9", port: 443 } });
  assert.equal(
    parseDirectInvitation(replacement.url, { now: clock }).summary().trust,
    "INVITATION_KEY_ONLY",
  );
  expectCode(
    () =>
      parseDirectInvitation(replacement.url, {
        now: clock,
        expectedHostFingerprint,
      }),
    "DIRECT_HOST_KEY_MISMATCH",
  );
});

test("credential cannot be released for another or malformed peer key", () => {
  const guest = parseDirectInvitation(fixture().url, { now: clock });
  expectCode(
    () => guest.getCredentialForPeerKey(SIGNING_KEYS.publicKey, { now: clock }),
    "DIRECT_PEER_KEY_MISMATCH",
  );
  for (const bad of [null, {}, "pem", Buffer.alloc(32), TLS_KEYS.privateKey])
    expectCode(() => guest.getCredentialForPeerKey(bad, { now: clock }));
});

test("pending/issued objects hide URLs and credentials from JSON and inspect", () => {
  const { identity, issued, url } = fixture();
  const guest = parseDirectInvitation(url, { now: clock });
  const secret = issued.getCredentialForHost().guestCapability;
  for (const object of [identity, issued, guest]) {
    const text =
      JSON.stringify(object) +
      inspect(object, { showHidden: true }) +
      JSON.stringify(structuredClone(object));
    assert.equal(text.includes(secret), false);
    assert.equal(text.includes(url), false);
    assert.equal(text.includes("PRIVATE KEY"), false);
    assert.deepEqual(Reflect.ownKeys(object), []);
    assert.equal(Object.isFrozen(object), true);
  }
  assert.equal(guest.guestCapability, undefined);
  assert.equal(identity.privateKey, undefined);
});

test("validated endpoint, summary and released credential cannot be modified", () => {
  const guest = parseDirectInvitation(fixture().url, { now: clock });
  assert.throws(() => {
    guest.getEndpoint().address = "127.0.0.1";
  }, TypeError);
  assert.throws(() => {
    guest.summary().trust = "LOCAL_HOST";
  }, TypeError);
  assert.throws(() => {
    guest.getCredentialForPeerKey(TLS_KEYS.publicKey, { now: clock }).roomId =
      "other";
  }, TypeError);
  expectCode(
    () => new guest.constructor(null, basePayload(), "forged", "LOCAL_HOST"),
  );
});

test("each signed field is protected against changes without a new signature", () => {
  const { url } = fixture();
  const mutations = [
    (p) => {
      p.schemaVersion = 2;
    },
    (p) => {
      p.roomId = "r".repeat(22);
    },
    (p) => {
      p.inviteId = randomBytes(16).toString("base64url");
    },
    (p) => {
      p.endpoint.address = "9.9.9.9";
    },
    (p) => {
      p.endpoint.port += 1;
    },
    (p) => {
      p.hostPublicKey = spki(SIGNING_KEYS.publicKey).toString("base64url");
    },
    (p) => {
      const bytes = Buffer.from(p.tlsCertificate, "base64url");
      bytes[bytes.length - 1] ^= 1;
      p.tlsCertificate = bytes.toString("base64url");
    },
    (p) => {
      p.tlsSpkiSha256 = randomBytes(32).toString("base64url");
    },
    (p) => {
      p.guestCapability = randomBytes(32).toString("base64url");
    },
    (p) => {
      p.issuedAt -= 1;
    },
    (p) => {
      p.expiresAt += 1;
    },
  ];
  for (const mutate of mutations) {
    const parts = url.slice(DIRECT_INVITE_PREFIX.length).split(".");
    const payload = payloadOf(url);
    mutate(payload);
    parts[1] = Buffer.from(JSON.stringify(payload)).toString("base64url");
    expectCode(() =>
      parseDirectInvitation(DIRECT_INVITE_PREFIX + parts.join("."), {
        now: clock,
      }),
    );
  }
});

test("unsupported headers never select an algorithm or a remote key source", () => {
  for (const header of [
    { ...HEADER, alg: "none" },
    { ...HEADER, alg: "HS256" },
    { ...HEADER, alg: "eddsa" },
    { ...HEADER, typ: "JWT" },
    { ...HEADER, jku: "https://untrusted.invalid/key" },
    { ...HEADER, jwk: SIGNING_KEYS.publicKey.export({ format: "jwk" }) },
    { ...HEADER, kid: "file:///private/key" },
    { ...HEADER, crit: ["b64"], b64: false },
    { typ: HEADER.typ, alg: HEADER.alg },
  ])
    expectCode(() =>
      parseDirectInvitation(externalLink(basePayload(), { header }), {
        now: clock,
      }),
    );
});

test("URL and compact encoding are strict, bounded and reject aliases", () => {
  const { url } = fixture();
  const [a, b, c] = url.slice(DIRECT_INVITE_PREFIX.length).split(".");
  for (const bad of [
    null,
    undefined,
    1,
    {},
    [],
    new String(url),
    "",
    "https://host.invalid/#invite=x",
    url.replace("spectemus-simul", "SPECTEMUS-SIMUL"),
    url + " ",
    url + "#other",
    url + "&x=1",
    url.replace("/#invite=", "/?key=x#invite="),
    DIRECT_INVITE_PREFIX + `${a}.${b}`,
    DIRECT_INVITE_PREFIX + `${a}.${b}.${c}.extra`,
    DIRECT_INVITE_PREFIX + `${a}=.${b}.${c}`,
    DIRECT_INVITE_PREFIX + `${a}.${b}=.${c}`,
    DIRECT_INVITE_PREFIX + `${a}.${b}.${c}=`,
    DIRECT_INVITE_PREFIX + `${a}.${b}.${noncanonical(c)}`,
    DIRECT_INVITE_PREFIX + `${a}.***.${c}`,
    DIRECT_INVITE_PREFIX + `${a}.${b}.AAAA`,
    "A".repeat(MAX_DIRECT_INVITE_LENGTH + 1),
    url.replace(".", "%2E"),
  ])
    expectCode(() => parseDirectInvitation(bad, { now: clock }));
});

test("signed duplicate JSON keys, trailing bytes, whitespace and invalid UTF-8 are rejected", () => {
  const text = JSON.stringify(basePayload());
  for (const badText of [
    JSON.stringify(Object.fromEntries(Object.entries(basePayload()).reverse())),
    text.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
    text + " ",
    " " + text,
    text + "{}",
    text.slice(0, -1),
    text.replace('"schemaVersion"', '"\\u0073chemaVersion"'),
  ])
    expectCode(() =>
      parseDirectInvitation(externalLink(basePayload(), { text: badText }), {
        now: clock,
      }),
    );
  const bytes = Buffer.concat([Buffer.from(text), Buffer.from([255])]);
  expectCode(() =>
    parseDirectInvitation(externalLink(basePayload(), { bytes }), {
      now: clock,
    }),
  );
});

test("even correctly signed malformed payloads and extra authority are rejected", () => {
  for (const payload of [
    null,
    [],
    "text",
    {},
    { ...basePayload(), role: "HOST" },
    { ...basePayload(), accountId: "central-account" },
    { ...basePayload(), schemaVersion: 2 },
    { ...basePayload(), roomId: "short" },
    { ...basePayload(), inviteId: noncanonical(example.inviteId) },
    {
      ...basePayload(),
      guestCapability: noncanonical(example.guestCapability),
    },
    { ...basePayload(), tlsSpkiSha256: null },
    {
      ...basePayload(),
      endpoint: { ...example.endpoint, path: "/api/v1/rooms" },
    },
    { ...basePayload(), endpoint: null },
    { ...basePayload(), issuedAt: 0 },
    { ...basePayload(), issuedAt: 1.5 },
    { ...basePayload(), issuedAt: "1796515200" },
    { ...basePayload(), expiresAt: 253402300800 },
    { ...basePayload(), expiresAt: ISSUED_AT },
    { ...basePayload(), expiresAt: ISSUED_AT - 1 },
    {
      ...basePayload(),
      expiresAt: ISSUED_AT + MAX_DIRECT_INVITE_TTL_SECONDS + 1,
    },
  ])
    expectCode(() =>
      parseDirectInvitation(externalLink(payload), { now: clock }),
    );
});

test("native invitation never accepts DNS, private, mapped, scoped or noncanonical endpoints", () => {
  for (const address of [
    "host.example",
    "https://1.1.1.1",
    "127.0.0.1",
    "10.0.0.1",
    "192.168.1.2",
    "100.64.0.1",
    "203.0.113.1",
    "224.0.0.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:1.1.1.1",
    "2606:4700:4700::1111%en0",
    "2606:4700:4700:0:0:0:0:1111",
    "001.1.1.1",
    "2130706433",
    "0x7f000001",
  ])
    expectCode(() =>
      parseDirectInvitation(
        externalLink(basePayload({ endpoint: { address, port: 9443 } })),
        { now: clock },
      ),
    );
  for (const port of [0, -1, 65536, 1.5, "443", null])
    expectCode(() =>
      parseDirectInvitation(
        externalLink(basePayload({ endpoint: { address: "1.1.1.1", port } })),
        { now: clock },
      ),
    );
});

test("issuer canonicalizes a valid IPv6 literal without DNS and preserves opaque room IDs", () => {
  const { url } = fixture({
    roomId: "r".repeat(22),
    endpoint: { address: "2606:4700:4700:0:0:0:0:1111", port: 443 },
  });
  assert.deepEqual(parseDirectInvitation(url, { now: clock }).getEndpoint(), {
    address: "2606:4700:4700::1111",
    port: 443,
  });
});

test("host signing key must be canonical Ed25519 SPKI, never another key type", () => {
  const x = generateKeyPairSync("x25519").publicKey;
  const original = basePayload().hostPublicKey;
  for (const hostPublicKey of [
    spki(x).toString("base64url"),
    noncanonical(original),
    randomBytes(44).toString("base64url"),
    Buffer.concat([
      Buffer.from(original, "base64url"),
      Buffer.from([0]),
    ]).toString("base64url"),
  ])
    expectCode(() =>
      parseDirectInvitation(externalLink(basePayload({ hostPublicKey })), {
        now: clock,
      }),
    );
});

test("signed certificate is canonical, self-signed and bound to the peer pin", () => {
  const certificate = TLS_CERTIFICATE.raw;
  const damaged = Buffer.from(certificate);
  damaged[damaged.length - 1] ^= 1;
  for (const tlsCertificate of [
    null,
    "",
    "not-a-certificate",
    "A".repeat(1367),
    damaged.toString("base64url"),
    Buffer.concat([certificate, Buffer.from([0])]).toString("base64url"),
    certificate.toString("base64url") + "=",
  ])
    expectCode(() =>
      parseDirectInvitation(externalLink(basePayload({ tlsCertificate })), {
        now: clock,
      }),
    );
  expectCode(() =>
    parseDirectInvitation(
      externalLink(basePayload({ tlsSpkiSha256: pin(SIGNING_KEYS.publicKey) })),
      { now: clock },
    ),
  );
});

test("certificate requires exact service SAN, serverAuth and no CA authority", async () => {
  const certificates = await Promise.all([
    createTestCertificate({ dnsName: "other.invalid" }),
    createTestCertificate({ extensions: ["EKU=serverAuth"] }),
    createTestCertificate({
      extensions: [`SAN=DNS:${DIRECT_TLS_SERVER_NAME}`, "EKU=clientAuth"],
    }),
    createTestCertificate({
      extensions: [
        `SAN=DNS:${DIRECT_TLS_SERVER_NAME}`,
        "EKU=serverAuth",
        "BC=ca:true",
      ],
    }),
  ]);
  for (const { certificate } of certificates) {
    expectCode(() => fixture({ tlsCertificate: certificate }));
    expectCode(() =>
      parseDirectInvitation(
        externalLink(
          basePayload({
            tlsCertificate: certificate.raw.toString("base64url"),
            tlsSpkiSha256: pin(certificate.publicKey),
          }),
        ),
        { now: clock },
      ),
    );
  }
});

test("certificate validity must cover the entire invitation, not just parsing time", () => {
  const before = TLS_CERTIFICATE.validFromDate.getTime() / 1000;
  const end = TLS_CERTIFICATE.validToDate.getTime() / 1000;
  for (const [issuedAt, expiresAt] of [
    [before - 1, before + 599],
    [end - 599, end + 1],
  ])
    expectCode(() =>
      parseDirectInvitation(
        externalLink(basePayload({ issuedAt, expiresAt })),
        { now: () => issuedAt * 1000 },
      ),
    );
  expectCode(() =>
    createDirectHostIdentity().createInvitation(
      {
        roomId: example.roomId,
        endpoint: example.endpoint,
        tlsCertificate: TLS_CERTIFICATE,
      },
      { now: () => (end - 1) * 1000 },
    ),
  );
  const boundary = createDirectHostIdentity().createInvitation(
    {
      roomId: example.roomId,
      endpoint: example.endpoint,
      tlsCertificate: TLS_CERTIFICATE,
      lifetimeSeconds: 1,
    },
    { now: () => (end - 1) * 1000 },
  );
  assert.equal(
    parseDirectInvitation(boundary.getLinkForSharing(), {
      now: () => (end - 1) * 1000,
    }).summary().expiresAt,
    end,
  );
});

test("invitation certificate authenticates a real strict TLS 1.3 peer before credential release", async (t) => {
  const { url, issued } = fixture();
  const invitation = parseDirectInvitation(url, { now: clock });
  const peers = new Set();
  let received = "";
  const server = createServer(
    {
      pfx: TLS_FIXTURE.pfx,
      passphrase: TLS_FIXTURE.passphrase,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ALPNProtocols: ["http/1.1"],
    },
    (peer) => {
      peers.add(peer);
      peer.on("error", () => {});
      peer.on("data", (bytes) => {
        received += bytes;
      });
      peer.on("close", () => peers.delete(peer));
    },
  );
  server.on("tlsClientError", () => {});
  const clients = new Set();
  t.after(async () => {
    for (const socket of clients) socket.destroy();
    for (const peer of peers) peer.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  function dial(ca) {
    // Only the test maps the advertised global address to loopback.
    const socket = connect({
      host: "127.0.0.1",
      port: server.address().port,
      ca,
      servername: DIRECT_TLS_SERVER_NAME,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ALPNProtocols: ["http/1.1"],
    });
    clients.add(socket);
    socket.setTimeout(3000, () =>
      socket.destroy(new Error("test TLS timeout")),
    );
    socket.on("error", () => {});
    socket.on("close", () => clients.delete(socket));
    return socket;
  }
  const wrong = await createTestCertificate();
  const rejected = dial(wrong.certificate.toString());
  await assert.rejects(once(rejected, "secureConnect"));
  assert.equal(received, "");
  const socket = dial(invitation.getTrustedCertificate());
  await once(socket, "secureConnect");
  assert.equal(socket.authorized, true);
  assert.equal(socket.getProtocol(), "TLSv1.3");
  assert.equal(socket.alpnProtocol, "http/1.1");
  assert.deepEqual(
    invitation.getCredentialForPeerKey(
      socket.getPeerX509Certificate().publicKey,
      { now: clock },
    ),
    issued.getCredentialForHost(),
  );
  socket.end("authenticated test peer");
  await once(socket, "close");
  assert.equal(received, "authenticated test peer");
});

test("expiry is exact and is checked again after waiting for the peer", () => {
  const { url } = fixture({ lifetimeSeconds: 1 });
  const guest = parseDirectInvitation(url, { now: clock });
  const expiresAt = guest.summary().expiresAt * 1000;
  assert.ok(parseDirectInvitation(url, { now: () => expiresAt - 1 }));
  expectCode(
    () => parseDirectInvitation(url, { now: () => expiresAt }),
    "DIRECT_INVITE_EXPIRED",
  );
  expectCode(
    () =>
      guest.getCredentialForPeerKey(TLS_KEYS.publicKey, {
        now: () => expiresAt,
      }),
    "DIRECT_INVITE_EXPIRED",
  );
});

test("clock skew is bounded and does not extend expiry", () => {
  const valid = basePayload({
    issuedAt: ISSUED_AT + 30,
    expiresAt: ISSUED_AT + 630,
  });
  assert.ok(parseDirectInvitation(externalLink(valid), { now: clock }));
  expectCode(
    () =>
      parseDirectInvitation(
        externalLink({ ...valid, issuedAt: ISSUED_AT + 31 }),
        { now: clock },
      ),
    "DIRECT_INVITE_NOT_YET_VALID",
  );
  expectCode(
    () =>
      parseDirectInvitation(externalLink(), {
        now: () => (ISSUED_AT + 600) * 1000,
      }),
    "DIRECT_INVITE_EXPIRED",
  );
});

test("expiry cannot be fabricated by tampering with an invalid signature", () => {
  const { url } = fixture();
  const parts = url.slice(DIRECT_INVITE_PREFIX.length).split(".");
  const payload = payloadOf(url);
  payload.issuedAt -= 10000;
  payload.expiresAt -= 10000;
  parts[1] = Buffer.from(JSON.stringify(payload)).toString("base64url");
  expectCode(() =>
    parseDirectInvitation(DIRECT_INVITE_PREFIX + parts.join("."), {
      now: clock,
    }),
  );
});

test("issuance uses fresh random IDs/capabilities and does not accept caller-controlled secrets", () => {
  const identity = createDirectHostIdentity();
  const ids = new Set(),
    secrets = new Set();
  for (let i = 0; i < 64; i += 1) {
    const issued = identity.createInvitation(
      {
        roomId: example.roomId,
        endpoint: example.endpoint,
        tlsCertificate: TLS_CERTIFICATE,
      },
      { now: clock },
    );
    const credential = issued.getCredentialForHost();
    assert.equal(Buffer.from(credential.inviteId, "base64url").length, 16);
    assert.equal(
      Buffer.from(credential.guestCapability, "base64url").length,
      32,
    );
    ids.add(credential.inviteId);
    secrets.add(credential.guestCapability);
  }
  assert.equal(ids.size, 64);
  assert.equal(secrets.size, 64);
  for (const extra of [
    { guestCapability: example.guestCapability },
    { role: "HOST" },
    { inviteId: example.inviteId },
  ])
    expectCode(() => fixture(extra));
});

test("issuer rejects malformed options and unsafe lifetimes", () => {
  for (const lifetimeSeconds of [
    null,
    0,
    -1,
    1.5,
    901,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])
    expectCode(() => fixture({ lifetimeSeconds }));
  for (const endpoint of [
    null,
    {},
    { address: "127.0.0.1", port: 9443 },
    { ...example.endpoint, host: "other" },
  ])
    expectCode(() => fixture({ endpoint }));
  for (const tlsCertificate of [TLS_KEYS.privateKey, "pem", null])
    expectCode(() => fixture({ tlsCertificate }));
  expectCode(() => createDirectHostIdentity().createInvitation(null));
});

test("invalid clocks, pinned fingerprints and unrecognized settings fail closed", () => {
  const { identity, url } = fixture();
  const guest = parseDirectInvitation(url, { now: clock });
  for (const now of [
    null,
    1,
    () => Number.NaN,
    () => Number.POSITIVE_INFINITY,
    () => -1,
    () => 1.5,
    () => 0,
  ]) {
    expectCode(() => parseDirectInvitation(url, { now }));
    expectCode(() =>
      guest.getCredentialForPeerKey(TLS_KEYS.publicKey, { now }),
    );
    expectCode(() =>
      identity.createInvitation(
        {
          roomId: example.roomId,
          endpoint: example.endpoint,
          tlsCertificate: TLS_CERTIFICATE,
        },
        { now },
      ),
    );
  }
  for (const expectedHostFingerprint of [
    null,
    "short",
    "A".repeat(43) + "=",
    noncanonical(pin(SIGNING_KEYS.publicKey)),
  ])
    expectCode(() =>
      parseDirectInvitation(url, { now: clock, expectedHostFingerprint }),
    );
  for (const settings of [null, [], { now: clock, ignoreExpiry: true }])
    expectCode(() => parseDirectInvitation(url, settings));
});

test("error text never echoes link, secret, endpoint or raw native errors", () => {
  const { url, issued } = fixture();
  const secret = issued.getCredentialForHost().guestCapability;
  const options = {
    endpoint: example.endpoint,
    tlsCertificate: TLS_CERTIFICATE,
  };
  Object.defineProperty(options, "roomId", {
    enumerable: true,
    get() {
      throw new Error(url + secret);
    },
  });
  assert.throws(
    () => createDirectHostIdentity().createInvitation(options, { now: clock }),
    (error) => {
      assert.ok(error instanceof DirectInvitationError);
      const text = JSON.stringify(error) + error.message + error.stack;
      assert.equal(text.includes(secret), false);
      assert.equal(text.includes(url), false);
      assert.equal(text.includes("1.1.1.1"), false);
      return true;
    },
  );
});
