import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// Synthetic test only. Use media timestamps, not the arrival time of a slice.
// Report complete seconds including holes, never count the partial tail.
export function packetCadence() {
  const counts = [];
  let previous,
    previousKey,
    keyframes = 0,
    maxKeyGap = 0,
    maxGap = 0,
    gapAt;
  return {
    add(line) {
      const [stamp, flags] = line.split(",");
      if (!/^[0-9]+(?:\.[0-9]+)?$/.test(stamp)) return;
      const t = Number(stamp);
      if (t >= 900 || t < previous) return;
      if (flags?.startsWith("K")) {
        keyframes++;
        if (previousKey !== undefined)
          maxKeyGap = Math.max(maxKeyGap, t - previousKey);
        previousKey = t;
      }
      while (counts.length <= Math.floor(t)) counts.push(0);
      counts[Math.floor(t)]++;
      if (previous !== undefined && t - previous > maxGap) {
        maxGap = t - previous;
        gapAt = +previous.toFixed(3);
      }
      previous = t;
    },
    summary() {
      return {
        videoPacketsPerSecond: counts.slice(0, -1),
        maxGapMs: Math.round(maxGap * 1000),
        gapAt,
        keyframes,
        maxKeyGapMs: keyframes > 1 ? Math.round(maxKeyGap * 1000) : null,
      };
    },
  };
}

// Tee synthetic host DATA before the simulated wire. Never record the movie
// to disk, read the guest's traffic, or let a slow probe pace the transport.
export function probeWebM() {
  const cadence = packetCadence();
  const child = spawn(
    "ffprobe",
    [
      "-v",
      "error",
      "-f",
      "matroska",
      "-protocol_whitelist",
      "pipe",
      "-select_streams",
      "v:0",
      "-show_entries",
      "packet=pts_time,flags",
      "-of",
      "csv=p=0",
      "pipe:0",
    ],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
  );
  let stopped = false,
    fault;
  const done = new Promise((resolve) => {
    child.once("error", () => {
      fault = "spawn";
    });
    child.stdin.on("error", () => {
      fault ??= "stdin";
    });
    createInterface({ input: child.stdout }).on("line", cadence.add);
    child.once("close", (code) => {
      stopped = true;
      resolve({ code, fault, ...cadence.summary() });
    });
  });
  return {
    write(data) {
      if (stopped || fault) return;
      if (child.stdin.writableLength > 1024 * 1024) {
        fault = "backlog";
        child.kill();
        return;
      }
      child.stdin.write(data);
    },
    async finish() {
      if (!stopped) child.stdin.end();
      const timeout = setTimeout(() => {
        fault = "timeout";
        child.kill();
      }, 2500);
      try {
        return await done;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
