import test from "node:test";
import assert from "node:assert/strict";
import { createDirectHostIdentity } from "./direct-invite.mjs";
import { createTogetherSession } from "./together-session.mjs";
import { previewDiagnostics } from "../preview/diagnostics.mjs";

function setup(t, loadIdentity = createDirectHostIdentity) {
  const wires = [],
    states = [],
    received = [];
  let link;
  const room = createTogetherSession({
    loadIdentity,
    stats: previewDiagnostics(),
    conversation(...values) {
      received.push(values);
    },
    connect(opts) {
      wires.push(opts);
      return {
        decide() {},
        converse(kind, value) {
          return opts.testSend?.(kind, value) ?? false;
        },
        enableMedia() {},
        post() {},
        close() {
          opts.onClose("CLOSED");
        },
      };
    },
    writeClipboard(value) {
      link = value;
    },
    send(s) {
      states.push(s);
    },
  });
  t.after(room.leave);
  return {
    wires,
    received,
    room,
    invoke: room.invoke,
    link: () => link,
    last: () => states.at(-1),
  };
}

test("single window starts exactly one search, invalidates a replaced link and ignores stale actions", async (t) => {
  const { invoke, last, wires } = setup(t);
  assert.equal(await invoke("create", 0, "", true), false);
  assert.equal(await invoke("create", 0, "Host", true), true);
  const { id, inviteId } = last();
  assert.equal(last().connection.phase, "SEARCHING");
  assert.equal(wires[0].config.waitForInvite, true);
  assert.equal(await invoke("join", 0, "any", "Guest", false), false);
  await invoke("retry", id);
  assert.equal(wires.length, 1);
  await invoke("renew", id, inviteId);
  assert.equal(wires.length, 2);
  assert.notEqual(last().inviteId, inviteId);
  assert.equal(await invoke("copy", id, inviteId), false);
  assert.equal(await invoke("renew", id, inviteId), false);
  wires[0].onClose("DENIED");
  assert.equal(last().connection.phase, "SEARCHING");
  wires[1].onClose("NO_PATH");
  assert.equal(last().connection.phase, "NO_PATH");
  await invoke("retry", id);
  assert.equal(wires.length, 3);
  await invoke("leave", id);
  assert(!wires[2].lease.active());
  await invoke("create", 0, "Новый хост", false);
  assert.equal(await invoke("leave", id), false);
  assert.equal(await invoke("sendPart", id, "old", 0, new Uint8Array()), false);
  assert.equal(last().connection.phase, "SEARCHING");
});

test("guest only contacts discovery after local review; role cannot be elevated", async (t) => {
  const { invoke, last, wires, link } = setup(t);
  await invoke("create", 0, "Host", false);
  assert(await invoke("copy", last().id, last().inviteId));
  await invoke("leave", last().id);
  await invoke("join", 0, "invalid", "Guest", false);
  assert.equal(last().phase, "invalid");
  await invoke("leave", last().id);
  await invoke("join", 0, link(), "Guest", false);
  const { id, reviewId } = last();
  assert.equal(last().phase, "review");
  assert(!JSON.stringify(last()).includes(link()));
  assert.equal(await invoke("copy", id, undefined), false);
  assert.equal(await invoke("decide", id, reviewId, true), false);
  await invoke("confirm", id, "wrong");
  assert.equal(wires.length, 1);
  await invoke("confirm", id, reviewId);
  assert.equal(wires.length, 2);
  assert.equal(wires[1].config.role, "guest");
});

test("a fresh attempt before admission reuses the lease, not the socket or permissions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = setup(t),
    guest = setup(t);
  await host.invoke("create", 0, "Host", true);
  await host.invoke("copy", host.last().id, host.last().inviteId);
  await guest.invoke("join", 0, host.link(), "Guest", true);
  await guest.invoke("confirm", guest.last().id, guest.last().reviewId);
  for (const x of [host, guest]) {
    const old = x.wires[0];
    assert(old.config.firstContactRetry && old.authorizePath("original"));
    old.onClose("NO_DIRECT_PATH");
    assert(x.last().connection.retrying);
    t.mock.timers.tick(750);
    const next = x.wires[1];
    assert.equal(next.lease, old.lease);
    assert.equal(next.config.roomId, old.config.roomId);
    assert.equal(next.config.firstContactRetry, true);
    assert(!next.authorizePath("different"));
    assert(next.authorizePath("original"));
    assert(!old.permit() && !next.permit());
    old.onClose("LINK_LOST");
    assert.equal(x.last().connection.phase, "SEARCHING");
    next.onClose("NO_DIRECT_PATH");
    t.mock.timers.tick(2000);
    assert.equal(x.wires.length, 2);
    assert.equal(x.last().connection.phase, "NO_DIRECT_PATH");
  }
});

test("no auto retry when disabled, rejected, already bound or cancelled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["disabled", "denied", "bound", "cancel", "renew"]) {
    const x = setup(t);
    await x.invoke("create", 0, "Host", mode !== "disabled");
    const old = x.wires[0];
    if (mode === "bound")
      old.exchange({
        kind: "bind",
        binding: "ab".repeat(32) + "cd".repeat(32),
      });
    old.onClose(mode === "denied" ? "DENIED" : "NO_DIRECT_PATH");
    if (mode === "cancel") await x.invoke("leave", x.last().id);
    if (mode === "renew")
      await x.invoke("renew", x.last().id, x.last().inviteId);
    t.mock.timers.tick(2000);
    assert.equal(x.wires.length, mode === "renew" ? 2 : 1, mode);
    assert(!old.lease.active());
  }
});

test("legacy and expired signed invitations stop before discovery", async (t) => {
  const { invoke, last, wires } = setup(t);
  const identity = createDirectHostIdentity();
  for (const [phase, version] of [
    ["incompatible"],
    ["incompatible", 4],
    ["incompatible", 5],
    ["incompatible", 6],
    ["expired", 7],
  ]) {
    const issuedAt =
      Math.floor(Date.now() / 1000) - (phase === "expired" ? 1000 : 0);
    const link = identity.createP2pInvitation({
      mediaVersion: version,
      roomId: Buffer.alloc(16, 1).toString("base64url"),
      issuedAt,
      expiresAt: issuedAt + 600,
    });
    await invoke("join", 0, link, "Guest", true);
    assert.equal(last().phase, phase);
    assert(!last().reviewId);
    await invoke("leave", last().id);
  }
  assert.equal(wires.length, 0);
});

test("abandoning a pending identity load never opens a wire for the next screen", async (t) => {
  const identity = Promise.withResolvers();
  const { invoke, last, wires } = setup(t, () => identity.promise);
  const pending = invoke("create", 0, "Host", true);
  await invoke("leave", last().id);
  await invoke("join", 0, "invalid", "Guest", false);
  identity.resolve(createDirectHostIdentity());
  await pending;
  assert.equal(last().role, "guest");
  assert.equal(wires.length, 0);
});

test("route change cancels a pending send with a pause, not an ACK or a failed movie", async (t) => {
  const host = setup(t),
    guest = setup(t);
  await host.invoke("create", 0, "Host", true);
  const { id, inviteId } = host.last();
  await host.invoke("copy", id, inviteId);
  await guest.invoke("join", 0, host.link(), "Guest", true);
  await guest.invoke("confirm", guest.last().id, guest.last().reviewId);
  const h = host.wires[0],
    g = guest.wires[0];
  const bind = { kind: "bind", binding: "ab".repeat(32) + "cd".repeat(32) };
  const frame = (w, data) => w.exchange({ kind: "frame", data });
  g.exchange(bind);
  frame(h, frame(g, h.exchange(bind)));
  await host.invoke("decide", id, host.last().connection.requestId, true);
  frame(h, frame(g, h.exchange({ kind: "decision" })));
  const grant = host.last().connection.mediaId;
  assert(grant && h.permit());
  const socialId = host.last().socialId;
  assert.ok(socialId && host.room.admitted(id, socialId));
  assert.equal(
    await host.invoke("voice", id, grant, new Uint8Array(2048)),
    false,
  );
  h.onConversation("chat", "first");
  const ack = Promise.withResolvers();
  let called = false;
  h.testSend = () => {
    called = true;
    return ack.promise;
  };
  const message = host.invoke("chat", id, socialId, "outgoing");
  assert(called);
  const pending = host.invoke("sendPart", id, grant, 0, Uint8Array.of(42));
  const pending2 = host.invoke("sendPart", id, grant, 1, Uint8Array.of(43));
  h.onClose("LINK_LOST");
  assert.deepEqual(await pending2, { recovering: true });
  ack.resolve(true);
  assert.equal(await message, false);
  assert.equal(host.room.admitted(id, socialId), false);
  h.onConversation("chat", "stale");
  assert.deepEqual(host.received, [[socialId, "chat", "first"]]);
  assert.deepEqual(await pending, { recovering: true });
  assert.equal(host.last().connection.phase, "RECOVERING");
  assert(!h.permit());
  await host.invoke("leave", id);
  assert.equal(
    await host.invoke("sendPart", id, grant, 0, Uint8Array.of(42)),
    false,
  );
});
