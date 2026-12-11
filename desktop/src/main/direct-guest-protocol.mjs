export const DIRECT_REDEEM_PATH = "/api/v1/direct/invite-redemptions";
export const DIRECT_SESSION_PATH = "/api/v1/direct/session";
export const DIRECT_BODY_LIMIT = 2048;
export const DIRECT_HEADER_LIMIT = 4096;
export const DIRECT_STATUS = Object.freeze({
  DIRECT_PROTOCOL_INVALID: 400,
  DIRECT_SESSION_UNAVAILABLE: 401,
  DIRECT_INVITE_UNAVAILABLE: 404,
  DIRECT_ROOM_FULL: 409,
  DIRECT_ACCESS_LIMIT: 409,
  DIRECT_ROOM_UNAVAILABLE: 410,
  DIRECT_RATE_LIMITED: 429,
  DIRECT_TRANSPORT_FAILED: 500,
});
export class DirectTransportError extends Error {
  constructor(code = "DIRECT_TRANSPORT_FAILED") {
    super("Запрос прямого доступа отклонён.");
    this.name = "DirectTransportError";
    this.code = Object.hasOwn(DIRECT_STATUS, code)
      ? code
      : "DIRECT_TRANSPORT_FAILED";
  }
}
export function exact(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(
      (key) =>
        Object.hasOwn(value, key) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"),
    )
  );
}
export function opaque(value, size) {
  return (
    typeof value === "string" &&
    value.length === Math.ceil((size * 4) / 3) &&
    /^[A-Za-z0-9_-]+$/.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value
  );
}
const id = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{22}$/.test(value);
const timestamp = (value) =>
  Number.isSafeInteger(value) && value >= 1 && value <= 253402300799;
export function validRedeem(value) {
  if (
    !exact(value, ["schemaVersion", "credential"]) ||
    value.schemaVersion !== 1
  )
    return false;
  const c = value.credential;
  return (
    exact(c, ["roomId", "inviteId", "guestCapability", "expiresAt"]) &&
    id(c.roomId) &&
    opaque(c.inviteId, 16) &&
    opaque(c.guestCapability, 32) &&
    timestamp(c.expiresAt)
  );
}
export function validSession(value, grant = false) {
  if (
    !exact(
      value,
      grant
        ? ["schemaVersion", "member", "bearer"]
        : ["schemaVersion", "member"],
    ) ||
    value.schemaVersion !== 1
  )
    return false;
  const m = value.member;
  return (
    exact(m, ["roomId", "memberId", "role", "expiresAt"]) &&
    id(m.roomId) &&
    opaque(m.memberId, 16) &&
    m.role === "GUEST" &&
    timestamp(m.expiresAt) &&
    (!grant || opaque(value.bearer, 32))
  );
}
export function validProblem(value, status) {
  return (
    exact(value, [
      "type",
      "title",
      "status",
      "code",
      "correlationId",
      "retryable",
    ]) &&
    value.type === "about:blank" &&
    value.title === "Запрос прямого доступа отклонён." &&
    value.status === status &&
    DIRECT_STATUS[value.code] === status &&
    value.retryable === false &&
    typeof value.correlationId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value.correlationId,
    )
  );
}
export function destroyDirectSocket(socket) {
  try {
    socket.destroy();
  } catch {
    /* Cleanup must continue for other peers. */
  }
}
