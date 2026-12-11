import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  DIRECT_INVITE_CLOCK_SKEW_SECONDS,
  isIssuedDirectInvitation,
} from "./direct-invite.mjs";

export const MAX_DIRECT_INVITATIONS = 64;
export const MAX_DIRECT_MEMBERS = 64;
const TOKEN = Symbol("native guest grant");
const MESSAGES = Object.freeze({
  DIRECT_ACCESS_INVALID_INPUT: "Параметры доступа недействительны.",
  DIRECT_INVITE_UNAVAILABLE:
    "Приглашение недоступно. Попросите хоста отправить новую ссылку.",
  DIRECT_SESSION_UNAVAILABLE: "Гостевая сессия недоступна.",
  DIRECT_ROOM_FULL: "В комнате нет свободных мест.",
  DIRECT_ROOM_UNAVAILABLE: "Комната закрыта или срок её действия истёк.",
  DIRECT_ACCESS_LIMIT: "Достигнут лимит приглашений или сессий этой комнаты.",
});
export class DirectAccessError extends Error {
  constructor(code = "DIRECT_ACCESS_INVALID_INPUT") {
    const safe = Object.hasOwn(MESSAGES, code)
      ? code
      : "DIRECT_ACCESS_INVALID_INPUT";
    super(MESSAGES[safe]);
    this.name = "DirectAccessError";
    this.code = safe;
  }
}
const fail = (code) => {
  throw new DirectAccessError(code);
};
function safe(action) {
  try {
    return action();
  } catch (error) {
    let code;
    try {
      if (error instanceof DirectAccessError) code = error.code;
    } catch {
      /* Even a thrown proxy must not leak its original error. */
    }
    throw new DirectAccessError(code);
  }
}
function record(value, fields, optional = []) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    fields.some((key) => !Object.hasOwn(value, key)) ||
    Reflect.ownKeys(value).some(
      (key) =>
        (!fields.includes(key) && !optional.includes(key)) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"),
    )
  )
    fail();
}
function encoded(value, size) {
  if (
    typeof value !== "string" ||
    value.length !== Math.ceil((size * 4) / 3) ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  )
    fail();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== size || bytes.toString("base64url") !== value) fail();
}
function seconds(now) {
  const time = now();
  if (!Number.isSafeInteger(time) || time < 1000 || time > 253402300799000)
    fail();
  return Math.floor(time / 1000);
}
class GuestGrant {
  #bearer;
  #summary;
  constructor(token, bearer, summary) {
    if (token !== TOKEN) fail();
    this.#bearer = bearer;
    this.#summary = summary;
    Object.freeze(this);
  }
  getBearerForNativeTransport() {
    return this.#bearer;
  }
  summary() {
    return this.#summary;
  }
  toJSON() {
    return this.summary();
  }
}
class GuestAuthority {
  #roomId;
  #host;
  #expiresAt;
  #limit;
  #now;
  #pepper = randomBytes(32);
  #invites = new Map();
  #sessions = new Map();
  #closed = false;
  #lastTime = 0;
  constructor(options) {
    this.#roomId = options.roomId;
    this.#host = options.hostFingerprint;
    this.#expiresAt = options.expiresAt;
    this.#limit = options.guestLimit ?? 3;
    this.#now = options.now ?? Date.now;
    Object.freeze(this);
  }
  #current() {
    // A wall-clock correction must not revive expired access.
    this.#lastTime = Math.max(this.#lastTime, seconds(this.#now));
    return this.#lastTime;
  }
  #active() {
    const current = this.#current();
    if (this.#closed || current >= this.#expiresAt)
      fail("DIRECT_ROOM_UNAVAILABLE");
    return current;
  }
  #mac(kind, id, secret) {
    return createHmac("sha256", this.#pepper)
      .update(`${kind}\0${this.#roomId}\0${id}\0${secret}`, "utf8")
      .digest();
  }
  #summary(member) {
    return Object.freeze({
      roomId: this.#roomId,
      memberId: member.memberId,
      role: "GUEST",
      expiresAt: this.#expiresAt,
    });
  }
  summary() {
    return safe(() => {
      const closed = this.#closed || this.#current() >= this.#expiresAt;
      return Object.freeze({
        roomId: this.#roomId,
        expiresAt: this.#expiresAt,
        closed,
        activeGuests: [...this.#sessions.values()].filter(
          (member) => !member.revoked && !closed,
        ).length,
      });
    });
  }
  toJSON() {
    return this.summary();
  }
  registerInvitation(issued) {
    return safe(() => {
      const current = this.#active();
      if (!isIssuedDirectInvitation(issued)) fail();
      const summary = issued.summary();
      const credential = issued.getCredentialForHost();
      if (
        summary.hostFingerprint !== this.#host ||
        credential.roomId !== this.#roomId ||
        summary.issuedAt > current + DIRECT_INVITE_CLOCK_SKEW_SECONDS ||
        credential.expiresAt <= current ||
        credential.expiresAt > this.#expiresAt
      )
        fail("DIRECT_INVITE_UNAVAILABLE");
      if (this.#invites.has(credential.inviteId)) return; // Never revive a consumed or revoked invitation.
      if (this.#invites.size >= MAX_DIRECT_INVITATIONS)
        fail("DIRECT_ACCESS_LIMIT");
      this.#invites.set(credential.inviteId, {
        mac: this.#mac(
          "invite",
          credential.inviteId,
          credential.guestCapability,
        ),
        expiresAt: credential.expiresAt,
        consumed: false,
        revoked: false,
      });
    });
  }
  redeem(credential) {
    return safe(() => {
      const current = this.#active();
      try {
        record(credential, [
          "roomId",
          "inviteId",
          "guestCapability",
          "expiresAt",
        ]);
        encoded(credential.inviteId, 16);
        encoded(credential.guestCapability, 32);
      } catch {
        fail("DIRECT_INVITE_UNAVAILABLE");
      }
      const invitation = this.#invites.get(credential.inviteId);
      const candidate = this.#mac(
        "invite",
        credential.inviteId,
        credential.guestCapability,
      );
      if (
        credential.roomId !== this.#roomId ||
        !invitation ||
        !timingSafeEqual(invitation.mac, candidate) ||
        invitation.revoked ||
        invitation.consumed ||
        invitation.expiresAt !== credential.expiresAt ||
        invitation.expiresAt <= current
      )
        fail("DIRECT_INVITE_UNAVAILABLE");
      if (
        [...this.#sessions.values()].filter((member) => !member.revoked)
          .length >= this.#limit
      )
        fail("DIRECT_ROOM_FULL");
      if (this.#sessions.size >= MAX_DIRECT_MEMBERS)
        fail("DIRECT_ACCESS_LIMIT");
      const bearer = randomBytes(32).toString("base64url");
      const memberId = randomBytes(16).toString("base64url");
      const member = {
        memberId,
        inviteId: credential.inviteId,
        revoked: false,
      };
      this.#sessions.set(
        this.#mac("session", "", bearer).toString("hex"),
        member,
      );
      invitation.consumed = true;
      return new GuestGrant(TOKEN, bearer, this.#summary(member));
    });
  }
  authorize(bearer) {
    return safe(() => {
      this.#active();
      try {
        encoded(bearer, 32);
      } catch {
        fail("DIRECT_SESSION_UNAVAILABLE");
      }
      const member = this.#sessions.get(
        this.#mac("session", "", bearer).toString("hex"),
      );
      if (!member || member.revoked) fail("DIRECT_SESSION_UNAVAILABLE");
      return this.#summary(member);
    });
  }
  revokeMember(id) {
    return safe(() => {
      encoded(id, 16);
      for (const member of this.#sessions.values())
        if (member.memberId === id) {
          member.revoked = true;
          return Object.freeze([id]);
        }
      return Object.freeze([]);
    });
  }
  revokeInvitation(id) {
    return safe(() => {
      encoded(id, 16);
      const invitation = this.#invites.get(id);
      if (invitation) invitation.revoked = true;
      const affected = [];
      for (const member of this.#sessions.values())
        if (member.inviteId === id) {
          member.revoked = true;
          affected.push(member.memberId);
        }
      return Object.freeze(affected);
    });
  }
  close() {
    this.#closed = true;
    for (const member of this.#sessions.values()) member.revoked = true;
    return Object.freeze(
      [...this.#sessions.values()].map((member) => member.memberId),
    );
  }
}
export function createDirectGuestAuthority(options) {
  return safe(() => {
    record(
      options,
      ["roomId", "hostFingerprint", "expiresAt"],
      ["guestLimit", "now"],
    );
    if (
      typeof options.roomId !== "string" ||
      !/^[A-Za-z0-9_-]{22}$/.test(options.roomId)
    )
      fail();
    encoded(options.hostFingerprint, 32);
    const now = options.now === undefined ? Date.now : options.now;
    if (typeof now !== "function") fail();
    const current = seconds(now);
    if (
      !Number.isSafeInteger(options.expiresAt) ||
      options.expiresAt <= current ||
      options.expiresAt > current + 14400
    )
      fail();
    const limit = options.guestLimit === undefined ? 3 : options.guestLimit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 3) fail();
    return new GuestAuthority({ ...options, now, guestLimit: limit });
  });
}
