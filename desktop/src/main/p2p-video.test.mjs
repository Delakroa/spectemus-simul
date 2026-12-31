import test from "node:test";
import assert from "node:assert/strict";
import { createVideoGate, createVideoBudget } from "./p2p-video-gate.mjs";
import {
  DATA,
  DEMO,
  END,
  ACK,
  MAX_PAYLOAD,
  MEDIA_WINDOW,
  WINDOW_BYTES,
  WINDOW_MS,
  WINDOW_PARTS,
  MAX_PARTS,
  readPacket,
  receipt,
  packet,
} from "./p2p-video-packet.mjs";
import { prepareVideo } from "./p2p-video-channel.mjs";

function setup(t, role = "host", overrides = {}) {
  const log = { posted: [], received: [], aborts: 0, active: true };
  const gate = createVideoGate({
    role,
    active: () => log.active,
    progress: () => log.active,
    post: (frame) => log.posted.push(frame),
    deliver: (...args) => log.received.push(args),
    abort: () => log.aborts++,
    ...overrides,
  });
  t.after(gate.close);
  return { gate, log };
}
test("binary format: reject malformed, oversized and control payloads", () => {
  const data = packet(DATA, 0, new Uint8Array([5, 6]));
  assert.deepEqual([...data], [83, 86, 3, 1, 0, 0, 0, 0, 5, 6]);
  for (const bytes of [
    null,
    {},
    [],
    data.slice(0, 8),
    new Uint8Array(MAX_PAYLOAD + 9),
    data.with(0, 2),
    data.with(2, 0),
    data.with(2, 1),
    data.with(2, 2),
    data.with(3, 4),
    data.with(3, ACK),
    data.with(3, END),
    data.with(5, 1),
  ])
    assert.equal(readPacket(bytes), null);
  assert.throws(() => packet(DATA, MAX_PARTS, new Uint8Array(1)));
  assert.throws(() => packet(END, 0));
  assert.throws(() => packet(DATA, 0, new Uint8Array(MAX_PAYLOAD + 1)));
});

test("v3 ACK requires a bounded displayed prefix, not an arbitrary timestamp", () => {
  const ack = receipt(2, 1);
  assert.equal(readPacket(ack).displayed, 1);
  assert.equal(readPacket(receipt(2, 3)).displayed, 3);
  for (const raw of [
    ack.slice(0, 8),
    ack.slice(0, 11),
    ack.with(11, 4),
    ack.with(2, 2),
    new Uint8Array([...ack, 0]),
  ])
    assert.equal(readPacket(raw), null);
  for (const value of [-1, 1.3, NaN, null, undefined, {}, "1", 4, 2 ** 32])
    assert.throws(() => receipt(2, value));
});

test("only the current grant and increasing display frontier can update the host", async (t) => {
  const { gate, log } = setup(t);
  const send = (i) => gate.send(gate.id, i, Uint8Array.of(1));
  for (const [seq, count] of [0, 1, 1, 3].entries()) {
    const sent = send(seq);
    assert(gate.receive(receipt(seq, count)));
    assert.deepEqual(await sent, { displayed: count });
  }
  const pending = send(4);
  assert(!gate.receive(receipt(4, 2)));
  assert.equal(await pending, false);
  assert.equal(log.aborts, 1);
});

test("malformed guest feedback cannot acknowledge a part or count END as displayed", async (t) => {
  for (const bad of [null, 1.5, -1, 2, "1"]) {
    let updates = 0;
    const { gate, log } = setup(t, "guest", { progress: () => ++updates });
    assert(gate.receive(packet(DATA, 0, Uint8Array.of(42))));
    assert(!gate.appended(gate.id, 0, bad));
    assert.equal(log.posted.length, 0);
    assert.equal(updates, 0);
    assert.equal(log.aborts, 1);
  }
  const { gate, log } = setup(t);
  const sent = gate.send(gate.id, 0, Uint8Array.of(42));
  assert(gate.receive(receipt(0, 0)));
  assert(await sent);
  const end = gate.send(gate.id, 1, new Uint8Array());
  assert(!gate.receive(receipt(1, 2)));
  assert.equal(await end, false);
  assert.equal(log.aborts, 1);
});

test("each part waits for the guest and for a matching acknowledgement, including end", async (t) => {
  const h = setup(t),
    g = setup(t, "guest"),
    bytes = new Uint8Array([3]);
  for (const [seq, data] of [bytes, new Uint8Array()].entries()) {
    const waiting = h.gate.send(h.gate.id, seq, data);
    assert.equal(h.gate.send(h.gate.id, seq + 1, data), false);
    assert.equal(h.log.posted.length, 1);
    assert(g.gate.receive(h.log.posted.shift()));
    assert.equal(g.log.posted.length, 0);
    assert(!g.gate.appended("old", seq));
    assert(g.gate.appended(g.gate.id, seq));
    assert(h.gate.receive(g.log.posted.shift()));
    assert(await waiting);
  }
  assert(!h.gate.send(h.gate.id, 2, bytes));
  assert(!g.gate.receive(packet(DATA, 2, bytes)));
  assert.equal(g.log.received.length, 2);
});
test("reject reordered data, extra buffered data, wrong-direction frames and wrong ack", async (t) => {
  const bytes = new Uint8Array(1);
  for (const frame of [
    packet(ACK, 0),
    packet(DATA, 1, bytes),
    packet(END, 1),
  ]) {
    const { gate, log } = setup(t, "guest");
    assert(!gate.receive(frame));
    assert.equal(log.received.length, 0);
    assert.equal(log.aborts, 1);
  }
  const { gate, log } = setup(t, "guest");
  assert(gate.receive(packet(DATA, 0, bytes)));
  assert(!gate.receive(packet(DATA, 1, bytes)));
  assert(!gate.appended(gate.id, 0));
  assert.equal(log.received.length, 1);
  const h = setup(t);
  const wait = h.gate.send(h.gate.id, 0, bytes);
  assert(!h.gate.receive(packet(ACK, 1)));
  assert.equal(await wait, false);
  assert.equal(h.log.aborts, 1);
});
test("revocation releases pending work, stale ids and expired permissions fail closed", async (t) => {
  const { gate, log } = setup(t),
    bytes = new Uint8Array(3);
  assert(!gate.send("old", 0, bytes));
  const wait = gate.send(gate.id, 0, bytes);
  log.active = false;
  assert(!gate.receive(packet(ACK, 0)));
  gate.close();
  assert.equal(await wait, false);
  assert(!gate.send(gate.id, 1, bytes));
  assert.equal(log.posted.length, 1);
  const g = setup(t, "guest");
  assert(g.gate.receive(packet(DATA, 0, bytes)));
  g.log.active = false;
  assert(!g.gate.appended(g.gate.id, 0));
  assert.equal(g.log.posted.length, 0);
});
test("no more than 3 MiB per guest decoder in any 30s window", (t) => {
  const { gate, log } = setup(t, "guest");
  const bytes = new Uint8Array(MAX_PAYLOAD);
  const limit = WINDOW_BYTES / MAX_PAYLOAD;
  for (let seq = 0; seq < limit; seq++) {
    assert(gate.receive(packet(DATA, seq, bytes)));
    assert(gate.appended(gate.id, seq));
  }
  assert(!gate.receive(packet(DATA, limit, new Uint8Array(1))));
  assert.equal(log.received.length, limit);
  assert.equal(log.aborts, 1);
});
test("only complete data receipts renew; stale callbacks and END cannot renew", async (t) => {
  let host = 0,
    guest = 0;
  const h = setup(t, "host", { progress: () => ++host });
  const g = setup(t, "guest", { progress: () => ++guest });
  for (const [seq, bytes] of [
    new Uint8Array([42]),
    new Uint8Array(),
  ].entries()) {
    const pending = h.gate.send(h.gate.id, seq, bytes);
    assert(g.gate.receive(h.log.posted.shift()));
    assert(!g.gate.appended("wrong", seq));
    assert.equal(guest, seq);
    assert(g.gate.appended(g.gate.id, seq));
    assert.equal(guest, 1);
    assert.equal(host, seq);
    assert(h.gate.receive(g.log.posted.shift()));
    assert(await pending);
    assert.equal(host, 1);
  }
});
test("renewal refused during a pending append aborts before acknowledgment", (t) => {
  const { gate, log } = setup(t, "guest", { progress: () => false });
  assert(gate.receive(packet(DATA, 0, new Uint8Array([1]))));
  assert(!gate.appended(gate.id, 0));
  assert.equal(log.posted.length, 0);
  assert.equal(log.aborts, 1);
});
test("a rolling window replenishes without resetting sequence or allowing bursts", (t) => {
  let now = 0;
  const { gate, log } = setup(t, "guest", { now: () => now });
  for (let i = 0; i < WINDOW_PARTS + 1; i++) {
    if (i === 1) now = 1;
    if (i === WINDOW_PARTS) now = WINDOW_MS;
    assert(gate.receive(packet(DATA, i, new Uint8Array([1]))));
    assert(gate.appended(gate.id, i));
    log.posted.shift();
  }
  assert(!gate.receive(packet(DATA, WINDOW_PARTS + 1, new Uint8Array([1]))));
  assert.equal(log.aborts, 1);
});

test("a stalled acknowledgement closes and settles the sender", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gate, log } = setup(t);
  const wait = gate.send(gate.id, 0, new Uint8Array(1));
  t.mock.timers.tick(5501);
  assert.equal(await wait, false);
  assert.equal(log.aborts, 1);
});

function transport(role, continuous = false, onReceive, observe) {
  let live = true,
    leave,
    post,
    enable,
    allowed = true;
  const sent = [],
    received = [];
  const channel = {
    send: (data) => sent.push(data),
    readyState: "open",
    bufferedAmount: 0,
  };
  const session = prepareVideo(
    { createDataChannel: () => channel },
    role,
    () => {
      live = false;
    },
    continuous,
    observe,
  );
  const api = {
    onLeave: (fn) => (leave = fn),
    permit: async () => allowed,
    receive: async (data) => {
      await onReceive?.(data);
      received.push(data);
      return true;
    },
    onPost: (fn) => (post = fn),
    onEnable: (fn) => (enable = fn),
  };
  return {
    sent,
    received,
    channel,
    leave: () => {
      allowed = false;
      leave?.();
    },
    enable: () => enable(),
    post: (bytes) => post(bytes),
    expire() {
      allowed = false;
    },
    close() {
      live = false;
    },
    active: () => live,
    connect(verify = async () => true) {
      session.connect(api, verify, () => live);
    },
  };
}
test("room: the stall timer measures lack of progress, not the age of queued packets", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t, "host", { continuous: true }),
    g = setup(t, "guest", { continuous: true });
  const sends = Array.from({ length: MEDIA_WINDOW }, (_, i) =>
    h.gate.send(h.gate.id, i, Uint8Array.of(i)),
  );
  for (const p of h.log.posted) assert(g.gate.receive(p));
  for (let i = 0; i < MEDIA_WINDOW; i++) {
    t.mock.timers.tick(460);
    assert(g.gate.appended(g.gate.id, i, i + 1));
    assert(h.gate.receive(g.log.posted.shift()));
  }
  assert((await Promise.all(sends)).every(Boolean));
  assert.equal(h.log.aborts + g.log.aborts, 0);
});
test("RC4: survive 3s of SCTP pressure, still require fresh permission before sending", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const allow of [true, false]) {
    const h = transport("host", true);
    let checks = 0;
    h.connect(async () => ++checks && allow);
    h.enable();
    h.channel.bufferedAmount = 96 * 1024;
    const delivery = h.post(packet(DATA, 0, Uint8Array.of(1), 4));
    for (let i = 0; i < 150; i++) {
      t.mock.timers.tick(20);
      await Promise.resolve();
    }
    assert(h.active());
    assert.equal(h.sent.length, 0);
    h.channel.bufferedAmount = 0;
    t.mock.timers.tick(20);
    await delivery;
    assert.equal(checks, 1);
    assert.equal(h.sent.length, Number(allow));
    assert.equal(h.active(), allow);
  }
});
test("RC4: a permanently full SCTP queue closes once with a distinct diagnostic", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stages = [];
  const h = transport("host", true, null, (s) => stages.push(s));
  h.connect();
  h.enable();
  h.channel.bufferedAmount = 96 * 1024;
  const delivery = h.post(packet(DATA, 0, Uint8Array.of(1), 4));
  for (let i = 0; i < 250; i++) {
    t.mock.timers.tick(20);
    await Promise.resolve();
  }
  await delivery;
  assert(!h.active());
  assert.deepEqual(stages, ["MEDIA_QUEUE_TIMEOUT"]);
  assert.equal(h.sent.length, 0);
});
test("room: pause a large batch at the SCTP limit and recheck after drain", async () => {
  const h = transport("host", true);
  let peak = 0,
    checks = 0;
  const send = h.channel.send;
  h.channel.send = (data) => {
    send(data);
    h.channel.bufferedAmount += data.byteLength;
    peak = Math.max(peak, h.channel.bufferedAmount);
    queueMicrotask(() => {
      h.channel.bufferedAmount = 0;
    });
  };
  h.connect(async () => {
    checks++;
    return true;
  });
  h.enable();
  await Promise.all(
    Array.from({ length: MEDIA_WINDOW }, (_, i) =>
      h.post(packet(DATA, i, new Uint8Array(MAX_PAYLOAD), 4)),
    ),
  );
  assert(peak <= 96 * 1024, "SCTP high-water mark was exceeded: " + peak);
  assert(checks > 2);
  assert.deepEqual(
    h.sent.map((x) => readPacket(x, 4).seq),
    Array.from({ length: MEDIA_WINDOW }, (_, i) => i),
  );
});
test("room: a queued batch cannot inherit permission from the previous route check", async () => {
  const h = transport("host", true);
  const first = Promise.withResolvers();
  let checks = 0;
  h.connect(() => (++checks === 1 ? first.promise : Promise.resolve(false)));
  h.enable();
  const initial = h.post(packet(DATA, 0, Uint8Array.of(1), 4));
  for (let i = 1; i < MEDIA_WINDOW; i++)
    await h.post(packet(DATA, i, Uint8Array.of(i), 4));
  assert.equal(h.sent.length, 0);
  first.resolve(true);
  await initial;
  assert.equal(checks, 2);
  assert.deepEqual(
    h.sent.map((x) => readPacket(x, 4).seq),
    [0],
  );
  assert(!h.active());
});
test("inbound credits are reusable while a later IPC delivery is pending", async () => {
  const slow = Promise.withResolvers();
  const g = transport("guest", true, (data) =>
    readPacket(data, 4).seq === 11 ? slow.promise : undefined,
  );
  g.connect();
  g.enable();
  const push = (seq) =>
    g.channel.onmessage({
      data: packet(DATA, seq, new Uint8Array(1000), 4).buffer,
    });
  const pending = Array.from({ length: MEDIA_WINDOW }, (_, i) => push(i));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(g.received.length, 11);
  pending.push(push(12), push(13));
  slow.resolve();
  await Promise.all(pending);
  assert(g.active());
  assert.deepEqual(
    g.received.map((x) => readPacket(x, 4).seq),
    Array.from({ length: 14 }, (_, i) => i),
  );
});
test("pending video cannot tear down the checked leave notification", async () => {
  const h = transport("host", true);
  const check = Promise.withResolvers();
  h.connect(() => check.promise);
  h.enable();
  const sending = h.post(packet(DATA, 0, Uint8Array.of(1), 4));
  h.leave();
  check.resolve(true);
  await sending;
  assert.equal(h.sent.length, 0);
  assert(h.active());
});
test("before approval neither role can send nor process video", async () => {
  const data = packet(DATA, 0, new Uint8Array(2));
  const h = transport("host"),
    g = transport("guest");
  h.connect();
  g.connect();
  await h.post(data);
  await g.channel.onmessage({ data: data.buffer });
  assert(!g.active() && !h.active());
  assert.equal(h.sent.length + g.received.length, 0);
});
test("revocation during path recheck and an expired main permission prevent late sends", async () => {
  for (const expire of [false, true]) {
    const h = transport("host");
    let finish;
    h.connect(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    h.enable();
    const posting = h.post(packet(DATA, 0, new Uint8Array(1)));
    if (expire) h.expire();
    else h.close();
    finish(true);
    await posting;
    assert.equal(h.sent.length, 0);
    assert(!h.active());
  }
});
test("only host data and guest receipts, no send on congestion", async () => {
  const data = packet(DATA, 0, new Uint8Array(1));
  for (const role of ["host", "guest"]) {
    const h = transport(role);
    h.connect();
    h.enable();
    await h.post(role === "host" ? packet(ACK, 0) : data);
    assert(!h.active());
    assert.equal(h.sent.length, 0);
  }
  const slow = transport("host");
  slow.connect();
  slow.enable();
  slow.channel.bufferedAmount = MAX_PAYLOAD + 1;
  await slow.post(data);
  assert.equal(slow.sent.length, 0);
});

test("room: bounded pump feeds one append at a time; END waits for all receipts", async (t) => {
  const opts = { continuous: true, offset: 317 };
  const h = setup(t, "host", opts),
    g = setup(t, "guest", opts);
  const sends = Array.from({ length: MEDIA_WINDOW }, (_, i) =>
    h.gate.send(h.gate.id, i, Uint8Array.of(i)),
  );
  assert.equal(h.log.posted.length, MEDIA_WINDOW);
  assert.equal(h.gate.send(h.gate.id, MEDIA_WINDOW, Uint8Array.of(12)), false);
  for (const p of h.log.posted.splice(0)) assert(g.gate.receive(p));
  assert.equal(g.log.received.length, 1);
  assert.equal(g.gate.appended(g.gate.id, 1, 1), false);
  assert.equal(g.gate.appended("stale", 0, 1), false);
  for (let i = 0; i < MEDIA_WINDOW; i++) {
    assert.equal(g.log.received.length, i + 1);
    assert.deepEqual(g.log.received[i], [
      g.gate.id,
      i,
      Uint8Array.of(i),
      false,
    ]);
    assert(g.gate.appended(g.gate.id, i, i + 1));
    assert(h.gate.receive(g.log.posted.shift()));
    assert.deepEqual(await sends[i], { displayed: i + 1 });
  }
  const end = h.gate.send(h.gate.id, MEDIA_WINDOW, new Uint8Array());
  assert.equal(
    h.gate.send(h.gate.id, MEDIA_WINDOW + 1, Uint8Array.of(7)),
    false,
  );
  assert(g.gate.receive(h.log.posted.shift()));
  assert(g.gate.appended(g.gate.id, MEDIA_WINDOW, MEDIA_WINDOW));
  assert(h.gate.receive(g.log.posted.shift()));
  assert.deepEqual(await end, { displayed: MEDIA_WINDOW });
  assert.equal(h.log.aborts + g.log.aborts, 0);
});

test("room: reject an out-of-order ACK, early END, replay or overflow and settle every credit", async (t) => {
  for (const action of ["ack", "close", "timeout"]) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = setup(t, "host", { continuous: true });
    const sends = [0, 1, 2].map((i) =>
      h.gate.send(h.gate.id, i, Uint8Array.of(i)),
    );
    if (action === "ack") assert(!h.gate.receive(receipt(1, 1, 4)));
    if (action === "close") h.gate.close();
    if (action === "timeout") t.mock.timers.tick(5501);
    assert.deepEqual(await Promise.all(sends), [false, false, false]);
    assert.equal(h.log.aborts, action === "close" ? 0 : 1);
    assert(!h.gate.receive(receipt(0, 0, 4)));
    t.mock.timers.reset();
  }
  for (const action of ["end", "replay", "overflow"]) {
    const g = setup(t, "guest", { continuous: true });
    for (let i = 0; i < MEDIA_WINDOW - 1; i++)
      assert(g.gate.receive(packet(DATA, i, Uint8Array.of(i), 4)));
    if (action === "overflow")
      assert(
        g.gate.receive(packet(DATA, MEDIA_WINDOW - 1, Uint8Array.of(1), 4)),
      );
    const wrong =
      action === "end"
        ? packet(END, MEDIA_WINDOW - 1, new Uint8Array(), 4)
        : packet(
            DATA,
            action === "replay" ? 0 : MEDIA_WINDOW,
            Uint8Array.of(5),
            4,
          );
    assert(!g.gate.receive(wrong));
    assert(!g.gate.appended(g.gate.id, 0, 0));
    assert.equal(g.log.received.length, 1);
    assert.equal(g.log.aborts, 1);
  }
});
test("v4 rejects empty movies and replay; test tone is marked only on first part", (t) => {
  const bytes = Uint8Array.of(1);
  const opts = { continuous: true, offset: MAX_PARTS + 7 };
  assert.throws(() => packet(DEMO, 0, bytes));
  const { gate, log } = setup(t, "guest", opts);
  assert(gate.receive(packet(DEMO, opts.offset, bytes, 4)));
  assert.deepEqual(log.received, [[gate.id, 0, bytes, true]]);
  assert(gate.appended(gate.id, 0));
  assert(!gate.receive(packet(DEMO, opts.offset + 1, bytes, 4)));
  for (const invalid of [
    packet(END, opts.offset, new Uint8Array(), 4),
    packet(DATA, 0, bytes, 4),
    packet(DATA, 0, bytes),
  ]) {
    assert(!setup(t, "guest", opts).gate.receive(invalid));
  }
  const sender = setup(t, "host", opts).gate;
  assert(!sender.send(sender.id, 0, new Uint8Array()));
});

test("continuous budget never renews on file change but has no hour-sized part cap", () => {
  let now = 0;
  const budget = createVideoBudget(() => now, true);
  for (let i = 0; i < MAX_PARTS + 1; i++) {
    assert(budget(1));
    if ((i + 1) % WINDOW_PARTS === 0) {
      assert(!budget(1));
      now += WINDOW_MS;
    }
  }
});
