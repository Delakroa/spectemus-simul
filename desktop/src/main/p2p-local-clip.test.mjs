import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(
  new URL("./direct-p2p-local.js", import.meta.url),
  "utf8",
);

function bench() {
  const elements = new Map(),
    revoked = [],
    published = [];
  let input, video, timer;
  function el(id) {
    if (!elements.has(id))
      elements.set(id, {
        replaceChildren(v) {
          video = v;
        },
      });
    return elements.get(id);
  }
  const document = {
    createElement(tag) {
      if (tag === "input") return (input = { click() {} });
      return Object.assign(new EventTarget(), {
        duration: 30,
        videoWidth: 1920,
        videoHeight: 1080,
        currentTime: 0,
        pause() {
          this.paused = true;
        },
        load() {},
        removeAttribute() {},
        remove() {
          this.removed = true;
        },
      });
    },
  };
  const make = runInNewContext(script + ";createLocalClip", {
    document,
    AbortController,
    setTimeout: (fn) => (timer = fn),
    clearTimeout: () => {
      timer = undefined;
    },
    URL: {
      createObjectURL: (f) => "blob:" + f.name,
      revokeObjectURL: (url) => revoked.push(url),
    },
  });
  const control = make(el, (clip) => published.push(clip));
  function picker(name = "film.mp4", size = 125) {
    el("choose").onclick();
    const captured = input;
    captured.files = [{ name, size }];
    return () => captured.onchange();
  }
  return {
    el,
    control,
    revoked,
    published,
    picker,
    video: () => video,
    timeout: () => timer(),
  };
}
function loaded(v) {
  v.dispatchEvent(new Event("loadeddata"));
}

test("only current admission can choose, preview and explicitly publish once", () => {
  const { el, control, picker, video, published, revoked } = bench();
  el("choose").onclick();
  control.authorize("first");
  const late = picker();
  control.authorize("second");
  late();
  assert.equal(video(), undefined);
  picker("local.M4V")();
  const v = video();
  el("share").onclick();
  loaded(v);
  el("seek").valueAsNumber = 8;
  el("seek").oninput();
  el("share").onclick();
  assert.equal(v.currentTime, 8);
  assert.equal(published.length, 0);
  v.dispatchEvent(new Event("seeked"));
  el("share").onclick();
  el("share").onclick();
  el("discard").onclick();
  assert.equal(published.length, 1);
  assert.equal(published[0].video, v);
  assert.deepEqual(revoked, []);
  control.authorize(undefined);
  assert(v.paused && v.removed && el("controls").hidden);
  assert.deepEqual(revoked, ["blob:local.M4V"]);
});

test("an older picker in the same room cannot replace a newer MKV or revive a discarded preview", () => {
  const { el, control, picker, video } = bench();
  control.authorize("current");
  const old = picker("old.mp4");
  picker("new.mkv")();
  const next = video();
  loaded(next);
  old();
  assert.equal(video(), next);
  const delayed = picker("late.mov");
  el("discard").onclick();
  delayed();
  assert.equal(video(), next);
  assert(next.removed);
});
test("replaced preview and expired picker cannot publish or disrupt the current clip", () => {
  const { el, control, picker, video, published, revoked } = bench();
  control.authorize("id");
  picker("old.webm")();
  const old = video();
  picker("next.mp4")();
  loaded(old);
  el("share").onclick();
  assert.equal(published.length, 0);
  loaded(video());
  old.dispatchEvent(new Event("error"));
  assert.deepEqual(revoked, ["blob:old.webm"]);
  el("discard").onclick();
  assert.deepEqual(revoked, ["blob:old.webm", "blob:next.mp4"]);
  assert(el("controls").hidden);
  assert(!el("broadcast").hidden);
});
test("reject empty, unsupported, oversized dimensions, indefinite and stalled video without a send", () => {
  const { el, control, picker, video, published, revoked, timeout } = bench();
  control.authorize("id");
  picker("empty.mp4", 0)();
  picker("file.txt")();
  assert.equal(video(), undefined);
  for (const [key, value] of [
    ["videoWidth", 5000],
    ["duration", Infinity],
    ["duration", 0],
    ["videoHeight", 0],
  ]) {
    picker()();
    const v = video();
    v[key] = value;
    loaded(v);
    assert(v.removed);
    assert(!el("fileState").textContent.includes("film.mp4"));
  }
  picker()();
  timeout();
  loaded(video());
  el("share").onclick();
  assert.equal(published.length, 0);
  assert.equal(revoked.length, 5);
  assert(el("controls").hidden);
});

test("MKV and MOV require a decoded preview before sharing; discard releases local URL", () => {
  const { el, control, picker, video, published, revoked } = bench();
  control.authorize("current");
  for (const name of ["episode.MKV", "trailer.mov"]) {
    picker(name)();
    el("share").onclick();
    assert(el("controls").hidden);
    loaded(video());
    assert(!el("controls").hidden);
    el("discard").onclick();
    assert.equal(revoked.at(-1), "blob:" + name);
  }
  assert.equal(published.length, 0);
});
