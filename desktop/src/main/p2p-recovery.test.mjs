import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createGuestEntry, createHostEntry } from "./p2p-entry.mjs";
import { createDirectHostIdentity } from "./direct-invite.mjs";
import { createProbeAccess } from "./p2p-access.mjs";
import { createViewingLease } from "./p2p-viewing-lease.mjs";
import { createVideoGate, createVideoBudget } from "./p2p-video-gate.mjs";
import { MAX_PAYLOAD, WINDOW_BYTES } from "./p2p-video-packet.mjs";
const fresh = () => randomBytes(64).toString("hex");

async function setup(t, auto = true, together = false) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const wires = { host: [], guest: [] },
    states = [];
  let link;
  const connect = (options) => {
    const wire = {
      ...options,
      frames: [],
      post(bytes) {
        this.frames.push(bytes);
      },
      enableMedia() {
        this.enabled = true;
      },
      decide() {},
      close() {
        this.closed = true;
      },
    };
    wires[options.config.role].push(wire);
    return wire;
  };
  const publish = (state) => states.push(state);
  const host = createHostEntry({
    together,
    publish,
    connect,
    loadIdentity: createDirectHostIdentity,
    writeClipboard: (text) => (link = text),
  });
  const guest = createGuestEntry({ together, publish, connect, deliver() {} });
  t.after(() => {
    host.dispose();
    guest.dispose();
  });
  await host.start();
  const { inviteId } = host.snapshot();
  host.copy(inviteId);
  guest.preview(link, "Гость");
  guest.confirm(guest.snapshot().reviewId, auto);
  host.wait(inviteId, auto);
  const pair = () => [wires.host.at(-1), wires.guest.at(-1)];
  const bind = (wire, binding) => wire.exchange({ kind: "bind", binding });
  const frame = (wire, data) => wire.exchange({ kind: "frame", data });
  function admit(initial = false) {
    const [h, g] = pair(),
      binding = fresh();
    bind(g, binding);
    const request = frame(g, bind(h, binding));
    let decision = frame(h, request);
    if (initial) {
      host.decide(host.snapshot().connection.requestId, true);
      decision = h.exchange({ kind: "decision" });
    }
    assert(!h.enabled && !g.enabled);
    const receipt = frame(g, decision);
    assert(!h.enabled);
    frame(h, receipt);
    assert(h.permit() && g.permit());
    return { binding, request, decision, receipt };
  }
  const send = async (seq = 0, displayed = 0) => {
    const [h, g] = pair();
    const pending = host.sendPart(
      host.snapshot().connection.mediaId,
      seq,
      Uint8Array.of(42),
    );
    assert(g.receive(h.frames.shift()));
    assert(guest.appended(guest.snapshot().connection.mediaId, seq, displayed));
    assert(h.receive(g.frames.shift()));
    assert(await pending);
  };
  function drop() {
    const [h, g] = pair();
    h.onClose("LINK_LOST");
    g.onClose("ROUTE_CHANGED");
    assert(!h.permit() && !g.permit());
  }
  const advance = (ms) => t.mock.timers.tick(ms);
  return {
    host,
    guest,
    pair,
    admit,
    send,
    drop,
    advance,
    bind,
    frame,
    wires,
    states,
    link,
  };
}

test("rejoin twice after invite expiry, keep the same lease and reject old media grants", async (t) => {
  const b = await setup(t);
  b.admit(true);
  const [first] = b.pair();
  const id = b.host.snapshot().connection.mediaId;
  for (let i = 0; i < 22; i++) {
    b.advance(30000);
    await b.send(i);
  }
  for (let i = 0; i < 2; i++) {
    b.drop();
    assert.equal(b.host.snapshot().connection.phase, "RECOVERING");
    b.advance(750);
    const [h, g] = b.pair();
    assert.equal(h.lease, first.lease);
    assert.notEqual(h.config.roomId, first.config.roomId);
    assert.notEqual(h.config.password, first.config.password);
    assert.equal(h.config.password, g.config.password);
    assert(!h.permit());
    assert(!b.host.sendPart(id, 0, Uint8Array.of(42)));
    b.admit();
    first.onClose("INVALID_RESPONSE");
    assert(!JSON.stringify(b.states).includes(h.config.password));
    assert(!JSON.stringify(b.states).includes(b.link));
    await b.send();
  }
});

test("recovery requires consent, a confirmed data part and a live connection", async (t) => {
  for (const mode of ["disabled", "pending", "idle", "ended", "invalid"]) {
    await t.test(mode, async (t) => {
      const b = await setup(t, mode !== "disabled");
      if (mode !== "pending") b.admit(true);
      if (!["pending", "idle"].includes(mode)) await b.send();
      const [h] = b.pair();
      if (mode === "ended") {
        const end = b.host.sendPart(
          b.host.snapshot().connection.mediaId,
          1,
          new Uint8Array(),
        );
        b.drop();
        assert.equal(await end, false);
      } else if (mode === "invalid") h.onClose("INVALID_RESPONSE");
      else b.drop();
      b.advance(5000);
      assert.equal(b.wires.host.length, 1);
      assert.notEqual(b.host.snapshot().connection.phase, "RECOVERING");
    });
  }
});

test("a previous channel, replay or a substituted response cannot reopen media", async (t) => {
  for (const mode of ["original", "binding", "replay", "tamper", "late"]) {
    await t.test(mode, async (t) => {
      const b = await setup(t);
      const first = b.admit(true);
      await b.send();
      b.drop();
      b.advance(750);
      const previous = b.admit();
      await b.send();
      b.drop();
      b.advance(750);
      const [h, g] = b.pair();
      if (mode === "original") {
        assert.throws(() => b.bind(h, first.binding));
      } else {
        const channel = mode === "replay" ? previous.binding : fresh();
        const hello = b.bind(h, channel);
        b.bind(g, mode === "binding" ? fresh() : channel);
        if (mode === "binding") assert.throws(() => b.frame(g, hello));
        if (mode === "replay")
          assert.throws(() => b.frame(h, previous.request));
        if (mode === "tamper")
          assert.throws(() =>
            b.frame(h, b.frame(g, hello).replace("answer", "resume")),
          );
        if (mode === "late") {
          const confirm = b.frame(g, b.frame(h, b.frame(g, hello)));
          b.host.cancel();
          assert.throws(() => b.frame(h, confirm));
        }
      }
      assert(!h.enabled && !h.permit());
    });
  }
});
test("cancel, room closure and disposal cancel pending recovery and stale callbacks", async (t) => {
  for (const mode of ["cancel", "stop", "dispose"]) {
    await t.test(mode, async (t) => {
      const b = await setup(t);
      b.admit(true);
      await b.send();
      const [h] = b.pair();
      const pending = b.host.sendPart(
        b.host.snapshot().connection.mediaId,
        1,
        Uint8Array.of(1),
      );
      b.drop();
      assert.equal(await pending, false);
      b.host[mode]();
      b.advance(2000);
      assert.equal(b.wires.host.length, 1);
      assert(!h.permit());
    });
  }
});
test("retry does not renew the media lease even if both parties reauthenticate", async (t) => {
  const b = await setup(t);
  b.admit(true);
  await b.send();
  b.advance(20000);
  b.drop();
  b.advance(750);
  b.admit();
  // The fake wall clock jumps; monotonic time also advances during setup.
  // Cross the last data deadline but not a fresh 60 s from re-admission.
  b.advance(39250);
  b.advance(1000);
  assert.equal(b.host.snapshot().connection.phase, "TIMEOUT");
  assert.equal(b.guest.snapshot().connection.phase, "TIMEOUT");
  assert(!b.pair()[0].permit());
});

test("replacing an access observer may change networks but cannot shed an observed VPN", async (t) => {
  const lease = createViewingLease(() => assert.fail("expired"));
  t.after(lease.close);
  const check = (signature, vpn) =>
    createProbeAccess({
      env: { SPECTEMUS_P2P_PROBE: "1" },
      consent: true,
      lease,
      expiresAt: lease.hardDeadline,
      observeRoute: () => ({
        signature,
        verified: true,
        vpn,
        addresses: ["192.0.2.1"],
      }),
    }).check();
  assert(await check("home", false));
  assert(await check("phone", false));
  assert(await check("tunnel", true));
  assert.equal(lease.requireVpn, true);
  assert.equal(await check("home", false), null);
  assert(await check("next-tunnel", true));
});
test("a fresh video id does not reset the rolling byte limit", async () => {
  const budget = createVideoBudget(() => 0);
  const make = () =>
    createVideoGate({
      role: "host",
      budget,
      active: () => true,
      progress: () => true,
      post() {},
      abort() {},
    });
  const bytes = new Uint8Array(MAX_PAYLOAD);
  for (let i = 0; i < WINDOW_BYTES / MAX_PAYLOAD; i++) {
    const gate = make();
    const part = gate.send(gate.id, 0, bytes);
    assert(part instanceof Promise);
    gate.close();
    assert.equal(await part, false);
  }
  const gate = make();
  assert.equal(gate.send(gate.id, 0, bytes), false);
});
test("no path: retries back off and stop without a fresh lease", async (t) => {
  const b = await setup(t);
  b.admit(true);
  await b.send();
  b.drop();
  for (const ms of [750, 1500, 3000, 6000, 8000, 8000, 8000, 8000]) {
    const count = b.wires.host.length;
    b.advance(ms - 1);
    assert.equal(b.wires.host.length, count);
    b.advance(1);
    assert.equal(b.wires.host.length, count + 1);
    b.pair()[0].onClose("DENIED");
  }
  b.advance(10000);
  assert.equal(b.wires.host.length, 9);
  assert.equal(b.host.snapshot().connection.phase, "DENIED");
});

test("continuous room outlives invite, movie and idle limits; next movie needs a fresh grant only", async (t) => {
  const b = await setup(t, true, true);
  b.admit(true);
  const [h, g] = b.pair();
  const id = b.host.snapshot().connection.mediaId;
  const guestId = b.guest.snapshot().connection.mediaId;
  b.advance(2 * 3600000);
  assert(h.permit() && g.permit());
  await b.send();
  const pending = b.host.sendPart(id, 1, new Uint8Array());
  assert(g.receive(h.frames.shift()));
  assert(b.guest.appended(guestId, 1, 1));
  assert(h.receive(g.frames.shift()));
  assert(await pending);
  assert.notEqual(b.host.snapshot().connection.mediaId, id);
  assert.notEqual(b.guest.snapshot().connection.mediaId, guestId);
  assert(!b.host.sendPart(id, 0, Uint8Array.of(42)));
  assert(!b.guest.appended(guestId, 1, 1));
  b.advance(67000);
  await b.send();
  assert.equal(b.wires.host.length, 1);
  assert.equal(b.wires.guest.length, 1);
});

test("continuous room recovers while idle but never waits forever for a lost peer", async (t) => {
  const b = await setup(t, true, true);
  b.admit(true);
  b.drop();
  b.advance(750);
  b.admit();
  b.advance(3601000);
  b.drop();
  b.advance(1500);
  assert.equal(b.host.snapshot().connection.phase, "RECOVERING");
  b.advance(58500);
  for (const side of [b.host, b.guest])
    assert.equal(side.snapshot().connection.phase, "RECOVERY_TIMEOUT");
});

test("route approval is local, one-use and scoped to the exact recovery and path", async (t) => {
  const b = await setup(t, true, true);
  const path = "first-route",
    newPath = "second-route",
    third = "third-route";
  for (const w of b.pair()) assert(w.authorizePath(path));
  b.admit(true);
  b.drop();
  b.advance(750);
  const [h, g] = b.pair();
  assert(h.authorizePath(path));
  assert(!g.authorizePath(newPath));
  assert(g.closed);
  const request = b.guest.snapshot().connection.routeRequestId;
  assert(request);
  assert(!JSON.stringify(b.states).includes(newPath));
  assert(!b.host.confirmRoute(request));
  assert(!b.guest.confirmRoute("old-click"));
  assert.equal(b.wires.guest.length, 2);
  assert(b.guest.confirmRoute(request));
  assert(!b.guest.confirmRoute(request));
  assert(!g.authorizePath(path));
  assert(!b.pair()[1].authorizePath(third));
  const next = b.guest.snapshot().connection.routeRequestId;
  assert.notEqual(next, request);
  assert(!b.guest.confirmRoute(request));
  assert(b.guest.confirmRoute(next));
  assert(b.pair()[1].authorizePath(third));
  b.admit();
  await b.send(0, 1); // Actual playback restores the short first-retry delay.
  b.drop();
  b.advance(750);
  assert(b.pair()[1].authorizePath(third));
  assert(!b.guest.snapshot().connection.routeRequestId);
});
test("waiting for Windows approval never extends recovery, overrides leave or starts another search", async (t) => {
  for (const mode of ["timeout", "leave"])
    await t.test(mode, async (t) => {
      const b = await setup(t, true, true);
      assert(b.pair()[0].authorizePath("A"));
      b.admit(true);
      b.drop();
      b.advance(750);
      assert(!b.pair()[0].authorizePath("B"));
      const request = b.host.snapshot().connection.routeRequestId;
      assert(request);
      if (mode === "leave") b.host.stop();
      b.advance(60001);
      assert.equal(
        b.host.snapshot().connection.phase,
        mode === "leave" ? "OFF" : "RECOVERY_TIMEOUT",
      );
      assert(!b.host.confirmRoute(request));
      assert.equal(b.wires.host.length, 2);
    });
});
test("disabling auto search also disables recovery between movies", async (t) => {
  const b = await setup(t, false, true);
  b.admit(true);
  b.drop();
  b.advance(61000);
  for (const side of ["host", "guest"]) {
    assert.equal(b.wires[side].length, 1);
    assert.equal(
      b[side].snapshot().connection.phase,
      side === "host" ? "LINK_LOST" : "ROUTE_CHANGED",
    );
  }
});

test("the original approved path is still valid when restored before confirmation", async (t) => {
  const b = await setup(t, true, true);
  assert(b.pair()[0].authorizePath("A"));
  b.admit(true);
  b.drop();
  b.advance(750);
  assert(!b.pair()[0].authorizePath("B"));
  assert(b.host.confirmRoute(b.host.snapshot().connection.routeRequestId));
  assert(b.pair()[0].authorizePath("A"));
  b.admit();
});

test("a playing room retries once at 250 ms, then keeps the existing backoff", async (t) => {
  const b = await setup(t, true, true);
  assert(!b.pair()[0].config.resuming);
  b.admit(true);
  await b.send(0, 1);
  b.drop();
  for (const wait of [250, 1500, 3000]) {
    const count = b.wires.host.length;
    b.advance(wait - 1);
    assert.equal(b.wires.host.length, count);
    b.advance(1);
    assert.equal(b.wires.host.length, count + 1);
    assert.equal(b.pair()[0].config.resuming, true);
    b.pair()[0].onClose("DENIED");
  }
});
test("a receipt without displayed video does not restart the continuous retry budget", async (t) => {
  const b = await setup(t, true, true);
  b.admit(true);
  for (let n = 0; n <= 8; n++) {
    await b.send();
    b.drop();
    b.advance(Math.min(8000, 750 * 2 ** n));
    if (n < 8) b.admit();
  }
  assert.equal(b.wires.host.length, 9);
  assert.equal(b.wires.guest.length, 9);
});
test("room: congestion suspends the current host stream and revokes all in-flight sends", async (t) => {
  const b = await setup(t, true, true);
  b.admit(true);
  await b.send();
  const [h, g] = b.pair();
  const id = b.host.snapshot().connection.mediaId;
  const sends = [1, 2, 3].map((i) => b.host.sendPart(id, i, Uint8Array.of(i)));
  b.host.failVideo("stale", "CONGESTION");
  assert.equal(b.host.snapshot().connection.phase, "ADMITTED");
  b.host.failVideo(id, "CONGESTION");
  assert.equal(b.host.snapshot().connection.phase, "RECOVERING");
  assert.deepEqual(await Promise.all(sends), [false, false, false]);
  assert(h.closed);
  g.onClose("LINK_LOST");
  b.advance(750);
  b.admit();
  b.host.failVideo(id);
  assert.equal(b.host.snapshot().connection.phase, "ADMITTED");
  await b.send();
});

for (const part of ["data", "end"])
  test(
    "v4: loss of " +
      part +
      " ACK pauses, retires both wires and permits a fresh grant",
    async (t) => {
      const b = await setup(t, true, true);
      b.admit(true);
      await b.send();
      const [h, g] = b.pair();
      const old = b.host.snapshot().connection.mediaId;
      const guestId = b.guest.snapshot().connection.mediaId;
      const pending = b.host.sendPart(
        old,
        1,
        part === "end" ? new Uint8Array() : Uint8Array.of(7),
      );
      assert(g.receive(h.frames.shift()));
      assert(b.guest.appended(guestId, 1, 1));
      assert.equal(g.frames.length, 1);
      // Drop the reply. Closing the failed wire causes the peer's channel close.
      b.advance(5501);
      if (part === "end") {
        assert.equal(b.host.snapshot().connection.phase, "ADMITTED");
        b.advance(11000);
      }
      assert.equal(await pending, false);
      assert.equal(b.host.snapshot().connection.phase, "RECOVERING");
      assert(h.closed);
      g.onClose("LINK_LOST");
      assert.equal(b.guest.snapshot().connection.phase, "RECOVERING");
      assert(!h.receive(g.frames.shift()));
      b.advance(750);
      b.admit();
      assert.equal(b.host.snapshot().connection.name, "Гость");
      assert.notEqual(b.host.snapshot().connection.mediaId, old);
      assert(!b.guest.appended(guestId, 1, 1));
      await b.send();
    },
  );
