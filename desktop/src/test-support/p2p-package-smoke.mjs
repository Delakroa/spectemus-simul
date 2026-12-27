import { P2P_BUILD, P2P_VERSION } from "../preview/diagnostics.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const mac = process.platform === "darwin";
assert(
  mac
    ? process.arch === "arm64"
    : process.platform === "win32" && process.arch === "x64",
);
const product = "Spectemus Simul P2P RC";
const dist = fileURLToPath(new URL("../../release/p2p/", import.meta.url));
const suffix = mac ? "-mac-arm64.zip" : "-win-x64.zip";
const archives = readdirSync(dist).filter(
  (name) => name === "Spectemus-Simul-P2P-" + P2P_VERSION + suffix,
);
assert.equal(archives.length, 1, "Expected a single P2P preview archive");
const zip = join(dist, archives[0]);
const scratch = mkdtempSync(join(tmpdir(), "spectemus-p2p-check-"));
const profile = join(scratch, "preview profile");
try {
  const run = (cmd, args) =>
    execFileSync(cmd, args, { timeout: 60000, stdio: "inherit" });
  if (mac) {
    run("/usr/bin/ditto", ["-x", "-k", zip, scratch]);
    run("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      join(scratch, product + ".app"),
    ]);
  } else run("tar.exe", ["-xf", zip, "-C", scratch]);
  const executable = mac
    ? join(scratch, product + ".app", "Contents/MacOS", product)
    : join(scratch, product + ".exe");
  run(executable, ["--user-data-dir=" + profile, "--p2p-preview-check"]);
  assert.equal(
    readFileSync(join(profile, "preview-check.ok"), "utf8"),
    P2P_BUILD,
  );
  console.log(
    "PASS: extracted preview, role selection, host QR, guest verification, offline, no sidecars",
  );
} finally {
  rmSync(scratch, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 250,
  });
}
