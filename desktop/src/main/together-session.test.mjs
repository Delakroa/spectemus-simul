import test from "node:test";
import assert from "node:assert/strict";
import { createDirectHostIdentity } from "./direct-invite.mjs";
import { createTogetherSession } from "./together-session.mjs";
import { previewDiagnostics } from "../preview/diagnostics.mjs";

function setup(t, loadIdentity = createDirectHostIdentity) {
  const wires = [],
    states = [];
  let link;
  const room = createTogetherSession({
    loadIdentity,
    stats: previewDiagnostics(),
    connect(opts) {
      wires.push(opts);
      return {
        decide() {},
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

test("legacy and expired signed invitations stop before discovery", async (t) => {
  const { invoke, last, wires } = setup(t);
  const identity = createDirectHostIdentity();
  for (const phase of ["incompatible", "expired"]) {
    const issuedAt =
      Math.floor(Date.now() / 1000) - (phase === "expired" ? 1000 : 0);
    const link = identity.createP2pInvitation({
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
  const pending = host.invoke("sendPart", id, grant, 0, Uint8Array.of(42));
  h.onClose("LINK_LOST");
  assert.deepEqual(await pending, { recovering: true });
  assert.equal(host.last().connection.phase, "RECOVERING");
  assert(!h.permit());
  await host.invoke("leave", id);
  assert.equal(
    await host.invoke("sendPart", id, grant, 0, Uint8Array.of(42)),
    false,
  );
});
