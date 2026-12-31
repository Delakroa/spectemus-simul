import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureRoomRendering } from "./together-rendering.mjs";

function application(t) {
  const dir = mkdtempSync(join(tmpdir(), "spectemus-rendering-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const switches = [];
  return {
    dir,
    switches,
    app: {
      getPath: () => dir,
      commandLine: {
        hasSwitch: (name) => switches.includes(name),
        appendSwitch: (name) => switches.push(name),
      },
    },
  };
}

test("non-Windows clients never read the setting or change rendering", () => {
  for (const platform of ["darwin", "linux"])
    assert.equal(configureRoomRendering(null, { platform }), undefined);
});

test("Windows uses the compatible output by default and persists opt-out only on restart", (t) => {
  const { app, switches } = application(t);
  function launch(expected) {
    switches.length = 0;
    const option = configureRoomRendering(app, {
      platform: "win32",
    });
    assert.equal(option.checked, expected);
    assert.equal(option.enabled, true);
    assert.deepEqual(
      switches,
      expected ? ["disable-gpu", "disable-gpu-compositing"] : [],
    );
    return option;
  }
  const first = launch(true);
  first.click({ checked: false });
  assert.equal(switches.length, 2);
  const second = launch(false);
  second.click({ checked: true });
  launch(true);
});

test("an explicit switch wins and is not appended twice", (t) => {
  const { app, switches } = application(t);
  switches.push("disable-gpu");
  const option = configureRoomRendering(app, { platform: "win32" });
  assert.equal(option.checked, true);
  assert.equal(option.enabled, false);
  assert.equal(switches.length, 1);
});

test("unexpected preference content survives and failed saves restore the checkbox", (t) => {
  const { app, switches, dir } = application(t);
  const path = join(dir, "room-rendering-override");
  writeFileSync(path, "unexpected");
  const errors = [];
  const option = configureRoomRendering(app, {
    platform: "win32",
    onError: (message) => errors.push(message),
  });
  const item = { checked: false };
  option.click(item);
  assert.equal(item.checked, true);
  assert.equal(errors.length, 1);
  assert.deepEqual(switches, ["disable-gpu", "disable-gpu-compositing"]);
  assert.equal(readFileSync(path, "utf8"), "unexpected");
});

test("a composition switch alone does not force the software profile or duplicate a switch", (t) => {
  const { app, switches } = application(t);
  switches.push("disable-gpu-compositing");
  const option = configureRoomRendering(app, { platform: "win32" });
  assert.equal(option.enabled, true);
  assert.deepEqual(switches, ["disable-gpu-compositing", "disable-gpu"]);
});
