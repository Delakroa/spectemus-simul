import {
  createHash,
  createHmac,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { exact, opaque } from "./direct-guest-protocol.mjs";
import { ROOM_MEDIA_VERSION } from "./p2p-video-packet.mjs";

export const P2P_INVITE_PREFIX = "spectemus-simul://p2p-join/#invite=";
export const P2P_TTL_SECONDS = 600;
const header = Buffer.from(
  JSON.stringify({
    alg: "EdDSA",
    typ: "spectemus-p2p-invite.v1+jws",
  }),
).toString("base64url");
const fields = [
  "schemaVersion",
  "roomId",
  "inviteId",
  "hostPublicKey",
  "guestCapability",
  "issuedAt",
  "expiresAt",
];
const continuousFields = [...fields, "mediaVersion"];
const verified = new WeakMap();
const spki = (key) => key.export({ type: "spki", format: "der" });
const digest = (value) => createHash("sha256").update(value).digest();

function invalid() {
  throw Error("P2P_INVITE_INVALID");
}
function validate(payload) {
  const keys = [4, 5, 6, ROOM_MEDIA_VERSION].includes(payload?.mediaVersion)
    ? continuousFields
    : fields;
  if (
    !exact(payload, keys) ||
    payload.schemaVersion !== 1 ||
    !opaque(payload.roomId, 16) ||
    !opaque(payload.inviteId, 16) ||
    !opaque(payload.hostPublicKey, 44) ||
    !opaque(payload.guestCapability, 32) ||
    !Number.isSafeInteger(payload.issuedAt) ||
    !Number.isSafeInteger(payload.expiresAt) ||
    payload.issuedAt < 1 ||
    payload.expiresAt > 253402300799 ||
    payload.issuedAt >= payload.expiresAt ||
    payload.expiresAt - payload.issuedAt > P2P_TTL_SECONDS
  )
    invalid();
  return Buffer.from(JSON.stringify(payload, keys)).toString("base64url");
}

export function signP2pInvitation(
  key,
  { roomId, issuedAt, expiresAt, mediaVersion },
) {
  if (key.asymmetricKeyType !== "ed25519") invalid();
  const data = validate({
    schemaVersion: 1,
    ...(mediaVersion === undefined ? {} : { mediaVersion }),
    roomId,
    inviteId: randomBytes(16).toString("base64url"),
    hostPublicKey: spki(createPublicKey(key)).toString("base64url"),
    guestCapability: randomBytes(32).toString("base64url"),
    issuedAt,
    expiresAt,
  });
  const input = header + "." + data;
  return (
    P2P_INVITE_PREFIX +
    input +
    "." +
    sign(null, Buffer.from(input, "ascii"), key).toString("base64url")
  );
}

function read(url) {
  if (
    typeof url !== "string" ||
    url.length > 800 ||
    !url.startsWith(P2P_INVITE_PREFIX)
  )
    invalid();
  const parts = url.slice(P2P_INVITE_PREFIX.length).split(".");
  const [profile, data, signature] = parts;
  if (parts.length !== 3 || profile !== header || !opaque(signature, 64))
    invalid();
  const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  if (validate(payload) !== data) invalid();
  const der = Buffer.from(payload.hostPublicKey, "base64url");
  const key = createPublicKey({ type: "spki", format: "der", key: der });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !spki(key).equals(der) ||
    !verify(
      null,
      Buffer.from(profile + "." + data, "ascii"),
      key,
      Buffer.from(signature, "base64url"),
    )
  )
    invalid();
  return { payload, hostFingerprint: digest(der).toString("base64url"), key };
}

function active(info, now) {
  const ms = now();
  if (
    !Number.isSafeInteger(ms) ||
    ms < (info.issuedAt - 30) * 1000 ||
    ms >= info.expiresAt * 1000
  )
    throw Error("P2P_INVITE_INACTIVE");
}

// A signed preview is not a trusted host. A separately confirmed fingerprint
// is mandatory before obtaining a handle usable for transport or local claim.
export function parseP2pInvitation(
  url,
  { now = Date.now, expectedHostFingerprint } = {},
) {
  let parsed;
  try {
    parsed = read(url);
  } catch {
    invalid();
  }
  const { payload, hostFingerprint } = parsed;
  active(payload, now);
  const { roomId, inviteId, issuedAt, expiresAt } = payload;
  const summary = Object.freeze({
    ...(payload.mediaVersion ? { mediaVersion: payload.mediaVersion } : {}),
    roomId,
    inviteId,
    issuedAt,
    expiresAt,
    hostFingerprint,
  });
  if (expectedHostFingerprint !== undefined) {
    if (expectedHostFingerprint !== hostFingerprint)
      throw Error("P2P_HOST_MISMATCH");
    verified.set(summary, {
      key: parsed.key,
      digest: digest(url),
      capability: payload.guestCapability,
    });
  }
  return summary;
}

// Only return temporary discovery material to the isolated transport.
// Rotation changes both the topic and password without changing the room.
export function p2pDiscovery(invite, now = Date.now) {
  const grant = verified.get(invite);
  if (!grant) invalid();
  active(invite, now);
  const salt = Buffer.from(invite.inviteId, "base64url");
  const password = hkdfSync(
    "sha256",
    Buffer.from(grant.capability, "base64url"),
    salt,
    "spectemus/p2p/discovery/v1",
    32,
  );
  return Object.freeze({
    roomId: salt.toString("hex"),
    password: Buffer.from(password).toString("hex"),
  });
}

// Main-only, never accept a renderer-supplied summary as proof of ownership.
export function admissionProofs(invite, binding, now = Date.now) {
  const grant = verified.get(invite);
  if (
    !grant ||
    typeof binding !== "string" ||
    !/^[a-f0-9]{128}$/.test(binding) ||
    binding.slice(0, 64) === binding.slice(64)
  )
    invalid();
  active(invite, now);
  const key = hkdfSync(
    "sha256",
    Buffer.from(grant.capability, "base64url"),
    grant.digest,
    "spectemus/admission/guest/v1",
    32,
  );
  return {
    hash(...fields) {
      active(invite, now);
      return digest(
        JSON.stringify([
          "spectemus/p2p/v1",
          grant.digest.toString("hex"),
          binding,
          ...fields,
        ]),
      );
    },
    proof(hash) {
      return createHmac("sha256", key).update(hash).digest("base64url");
    },
    verify(hash, signature) {
      return verify(
        null,
        Buffer.concat([Buffer.from("spectemus/admission/v1\0"), hash]),
        grant.key,
        Buffer.from(signature, "base64url"),
      );
    },
  };
}

export function sameP2pInvitation(a, b) {
  const left = verified.get(a),
    right = verified.get(b);
  return !!left && !!right && timingSafeEqual(left.digest, right.digest);
}
