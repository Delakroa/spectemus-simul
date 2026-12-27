import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { P2P_BUILD } from "../preview/diagnostics.mjs";

const target = process.argv[2];
assert(target && process.argv.length === 3);
const dev = target === "--dev";
const executable = dev ? (await import("electron")).default : resolve(target);
const scratch = mkdtempSync(join(tmpdir(), "spectemus-unified-"));
try {
  execFileSync(
    executable,
    [
      ...(dev ? ["."] : []),
      "--user-data-dir=" + scratch,
      "--spectemus-desktop-check",
    ],
    { timeout: 45000, stdio: "inherit" },
  );
  assert.equal(
    readFileSync(join(scratch, "desktop-check.ok"), "utf8"),
    P2P_BUILD,
  );
  console.log(
    "OK: " +
      P2P_BUILD +
      " offline host, guest, QR, LAN selection and switching guard",
  );
} finally {
  rmSync(scratch, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 250,
  });
}
