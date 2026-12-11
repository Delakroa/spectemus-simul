import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import { createTestCertificate } from "../test-support/direct-certificates.mjs";
import { createDirectHostIdentity } from "./direct-invite.mjs";
import {
  createDirectGuestAuthority,
  DirectAccessError,
  MAX_DIRECT_INVITATIONS,
  MAX_DIRECT_MEMBERS,
} from "./direct-guest-authority.mjs";

const { certificate } = await createTestCertificate();
const NOW = Math.floor(Date.now() / 1000) * 1000;
const opaque = (size = 16) => randomBytes(size).toString("base64url");
function fixture(overrides = {}) {
  let time = NOW;
  const now = () => time;
  const identity = createDirectHostIdentity();
  const options = {
    roomId: opaque(),
    hostFingerprint: identity.summary().hostFingerprint,
    expiresAt: NOW / 1000 + 3600,
    now,
    ...overrides,
  };
  const authority = createDirectGuestAuthority(options);
  const issue = (changes = {}, settings = { now }, issuer = identity) =>
    issuer.createInvitation(
      {
        roomId: options.roomId,
        endpoint: { address: "1.1.1.1", port: 9443 },
        tlsCertificate: certificate,
        ...changes,
      },
      settings,
    );
  const invitation = () => {
    const issued = issue();
    authority.registerInvitation(issued);
    return issued;
  };
  const redeem = () => authority.redeem(invitation().getCredentialForHost());
  return {
    authority,
    options,
    issue,
    invitation,
    redeem,
    setTime: (value) => {
      time = value;
    },
  };
}
function rejects(action, code) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof DirectAccessError);
    assert.equal(error.code, code);
    return true;
  });
}
const inviteRejected = (action) => rejects(action, "DIRECT_INVITE_UNAVAILABLE");
const sessionRejected = (action) =>
  rejects(action, "DIRECT_SESSION_UNAVAILABLE");

test("registered host invitation gives immutable GUEST-only access", () => {
  const f = fixture();
  const grant = f.redeem();
  const member = f.authority.authorize(grant.getBearerForNativeTransport());
  assert.deepEqual(member, grant.summary());
  assert.equal(member.roomId, f.options.roomId);
  assert.equal(member.role, "GUEST");
  assert.equal(member.expiresAt, f.options.expiresAt);
  assert.ok(Object.isFrozen(grant));
  assert.ok(Object.isFrozen(member));
  assert.equal(f.authority.summary().activeGuests, 1);
});

test("plain DTO, copied and foreign-host issued invitations cannot register", () => {
  const f = fixture();
  const issued = f.issue();
  for (const value of [
    null,
    {},
    issued.summary(),
    { ...issued },
    Object.create(issued),
  ]) {
    rejects(
      () => f.authority.registerInvitation(value),
      "DIRECT_ACCESS_INVALID_INPUT",
    );
  }
  inviteRejected(() =>
    f.authority.registerInvitation(
      f.issue({}, undefined, createDirectHostIdentity()),
    ),
  );
  inviteRejected(() =>
    f.authority.registerInvitation(f.issue({ roomId: opaque() })),
  );
});

test("registration rejects expired, too long and future-issued invitations", () => {
  const f = fixture({ expiresAt: NOW / 1000 + 600 });
  inviteRejected(() =>
    f.authority.registerInvitation(f.issue({ lifetimeSeconds: 601 })),
  );
  inviteRejected(() =>
    f.authority.registerInvitation(
      f.issue({ lifetimeSeconds: 1 }, { now: () => NOW - 1000 }),
    ),
  );
  inviteRejected(() =>
    f.authority.registerInvitation(
      f.issue({ lifetimeSeconds: 10 }, { now: () => NOW + 31_000 }),
    ),
  );
  f.authority.registerInvitation(
    f.issue({ lifetimeSeconds: 10 }, { now: () => NOW + 30_000 }),
  );
});

test("unregistered invitation and each tampered credential field fail without consuming", () => {
  const f = fixture();
  const issued = f.issue();
  const credential = issued.getCredentialForHost();
  inviteRejected(() => f.authority.redeem(credential));
  f.authority.registerInvitation(issued);
  for (const changes of [
    { roomId: opaque() },
    { inviteId: opaque() },
    { guestCapability: opaque(32) },
    { expiresAt: credential.expiresAt + 1 },
    { expiresAt: String(credential.expiresAt) },
    { role: "HOST" },
    { owner: true },
    { guestCapability: credential.guestCapability + "=" },
  ])
    inviteRejected(() => f.authority.redeem({ ...credential, ...changes }));
  assert.equal(f.authority.redeem(credential).summary().role, "GUEST");
});

test("malformed, oversized, accessor and symbol inputs fail closed without invoking getters", () => {
  const f = fixture();
  const credential = f.invitation().getCredentialForHost();
  let invoked = false;
  const accessor = {
    ...credential,
    get guestCapability() {
      invoked = true;
      throw new Error("private-path-secret");
    },
  };
  for (const value of [
    null,
    [],
    "secret",
    Object.create(credential),
    {},
    accessor,
    { ...credential, guestCapability: "x".repeat(100_000) },
    { ...credential, [Symbol("role")]: "HOST" },
  ]) {
    inviteRejected(() => f.authority.redeem(value));
  }
  assert.equal(invoked, false);
  assert.equal(f.authority.summary().activeGuests, 0);
  f.authority.redeem(credential);
});

test("single-use redemption is atomic for concurrently scheduled callers", async () => {
  const f = fixture();
  const issued = f.invitation();
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, () =>
      Promise.resolve().then(() =>
        f.authority.redeem(issued.getCredentialForHost()),
      ),
    ),
  );
  assert.equal(
    results.filter((value) => value.status === "fulfilled").length,
    1,
  );
  for (const result of results.filter((value) => value.status === "rejected"))
    assert.equal(result.reason.code, "DIRECT_INVITE_UNAVAILABLE");
  f.authority.registerInvitation(issued);
  inviteRejected(() => f.authority.redeem(issued.getCredentialForHost()));
});

test("full room does not consume invitation; revoked guest frees a place", () => {
  const f = fixture();
  const guests = [f.redeem(), f.redeem(), f.redeem()];
  const credential = f.invitation().getCredentialForHost();
  rejects(() => f.authority.redeem(credential), "DIRECT_ROOM_FULL");
  f.authority.revokeMember(guests[0].summary().memberId);
  f.authority.redeem(credential);
  assert.equal(f.authority.summary().activeGuests, 3);
});

test("configured guest limit is enforced", () => {
  const f = fixture({ guestLimit: 1 });
  f.redeem();
  rejects(() => f.redeem(), "DIRECT_ROOM_FULL");
});

test("invite expiry is exact; an existing session lasts until room expiry", () => {
  const f = fixture();
  const grant = f.redeem();
  const issued = f.invitation();
  f.setTime(issued.summary().expiresAt * 1000);
  inviteRejected(() => f.authority.redeem(issued.getCredentialForHost()));
  assert.deepEqual(
    f.authority.authorize(grant.getBearerForNativeTransport()),
    grant.summary(),
  );
  f.setTime(f.options.expiresAt * 1000);
  rejects(
    () => f.authority.authorize(grant.getBearerForNativeTransport()),
    "DIRECT_ROOM_UNAVAILABLE",
  );
  assert.equal(f.authority.summary().activeGuests, 0);
});

test("clock rollback cannot revive expired invite or room", () => {
  const f = fixture();
  const issued = f.invitation();
  const grant = f.redeem();
  f.setTime(issued.summary().expiresAt * 1000);
  inviteRejected(() => f.authority.redeem(issued.getCredentialForHost()));
  f.setTime(NOW);
  inviteRejected(() => f.authority.redeem(issued.getCredentialForHost()));
  f.setTime(f.options.expiresAt * 1000);
  assert.equal(f.authority.summary().closed, true);
  f.setTime(NOW);
  rejects(
    () => f.authority.authorize(grant.getBearerForNativeTransport()),
    "DIRECT_ROOM_UNAVAILABLE",
  );
});

test("member revoke blocks access immediately and returns IDs again for disconnect retry", () => {
  const f = fixture();
  const guest = f.redeem();
  const other = f.redeem();
  for (let i = 0; i < 2; i++) {
    const affected = f.authority.revokeMember(guest.summary().memberId);
    assert.deepEqual(affected, [guest.summary().memberId]);
    assert.ok(Object.isFrozen(affected));
    sessionRejected(() =>
      f.authority.authorize(guest.getBearerForNativeTransport()),
    );
  }
  f.authority.authorize(other.getBearerForNativeTransport());
  assert.deepEqual(f.authority.revokeMember(opaque()), []);
});

test("invitation revoke before redemption cannot be undone by re-registering", () => {
  const f = fixture();
  const issued = f.invitation();
  assert.deepEqual(f.authority.revokeInvitation(issued.summary().inviteId), []);
  f.authority.registerInvitation(issued);
  inviteRejected(() => f.authority.redeem(issued.getCredentialForHost()));
});

test("invitation revoke after redemption invalidates session and supports disconnect retry", () => {
  const f = fixture();
  const issued = f.invitation();
  const grant = f.authority.redeem(issued.getCredentialForHost());
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(f.authority.revokeInvitation(issued.summary().inviteId), [
      grant.summary().memberId,
    ]);
    sessionRejected(() =>
      f.authority.authorize(grant.getBearerForNativeTransport()),
    );
  }
});

test("close is terminal, repeatable and clears active guest count", () => {
  const f = fixture();
  const issued = f.invitation();
  const grant = f.redeem();
  for (let i = 0; i < 2; i++)
    assert.deepEqual(f.authority.close(), [grant.summary().memberId]);
  assert.deepEqual(f.authority.summary(), {
    roomId: f.options.roomId,
    expiresAt: f.options.expiresAt,
    closed: true,
    activeGuests: 0,
  });
  for (const action of [
    () => f.authority.registerInvitation(issued),
    () => f.authority.redeem(issued.getCredentialForHost()),
    () => f.authority.authorize(grant.getBearerForNativeTransport()),
  ])
    rejects(action, "DIRECT_ROOM_UNAVAILABLE");
});

test("session bearer cannot cross authority restart or room boundary", () => {
  const f = fixture();
  const bearer = f.redeem().getBearerForNativeTransport();
  sessionRejected(() =>
    createDirectGuestAuthority(f.options).authorize(bearer),
  );
  sessionRejected(() => fixture().authority.authorize(bearer));
  for (const invalid of [
    null,
    {},
    opaque(),
    opaque(32),
    bearer + "=",
    "x".repeat(100_000),
  ])
    sessionRejected(() => f.authority.authorize(invalid));
});

test("invite capability and session bearer are separate credential domains", () => {
  const f = fixture();
  const credential = f.invitation().getCredentialForHost();
  sessionRejected(() => f.authority.authorize(credential.guestCapability));
  const grant = f.authority.redeem(credential);
  const fresh = f.invitation().getCredentialForHost();
  inviteRejected(() =>
    f.authority.redeem({
      ...fresh,
      guestCapability: grant.getBearerForNativeTransport(),
    }),
  );
});

test("secrets never appear in JSON, inspect or structuredClone", () => {
  const f = fixture();
  const issued = f.invitation();
  const grant = f.authority.redeem(issued.getCredentialForHost());
  const secrets = [
    issued.getCredentialForHost().guestCapability,
    grant.getBearerForNativeTransport(),
  ];
  for (const value of [f.authority, grant]) {
    const printed =
      JSON.stringify(value) +
      inspect(value, { showHidden: true }) +
      JSON.stringify(structuredClone(value));
    for (const secret of secrets) assert.equal(printed.includes(secret), false);
  }
});

test("retained invitations are bounded including revoked entries", () => {
  const f = fixture();
  for (let i = 0; i < MAX_DIRECT_INVITATIONS; i++) {
    const issued = f.invitation();
    f.authority.revokeInvitation(issued.summary().inviteId);
  }
  rejects(() => f.invitation(), "DIRECT_ACCESS_LIMIT");
});

test("session churn stays bounded by the single-use invitation budget", () => {
  const f = fixture();
  assert.ok(MAX_DIRECT_INVITATIONS <= MAX_DIRECT_MEMBERS);
  for (let i = 0; i < MAX_DIRECT_INVITATIONS; i++) {
    const grant = f.redeem();
    f.authority.revokeMember(grant.summary().memberId);
  }
  assert.equal(f.authority.summary().activeGuests, 0);
  rejects(() => f.redeem(), "DIRECT_ACCESS_LIMIT");
});

test("invalid configuration, clock and owner IDs fail with safe errors", () => {
  const f = fixture();
  for (const changes of [
    { roomId: "invalid" },
    { hostFingerprint: "invalid" },
    { role: "HOST" },
    { expiresAt: NOW / 1000 },
    { expiresAt: NOW / 1000 + 14401 },
    { guestLimit: 0 },
    { guestLimit: 4 },
    { guestLimit: 1.5 },
    { now: null },
    { now: () => NaN },
    {
      now: () => {
        throw new Error("private-secret");
      },
    },
  ])
    rejects(
      () => createDirectGuestAuthority({ ...f.options, ...changes }),
      "DIRECT_ACCESS_INVALID_INPUT",
    );
  for (const method of ["revokeMember", "revokeInvitation"])
    rejects(
      () => f.authority[method]("invalid"),
      "DIRECT_ACCESS_INVALID_INPUT",
    );
  f.setTime(NaN);
  rejects(() => f.authority.summary(), "DIRECT_ACCESS_INVALID_INPUT");
  assert.equal(
    new DirectAccessError("private-secret").message.includes("private-secret"),
    false,
  );
});
