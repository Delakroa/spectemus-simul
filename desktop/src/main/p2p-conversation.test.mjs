import assert from "node:assert/strict";
import test from "node:test";
import {
  prepareConversation,
  conversationLimit,
  validMessage,
} from "./p2p-conversation.mjs";
import { createVideoBudget } from "./p2p-video-gate.mjs";
import { previewDiagnostics } from "../preview/diagnostics.mjs";

test("text and PCM have disjoint schemas and independent bounded rates", () => {
  for (const data of [
    "",
    " ",
    "a\nb",
    "a\u202eb",
    "a".repeat(501),
    {},
    new Uint8Array(2048),
  ])
    assert(!validMessage("chat", data));
  for (const data of ["hi", new Uint8Array(2049), new Uint8Array(0), []])
    assert(!validMessage("voice", data));
  let now = 0;
  const allow = conversationLimit(() => now);
  assert(!allow("__proto__", "test"));
  for (let i = 0; i < 5; i++) assert(allow("chat", "я".repeat(500)));
  assert(!allow("chat", "test"));
  for (let i = 0; i < 22; i++) assert(allow("voice", new Uint8Array(2048)));
  assert(!allow("voice", new Uint8Array(2048)));
  now = 1000;
  assert(allow("chat", "ok"));
});
test("no delivery before admission, through a failed path check, or after revocation", async () => {
  const channels = {},
    sent = [],
    received = [],
    out = {};
  let enable,
    active = true,
    permit = true,
    verified = true;
  const setup = prepareConversation({
    createDataChannel(_, { id, negotiated }) {
      assert(negotiated);
      return (channels[id] = {
        readyState: "open",
        bufferedAmount: 0,
        send: (x) => sent.push(x),
      });
    },
  });
  setup(
    {
      onEnable(fn) {
        enable = fn;
      },
      onConversation(k, fn) {
        out[k] = fn;
      },
      conversation: (kind, x) => received.push(x),
      permit: () => permit,
    },
    () => verified,
    () => active,
  );
  assert(!(await out.chat("no")));
  channels[45].onmessage({ data: "early" });
  enable();
  assert(await out.chat("yes"));
  channels[45].onmessage({ data: "peer" });
  channels[46].onmessage({ data: "wrong channel" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(received, ["peer"]);
  permit = false;
  assert(!(await out.voice("x")));
  assert(!(await out.chat("no")));
  permit = true;
  verified = false;
  assert(!(await out.chat("no")));
  verified = true;
  const pending = out.chat("stale");
  active = false;
  assert(!(await pending));
  assert.deepEqual(sent, ["yes"]);
});
test("RC3 has finite byte and fragment budgets, including through wire replacement", () => {
  let now = 0;
  const bytes = createVideoBudget(() => now, true, 5),
    count = createVideoBudget(() => now, true, 5);
  for (let i = 0; i < 320; i++) assert(bytes(49152));
  for (let i = 0; i < 512; i++) assert(count(1));
  assert(!bytes(1));
  assert(!count(1));
  now = 30000;
  assert(bytes(49152));
  assert(count(1));
});
test("only bounded numeric screen data are accepted and old callbacks cannot contaminate the new attempt", () => {
  const log = [];
  const stats = previewDiagnostics((x) => log.push(x));
  stats.select("host");
  const samples = [1920, 1080, 24, 2000, 1, 2];
  assert(!stats.sample(samples));
  let first;
  const room = stats.connect(
    (opts) => {
      first = opts;
      return { enableMedia() {} };
    },
    { onClose() {} },
  );
  room.enableMedia();
  for (const x of [
    [...samples, "private"],
    [1, 1, 1, 1, 1, NaN],
    [1, 1, -1, 0, 1, 1],
    Array(6),
  ])
    assert(!stats.sample(x));
  assert(stats.sample(samples));
  first.onObservation("private");
  first.onObservation("PAIR_UNVERIFIED");
  first.onClose("NOT_DIRECT");
  assert.equal(log.at(-1).route, "PAIR_UNVERIFIED");
  assert.equal(log.at(-1).screen.height, 1080);
  stats.connect(() => ({}), {});
  first.onObservation("PEER_LEFT");
  assert.equal(JSON.parse(stats.report()).route, undefined);
  assert.equal(JSON.parse(stats.report()).screen, undefined);
  assert(!JSON.stringify(log).includes("private"));
});
