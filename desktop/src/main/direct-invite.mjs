import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
  X509Certificate,
} from "node:crypto";

import { canonicalAddress, isGlobalAddress } from "./direct-address.mjs";
import { signP2pInvitation } from "./p2p-invite.mjs";

export const DIRECT_INVITE_PREFIX = "spectemus-simul://direct-join/#invite=";
export const MAX_DIRECT_INVITE_LENGTH = 2048;
export const DEFAULT_DIRECT_INVITE_TTL_SECONDS = 600;
export const MAX_DIRECT_INVITE_TTL_SECONDS = 900;
export const DIRECT_INVITE_CLOCK_SKEW_SECONDS = 30;
export const DIRECT_TLS_SERVER_NAME = "spectemus-direct.invalid";

const MAX_NUMERIC_DATE = 253402300799;
const HEADER = Object.freeze({
  alg: "EdDSA",
  typ: "spectemus-direct-invite.v1+jws",
});
const ENCODED_HEADER = Buffer.from(JSON.stringify(HEADER)).toString(
  "base64url",
);
const CONSTRUCTION_TOKEN = Symbol("verified native invitation");
const VERIFIED_INVITATIONS = new WeakSet();
const ISSUED_INVITATIONS = new WeakSet();
const PAYLOAD_FIELDS = Object.freeze([
  "schemaVersion",
  "roomId",
  "inviteId",
  "endpoint",
  "hostPublicKey",
  "tlsCertificate",
  "tlsSpkiSha256",
  "guestCapability",
  "issuedAt",
  "expiresAt",
]);
const MESSAGES = Object.freeze({
  DIRECT_INVITE_INVALID:
    "Приглашение недействительно или имеет неподдерживаемый формат.",
  DIRECT_INVITE_EXPIRED:
    "Срок действия приглашения истёк. Попросите хоста отправить новую ссылку.",
  DIRECT_INVITE_NOT_YET_VALID:
    "Приглашение ещё не действует. Проверьте часы на обоих компьютерах.",
  DIRECT_HOST_KEY_MISMATCH:
    "Ключ хоста не совпадает с ранее подтверждённым. Подключение отклонено.",
  DIRECT_PEER_KEY_MISMATCH:
    "Ключ соединения не совпадает с приглашением. Подключение отклонено.",
});

export class DirectInvitationError extends Error {
  constructor(code = "DIRECT_INVITE_INVALID") {
    const safeCode = Object.hasOwn(MESSAGES, code)
      ? code
      : "DIRECT_INVITE_INVALID";
    super(MESSAGES[safeCode]);
    this.name = "DirectInvitationError";
    this.code = safeCode;
  }
}

const invalid = () => {
  throw new DirectInvitationError();
};
function guarded(action) {
  try {
    return action();
  } catch (error) {
    if (error instanceof DirectInvitationError) throw error;
    throw new DirectInvitationError();
  }
}

function recordWithKeys(value, required, optional = []) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    invalid();
  const keys = Object.keys(value);
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    keys.some((key) => !required.includes(key) && !optional.includes(key))
  )
    invalid();
}

function decode(value, byteLength) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) invalid();
  const bytes = Buffer.from(value, "base64url");
  if (
    (byteLength !== undefined && bytes.length !== byteLength) ||
    bytes.toString("base64url") !== value
  )
    invalid();
  return bytes;
}

function currentSeconds(now) {
  if (typeof now !== "function") invalid();
  const milliseconds = now();
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) invalid();
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 1 || seconds > MAX_NUMERIC_DATE) invalid();
  return seconds;
}

function publicSpki(key) {
  if (!(key instanceof KeyObject) || key.type !== "public") invalid();
  return key.export({ type: "spki", format: "der" });
}

function fingerprint(bytes) {
  return createHash("sha256").update(bytes).digest("base64url");
}

function checkedCertificate(encoded) {
  const bytes = decode(encoded);
  if (bytes.length > 1024) invalid();
  const certificate = new X509Certificate(bytes);
  const key = certificate.publicKey;
  const validFrom = certificate.validFromDate.getTime();
  const validTo = certificate.validToDate.getTime();
  if (
    !certificate.raw.equals(bytes) ||
    certificate.ca ||
    certificate.issuer !== certificate.subject ||
    key.asymmetricKeyType !== "ec" ||
    key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
    certificate.signatureAlgorithmOid !== "1.2.840.10045.4.3.2" ||
    !certificate.verify(key) ||
    certificate.checkHost(DIRECT_TLS_SERVER_NAME, {
      subject: "never",
      wildcards: false,
      partialWildcards: false,
      multiLabelWildcards: false,
      singleLabelSubdomains: false,
    }) !== DIRECT_TLS_SERVER_NAME ||
    certificate.keyUsage?.length !== 1 ||
    certificate.keyUsage[0] !== "1.3.6.1.5.5.7.3.1" ||
    !Number.isSafeInteger(validFrom) ||
    !Number.isSafeInteger(validTo) ||
    validFrom >= validTo
  )
    invalid();
  return certificate;
}

function canonicalPayload(value) {
  return {
    schemaVersion: value.schemaVersion,
    roomId: value.roomId,
    inviteId: value.inviteId,
    endpoint: { address: value.endpoint.address, port: value.endpoint.port },
    hostPublicKey: value.hostPublicKey,
    tlsCertificate: value.tlsCertificate,
    tlsSpkiSha256: value.tlsSpkiSha256,
    guestCapability: value.guestCapability,
    issuedAt: value.issuedAt,
    expiresAt: value.expiresAt,
  };
}

function checkedPayload(value) {
  recordWithKeys(value, PAYLOAD_FIELDS);
  recordWithKeys(value.endpoint, ["address", "port"]);
  if (
    value.schemaVersion !== 1 ||
    typeof value.roomId !== "string" ||
    !/^[A-Za-z0-9_-]{22}$/.test(value.roomId)
  )
    invalid();
  decode(value.inviteId, 16);
  decode(value.hostPublicKey, 44);
  decode(value.tlsSpkiSha256, 32);
  const certificate = checkedCertificate(value.tlsCertificate);
  if (fingerprint(publicSpki(certificate.publicKey)) !== value.tlsSpkiSha256)
    invalid();
  decode(value.guestCapability, 32);
  if (
    !isGlobalAddress(value.endpoint.address) ||
    canonicalAddress(value.endpoint.address) !== value.endpoint.address ||
    !Number.isInteger(value.endpoint.port) ||
    value.endpoint.port < 1 ||
    value.endpoint.port > 65535
  )
    invalid();
  if (
    ![value.issuedAt, value.expiresAt].every(
      (time) =>
        Number.isSafeInteger(time) && time >= 1 && time <= MAX_NUMERIC_DATE,
    ) ||
    value.expiresAt <= value.issuedAt ||
    value.expiresAt - value.issuedAt > MAX_DIRECT_INVITE_TTL_SECONDS ||
    certificate.validFromDate.getTime() > value.issuedAt * 1000 ||
    certificate.validToDate.getTime() < value.expiresAt * 1000
  )
    invalid();
  const copy = canonicalPayload(value);
  Object.freeze(copy.endpoint);
  return Object.freeze(copy);
}

function assertActive(payload, now) {
  const seconds = currentSeconds(now);
  if (payload.issuedAt > seconds + DIRECT_INVITE_CLOCK_SKEW_SECONDS)
    throw new DirectInvitationError("DIRECT_INVITE_NOT_YET_VALID");
  if (payload.expiresAt <= seconds)
    throw new DirectInvitationError("DIRECT_INVITE_EXPIRED");
}

function summary(payload, hostFingerprint, trust) {
  return Object.freeze({
    roomId: payload.roomId,
    inviteId: payload.inviteId,
    endpoint: payload.endpoint,
    hostFingerprint,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    trust,
  });
}

function credential(payload) {
  // Explicit native-only release point. This result is sensitive, unlike summary.
  return Object.freeze({
    roomId: payload.roomId,
    inviteId: payload.inviteId,
    guestCapability: payload.guestCapability,
    expiresAt: payload.expiresAt,
  });
}

class IssuedInvitation {
  #payload;
  #url;
  #hostFingerprint;
  constructor(token, payload, url, hostFingerprint) {
    if (token !== CONSTRUCTION_TOKEN) invalid();
    this.#payload = payload;
    this.#url = url;
    this.#hostFingerprint = hostFingerprint;
    ISSUED_INVITATIONS.add(this);
    Object.freeze(this);
  }
  getLinkForSharing() {
    return this.#url;
  }
  getCredentialForHost() {
    return credential(this.#payload);
  }
  summary() {
    return summary(this.#payload, this.#hostFingerprint, "LOCAL_HOST");
  }
  toJSON() {
    return this.summary();
  }
}

class VerifiedInvitation {
  #payload;
  #hostFingerprint;
  #trust;
  constructor(token, payload, hostFingerprint, trust) {
    if (token !== CONSTRUCTION_TOKEN) invalid();
    this.#payload = payload;
    this.#hostFingerprint = hostFingerprint;
    this.#trust = trust;
    VERIFIED_INVITATIONS.add(this);
    Object.freeze(this);
  }
  assertActive(settings = {}) {
    return guarded(() => {
      recordWithKeys(settings, [], ["now"]);
      assertActive(
        this.#payload,
        settings.now === undefined ? Date.now : settings.now,
      );
    });
  }
  getEndpoint() {
    return this.#payload.endpoint;
  }
  getTrustedCertificate() {
    // Public material only. Transport uses this per-connection CA, never a global override.
    return new X509Certificate(
      Buffer.from(this.#payload.tlsCertificate, "base64url"),
    ).toString();
  }
  summary() {
    return summary(this.#payload, this.#hostFingerprint, this.#trust);
  }
  toJSON() {
    return this.summary();
  }
  getCredentialForPeerKey(peerPublicKey, settings = {}) {
    return guarded(() => {
      recordWithKeys(settings, [], ["now"]);
      const now = settings.now === undefined ? Date.now : settings.now;
      // Transport must supply the actual peer key AFTER a successful TLS handshake.
      assertActive(this.#payload, now);
      const actual = createHash("sha256")
        .update(publicSpki(peerPublicKey))
        .digest();
      if (!timingSafeEqual(actual, decode(this.#payload.tlsSpkiSha256, 32)))
        throw new DirectInvitationError("DIRECT_PEER_KEY_MISMATCH");
      return credential(this.#payload);
    });
  }
}

class HostIdentity {
  #privateKey;
  #publicText;
  #fingerprint;
  constructor(token, privateKey) {
    if (token !== CONSTRUCTION_TOKEN) invalid();
    this.#privateKey = privateKey;
    const bytes = publicSpki(createPublicKey(privateKey));
    this.#publicText = bytes.toString("base64url");
    this.#fingerprint = fingerprint(bytes);
    Object.freeze(this);
  }
  summary() {
    return Object.freeze({ hostFingerprint: this.#fingerprint });
  }
  toJSON() {
    return this.summary();
  }
  exportPrivateKeyForStorage() {
    // Explicit main-only secret boundary. Never send this buffer through IPC or log it.
    return guarded(() =>
      this.#privateKey.export({ type: "pkcs8", format: "der" }),
    );
  }
  createP2pInvitation(options) {
    return signP2pInvitation(this.#privateKey, options);
  }
  signP2pAdmission(hash) {
    if (!Buffer.isBuffer(hash) || hash.length !== 32) invalid();
    return sign(
      null,
      Buffer.concat([Buffer.from("spectemus/admission/v1\0"), hash]),
      this.#privateKey,
    ).toString("base64url");
  }
  createInvitation(options, settings = {}) {
    return guarded(() => {
      recordWithKeys(settings, [], ["now"]);
      const now = settings.now === undefined ? Date.now : settings.now;
      recordWithKeys(
        options,
        ["roomId", "endpoint", "tlsCertificate"],
        ["lifetimeSeconds"],
      );
      recordWithKeys(options.endpoint, ["address", "port"]);
      const lifetime =
        options.lifetimeSeconds === undefined
          ? DEFAULT_DIRECT_INVITE_TTL_SECONDS
          : options.lifetimeSeconds;
      if (
        !Number.isSafeInteger(lifetime) ||
        lifetime < 1 ||
        lifetime > MAX_DIRECT_INVITE_TTL_SECONDS ||
        !isGlobalAddress(options.endpoint.address)
      )
        invalid();
      const issuedAt = currentSeconds(now);
      if (!(options.tlsCertificate instanceof X509Certificate)) invalid();
      const payload = checkedPayload({
        schemaVersion: 1,
        roomId: options.roomId,
        inviteId: randomBytes(16).toString("base64url"),
        endpoint: {
          address: canonicalAddress(options.endpoint.address),
          port: options.endpoint.port,
        },
        hostPublicKey: this.#publicText,
        tlsCertificate: options.tlsCertificate.raw.toString("base64url"),
        tlsSpkiSha256: fingerprint(
          publicSpki(options.tlsCertificate.publicKey),
        ),
        guestCapability: randomBytes(32).toString("base64url"),
        issuedAt,
        expiresAt: issuedAt + lifetime,
      });
      const input = `${ENCODED_HEADER}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
      const signature = sign(
        null,
        Buffer.from(input, "ascii"),
        this.#privateKey,
      ).toString("base64url");
      const url = `${DIRECT_INVITE_PREFIX}${input}.${signature}`;
      if (url.length > MAX_DIRECT_INVITE_LENGTH) invalid();
      return new IssuedInvitation(
        CONSTRUCTION_TOKEN,
        payload,
        url,
        this.#fingerprint,
      );
    });
  }
}

export function createDirectHostIdentity() {
  return guarded(
    () =>
      new HostIdentity(
        CONSTRUCTION_TOKEN,
        generateKeyPairSync("ed25519").privateKey,
      ),
  );
}

export function restoreDirectHostIdentity(privateKeyBytes) {
  return guarded(() => {
    if (!Buffer.isBuffer(privateKeyBytes) || privateKeyBytes.length !== 48)
      invalid();
    const key = createPrivateKey({
      key: privateKeyBytes,
      format: "der",
      type: "pkcs8",
    });
    const canonical = key.export({ type: "pkcs8", format: "der" });
    try {
      if (
        key.asymmetricKeyType !== "ed25519" ||
        !canonical.equals(privateKeyBytes)
      )
        invalid();
      return new HostIdentity(CONSTRUCTION_TOKEN, key);
    } finally {
      canonical.fill(0);
    }
  });
}

export function isVerifiedDirectInvitation(value) {
  return VERIFIED_INVITATIONS.has(value);
}

export function isIssuedDirectInvitation(value) {
  return ISSUED_INVITATIONS.has(value);
}

export function parseDirectInvitation(url, settings = {}) {
  return guarded(() => {
    recordWithKeys(settings, [], ["now", "expectedHostFingerprint"]);
    const now = settings.now === undefined ? Date.now : settings.now;
    const expectedHostFingerprint = settings.expectedHostFingerprint;
    if (
      typeof url !== "string" ||
      url.length > MAX_DIRECT_INVITE_LENGTH ||
      !url.startsWith(DIRECT_INVITE_PREFIX)
    )
      invalid();
    const parts = url.slice(DIRECT_INVITE_PREFIX.length).split(".");
    if (parts.length !== 3 || parts[0] !== ENCODED_HEADER) invalid();
    const signature = decode(parts[2], 64);
    const payloadBytes = decode(parts[1]);
    const payloadText = payloadBytes.toString("utf8");
    const payload = checkedPayload(JSON.parse(payloadText));
    if (JSON.stringify(payload) !== payloadText) invalid();
    const hostBytes = decode(payload.hostPublicKey, 44);
    const hostKey = createPublicKey({
      key: hostBytes,
      format: "der",
      type: "spki",
    });
    if (
      hostKey.asymmetricKeyType !== "ed25519" ||
      !publicSpki(hostKey).equals(hostBytes)
    )
      invalid();
    if (
      !verify(
        null,
        Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"),
        hostKey,
        signature,
      )
    )
      invalid();
    const hostFingerprint = fingerprint(hostBytes);
    if (
      expectedHostFingerprint !== undefined &&
      !timingSafeEqual(
        decode(expectedHostFingerprint, 32),
        decode(hostFingerprint, 32),
      )
    )
      throw new DirectInvitationError("DIRECT_HOST_KEY_MISMATCH");
    assertActive(payload, now);
    return new VerifiedInvitation(
      CONSTRUCTION_TOKEN,
      payload,
      hostFingerprint,
      expectedHostFingerprint === undefined
        ? "INVITATION_KEY_ONLY"
        : "KNOWN_HOST_KEY_MATCHED",
    );
  });
}
