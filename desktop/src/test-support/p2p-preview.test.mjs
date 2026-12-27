import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { previewDiagnostics } from "../preview/diagnostics.mjs";
import { receipt, packet, DATA } from "../main/p2p-video-packet.mjs";

function attach(stats) {
  let handlers;
  const wire = stats.connect(
    (options) => {
      handlers = options;
      return { enableMedia() {}, post() {} };
    },
    {
      config: { name: "private", link: "private", room: "private" },
      onClose() {},
      receive: () => true,
    },
  );
  return { wire, handlers };
}

test("preview reports only counters and fixed codes, not a room or payload", () => {
  const stats = previewDiagnostics();
  assert.throws(() => stats.select("private"));
  stats.select("host");
  const { wire, handlers } = attach(stats);
  wire.enableMedia();
  const report = () => JSON.parse(stats.report());
  assert.equal(report().stage, "ADMITTED");
  handlers.receive(receipt(0, 0));
  handlers.receive(receipt(1, 1));
  assert.equal(report().stage, "TRANSFER");
  handlers.onClose("private");
  assert.deepEqual(report(), {
    build: "SPS-765",
    protocol: 3,
    platform: process.platform,
    arch: process.arch,
    role: "host",
    stage: "STOPPED",
    attempts: 1,
    lastStop: "UNKNOWN",
    acknowledgements: 2,
    displayedPrefix: 1,
  });
  assert(!stats.report().includes("private"));
});

test("late control and media callbacks cannot overwrite a new role or recovery", () => {
  const stats = previewDiagnostics();
  const report = () => JSON.parse(stats.report());
  stats.select("host");
  const old = attach(stats);
  stats.select("guest");
  const guest = attach(stats);
  guest.wire.enableMedia();
  guest.handlers.receive(packet(DATA, 0, Uint8Array.of(42)));
  guest.wire.post(receipt(0, 0));
  old.handlers.onClose("DENIED");
  old.wire.enableMedia();
  assert.equal(report().stage, "TRANSFER");
  assert.equal(report().acknowledgements, 1);
  guest.handlers.onClose("ROUTE_CHANGED");
  const fresh = attach(stats);
  fresh.wire.enableMedia();
  guest.wire.post(receipt(1, 1));
  guest.handlers.onClose("LINK_LOST");
  assert.equal(report().lastStop, "ROUTE_CHANGED");
  assert.equal(report().stage, "ADMITTED");
  assert.equal(report().attempts, 2);
  assert.equal(report().acknowledgements, 0);
});

test("preview and ordinary desktop do not share startup, profile or output", () => {
  const read = (path) =>
    JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const preview = read("../preview/builder.json"),
    normal = read("../../package.json");
  assert.notEqual(normal.build.appId, preview.appId);
  assert.notEqual(normal.build.productName, preview.productName);
  assert.notEqual(normal.name, preview.extraMetadata.name);
  assert.equal(normal.main, "src/main/main.mjs");
  assert.deepEqual(normal.build.files, [
    "src/main/**/*",
    "src/preview/diagnostics.mjs",
    "dist/p2p-wire.{js,html}",
    "dist/room.{js,html,css}",
  ]);
  assert.equal(preview.extraMetadata.main, "src/preview/start.mjs");
  assert.equal(preview.extraMetadata.productName, preview.productName);
  assert.equal(preview.directories.output, "release/p2p");
  assert.equal(preview.mac.identity, "-");
  assert.equal(preview.win.signExecutable, false);
  assert(!preview.extraResources);
  assert(
    normal.build.mac.forceCodeSigning && normal.build.win.forceCodeSigning,
  );
});
