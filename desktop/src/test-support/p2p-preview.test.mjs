import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { diagnosticJournal } from "../main/p2p-journal.mjs";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import {
  previewDiagnostics,
  P2P_BUILD,
  P2P_VERSION,
} from "../preview/diagnostics.mjs";
import { receipt, packet, END, DATA } from "../main/p2p-video-packet.mjs";
import { packetCadence } from "./p2p-cadence.mjs";

test("bench: count pre-wire frames by media time, including complete empty seconds", () => {
  const c = packetCadence();
  for (const line of [
    "N/A",
    "0.024",
    "0.065",
    "1.000",
    "1.999",
    "3.100",
    "3.14",
  ])
    c.add(line);
  assert.deepEqual(c.summary(), {
    videoPacketsPerSecond: [2, 2, 0],
    maxGapMs: 1101,
    gapAt: 1.999,
    keyframes: 0,
    maxKeyGapMs: null,
  });
});

test("bench: measure actual WebM keyframe cadence independently of recorder slices", () => {
  const c = packetCadence();
  for (const packet of [
    "0.000,K__",
    "0.042,___",
    "0.541,K_",
    "0.2,K_",
    "1.041,K__",
  ])
    c.add(packet);
  assert.equal(c.summary().keyframes, 3);
  assert.equal(c.summary().maxKeyGapMs, 541);
  assert.deepEqual(c.summary().videoPacketsPerSecond, [3]);
});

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
  handlers.receive(receipt(0, 0, 4));
  handlers.receive(receipt(1, 1, 4));
  assert.equal(report().stage, "TRANSFER");
  handlers.onClose("private");
  assert.deepEqual(report(), {
    build: P2P_BUILD,
    protocol: 7,
    platform: process.platform,
    arch: process.arch,
    role: "host",
    stage: "STOPPED",
    attempts: 1,
    lastStop: "UNKNOWN",
    acknowledgements: 2,
    displayedPrefix: 1,
    completedTransfers: 0,
  });
  assert(!stats.report().includes("private"));
});

test("only fixed ICE stages for the current attempt reach diagnostics", () => {
  const stats = previewDiagnostics();
  stats.select("guest");
  const old = attach(stats);
  old.handlers.onNetwork("private");
  assert(!stats.report().includes("private"));
  old.handlers.onNetwork("ICE_CHECKING");
  old.handlers.onNetwork("ICE_UNANSWERED");
  assert.equal(JSON.parse(stats.report()).network, "ICE_UNANSWERED");
  old.handlers.onClose("NO_DIRECT_PATH");
  stats.observe({ connection: { phase: "SEARCHING", retrying: true } });
  assert.equal(JSON.parse(stats.report()).stage, "RETRYING");
  const fresh = attach(stats);
  old.handlers.onNetwork("ICE_CHECKING");
  assert.equal(JSON.parse(stats.report()).network, undefined);
  fresh.handlers.onNetwork("ICE_CHECKING");
  fresh.wire.enableMedia();
  assert.equal(JSON.parse(stats.report()).network, undefined);
});

test("route failures preserve only a fixed, current reason through closure", () => {
  const stats = previewDiagnostics();
  stats.select("host");
  for (const reason of [
    "PAIR_CHANGED",
    "PAIR_UNSTABLE",
    "BINDING_CHANGED",
    "LEASE_CHANGED",
    "LEASE_CHECK_FAILED",
    "MEDIA_QUEUE_TIMEOUT",
  ]) {
    const { handlers } = attach(stats);
    handlers.onObservation(reason);
    handlers.onObservation("private");
    handlers.onClose("ROUTE_CHANGED");
    handlers.onObservation("PEER_LEFT");
    assert.equal(JSON.parse(stats.report()).route, reason);
    assert(!stats.report().includes("private"));
  }
});

test("the last stop includes its own route detail after reconnect, never the previous room's", () => {
  const stats = previewDiagnostics();
  const report = () => JSON.parse(stats.report());
  stats.select("host");
  const old = attach(stats);
  old.handlers.onObservation("RECHECK_TIMEOUT");
  old.handlers.onClose("NOT_DIRECT");
  const next = attach(stats);
  next.wire.enableMedia();
  old.handlers.onObservation("PEER_LEFT");
  assert.equal(report().route, undefined);
  assert.equal(report().lastStop, "NOT_DIRECT");
  assert.equal(report().lastStopDetail, "RECHECK_TIMEOUT");
  next.handlers.onObservation("private");
  next.handlers.onClose("LINK_LOST");
  assert.equal(report().lastStopDetail, undefined);
  const third = attach(stats);
  third.handlers.onObservation("PAIR_CHANGED");
  third.handlers.onClose("ROUTE_CHANGED");
  stats.select("guest");
  assert.equal(report().lastStopDetail, undefined);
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
  guest.handlers.receive(packet(DATA, 0, Uint8Array.of(42), 4));
  guest.wire.post(receipt(0, 0, 4));
  old.handlers.onClose("DENIED");
  old.wire.enableMedia();
  assert.equal(report().stage, "TRANSFER");
  assert.equal(report().acknowledgements, 1);
  guest.handlers.onClose("ROUTE_CHANGED");
  const fresh = attach(stats);
  fresh.wire.enableMedia();
  guest.wire.post(receipt(1, 1, 4));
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
  assert.equal(normal.version, P2P_VERSION);
  assert.deepEqual(normal.build.files, [
    "src/main/**/*",
    "!src/main/*.test.mjs",
    "src/preview/diagnostics.mjs",
    "src/preview/self-check.mjs",
    "dist/p2p-wire.{js,html}",
    "dist/room.{js,html,css}",
  ]);
  assert.equal(preview.extraMetadata.version, P2P_VERSION);
  assert(P2P_BUILD.startsWith(P2P_VERSION + " · SPS-"));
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

test("journal records completed transfers and actual timeout without room or media data", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "spectemus-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stats = previewDiagnostics(diagnosticJournal(dir));
  stats.select("host");
  const { wire, handlers } = attach(stats);
  wire.enableMedia();
  wire.post(packet(DATA, 0, new TextEncoder().encode("private"), 4));
  handlers.receive(receipt(0, 0, 4));
  wire.post(packet(END, 1, new Uint8Array(), 4));
  handlers.receive(receipt(1, 1, 4));
  handlers.onClose("CLOSED");
  stats.observe({ connection: { phase: "RECOVERY_TIMEOUT", link: "private" } });
  stats.leave();
  const log = readFileSync(join(dir, "p2p-diagnostics.jsonl"), "utf8");
  assert(!log.includes("private"));
  const rows = log
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert(
    rows.some(
      (row) => row.stage === "DELIVERED" && row.completedTransfers === 1,
    ),
  );
  assert.equal(rows.at(-1).lastStop, "RECOVERY_TIMEOUT");
  assert.equal(JSON.parse(stats.report()).lastStop, "RECOVERY_TIMEOUT");
});

test("local media interruption cannot inherit the previous wire's route failure", () => {
  const stats = previewDiagnostics();
  stats.select("host");
  const old = attach(stats);
  old.handlers.onObservation("PAIR_CHANGED");
  old.handlers.onClose("ROUTE_CHANGED");
  stats.observe({ connection: { phase: "RECOVERING" } });
  assert.equal(JSON.parse(stats.report()).lastStopDetail, "PAIR_CHANGED");
  const current = attach(stats);
  current.wire.enableMedia();
  current.handlers.receive(receipt(0, 0, 4));
  stats.observe({ connection: { phase: "RECOVERING" } });
  current.handlers.onClose("CLOSED");
  attach(stats);
  const report = JSON.parse(stats.report());
  assert.equal(report.lastStop, "LINK_LOST");
  assert.equal(report.lastStopDetail, "MEDIA_INTERRUPTED");
});
test("closing the old wire during congestion preserves a pending recovery", () => {
  const stats = previewDiagnostics();
  stats.select("host");
  const { handlers } = attach(stats);
  stats.observe({ connection: { phase: "RECOVERING" } });
  handlers.onClose("CLOSED");
  assert.equal(JSON.parse(stats.report()).stage, "RECOVERING");
});
test("late wire teardown cannot replace the timeout with CLOSED", () => {
  const stats = previewDiagnostics();
  stats.select("guest");
  const { handlers } = attach(stats);
  stats.observe({ connection: { phase: "TIMEOUT" } });
  handlers.onClose("CLOSED");
  assert.equal(JSON.parse(stats.report()).lastStop, "TIMEOUT");
});
