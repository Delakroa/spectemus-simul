import { ACK, readPacket } from "../main/p2p-video-packet.mjs";

const reasons = new Set([
  "ROUTE_CHANGED",
  "NOT_DIRECT",
  "DENIED",
  "NO_PATH",
  "INVALID_RESPONSE",
  "NO_DTLS",
  "NO_CERTIFICATE",
  "SAME_CERTIFICATE",
  "NO_PEER_ROUTE",
  "MEDIA_FAILED",
  "PEER_LEFT",
  "LINK_LOST",
  "CLOSED",
]);

// Never serialize the room, IPC arguments, WebRTC stats, or a raw error.
export function previewDiagnostics() {
  let role = "none",
    generation = 0,
    attempts = 0,
    delivered = 0,
    displayed = 0,
    stage = "START",
    lastStop = "NONE";
  return {
    select(next) {
      if (next !== "host" && next !== "guest") throw Error("BAD_ROLE");
      role = next;
      generation++;
      stage = "READY";
      lastStop = "NONE";
      attempts = delivered = displayed = 0;
    },
    connect(open, options) {
      attempts++;
      const current = ++generation;
      stage = "SEARCHING";
      delivered = displayed = 0;
      const wire = open({
        ...options,
        onClose(reason) {
          if (current === generation) {
            generation++;
            lastStop = reasons.has(reason) ? reason : "UNKNOWN";
            stage = "STOPPED";
          }
          options.onClose(reason);
        },
        receive(bytes) {
          const accepted = options.receive(bytes);
          if (accepted && current === generation && role === "host")
            record(bytes);
          return accepted;
        },
      });
      function record(bytes) {
        const part = readPacket(bytes);
        if (part?.kind !== ACK) return;
        stage = "TRANSFER";
        delivered++;
        displayed = part.displayed;
      }
      return {
        ...wire,
        enableMedia() {
          wire.enableMedia();
          if (current === generation) stage = "ADMITTED";
        },
        post(bytes) {
          wire.post(bytes);
          if (current === generation && role === "guest") record(bytes);
        },
      };
    },
    report() {
      return JSON.stringify(
        {
          build: "SPS-764",
          protocol: 3,
          platform: process.platform,
          arch: process.arch,
          role,
          stage,
          attempts,
          lastStop,
          acknowledgements: delivered,
          displayedPrefix: displayed,
        },
        null,
        2,
      );
    },
  };
}
