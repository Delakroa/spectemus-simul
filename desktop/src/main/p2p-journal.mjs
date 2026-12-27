import { appendFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

// Input is the fixed, redacted projection from previewDiagnostics only.
// Two small local files; no rotation timer or dependency on network storage.
export function diagnosticJournal(dir) {
  const path = join(dir, "p2p-diagnostics.jsonl");
  return (row) => {
    try {
      const line = JSON.stringify(row) + "\n";
      if (
        (statSync(path, { throwIfNoEntry: false })?.size ?? 0) +
          Buffer.byteLength(line) >
        256 * 1024
      )
        renameSync(path, path + ".1");
      appendFileSync(path, line, { mode: 0o600 });
    } catch {
      /* The room must keep working on read-only or full disks. */
    }
  };
}
