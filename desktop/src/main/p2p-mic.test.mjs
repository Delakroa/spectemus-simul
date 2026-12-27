import assert from "node:assert/strict";
import test from "node:test";
import { createMicAccess } from "./p2p-mic.mjs";

test("mic requires the current admission, audio only, in the main UI and expires after one request", () => {
  let now = 0,
    grant = "current",
    page = "room",
    closed = false;
  const wc = { getURL: () => page, isDestroyed: () => closed };
  const mic = createMicAccess(
    wc,
    "room",
    (id, key) => id === 3 && key === grant,
    () => now,
  );
  const check = (kind = "audio") =>
    mic.check(wc, "media", null, { mediaType: kind });
  const request = (
    mediaTypes = ["audio"],
    isMainFrame = true,
    sender = wc,
    permission = "media",
  ) => {
    let answer;
    mic.request(
      sender,
      permission,
      (ok) => {
        answer = ok;
      },
      { mediaTypes, isMainFrame },
    );
    return answer;
  };
  const arm = () => assert(mic.arm(3, "current"));
  assert.equal(check(), false);
  assert(!mic.arm(2, "current"));
  assert(!mic.arm(3, "old"));
  assert(!mic.arm(3, "current", "extra"));
  assert.equal(request(), false);
  arm();
  assert(check());
  assert(!check("video"));
  assert(request());
  assert.equal(request(), false);
  for (const args of [
    [["video"]],
    [["audio", "video"]],
    [[]],
    [undefined, false],
    [undefined, true, {}],
    [undefined, true, wc, "display-capture"],
  ]) {
    arm();
    assert.equal(request(...args), false);
    assert.equal(request(), false);
  }
  arm();
  now += 8000;
  assert.equal(request(), false);
  arm();
  page = "another";
  assert.equal(request(), false);
  page = "room";
  arm();
  grant = "next";
  assert.equal(request(), false);
  assert(mic.arm(3, grant));
  closed = true;
  assert.equal(request(), false);
});
