import { END, ACK, readPacket } from "../main/p2p-video-packet.mjs";

export const P2P_VERSION = "0.8.0-rc.2";
export const P2P_BUILD = P2P_VERSION + " · SPS-774";
const reasons = new Set([
  "ROUTE_CHANGED",
  "NOT_DIRECT",
  "DENIED",
  "NO_PATH",
  "NO_DIRECT_PATH",
  "INVALID_RESPONSE",
  "NO_DTLS",
  "NO_CERTIFICATE",
  "SAME_CERTIFICATE",
  "NO_PEER_ROUTE",
  "MEDIA_FAILED",
  "PEER_LEFT",
  "LINK_LOST",
  "CLOSED",
  "TIMEOUT",
  "RECOVERY_TIMEOUT",
  "DECLINED",
]);

// Never serialize the room, IPC arguments, WebRTC stats, or a raw error.
export function previewDiagnostics(write = () => {}) {
  let role = "none",
    generation = 0,
    attempts = 0,
    delivered = 0,
    displayed = 0,
    stage = "START",
    lastStop = "NONE",
    movies = 0,
    network,
    lastSample = 0;
  function summary() {
    return {
      build: P2P_BUILD,
      protocol: 4,
      platform: process.platform,
      arch: process.arch,
      role,
      stage,
      attempts,
      lastStop,
      ...(network && { network }),
      acknowledgements: delivered,
      displayedPrefix: displayed,
      completedTransfers: movies,
    };
  }
  function log() {
    lastSample = Date.now();
    try {
      write({ at: new Date(lastSample).toISOString(), ...summary() });
    } catch {
      /* Diagnostics cannot block playback or cleanup. */
    }
  }
  return {
    observe({ connection: { phase, routeRequestId, retrying } }) {
      if (phase === "SEARCHING" && retrying && stage === "STOPPED") {
        stage = "RETRYING";
        log();
      } else if (phase === "RECOVERING" && routeRequestId) {
        if (stage !== "WAITING_FOR_NETWORK_APPROVAL") {
          // A preflight stopped before discovery. Ignore its internal
          // CLOSED callback and retain the actual reason for pausing.
          ++generation;
          if (stage === "SEARCHING" && attempts > 0) attempts--;
          lastStop = "ROUTE_CHANGED";
          stage = "WAITING_FOR_NETWORK_APPROVAL";
          log();
        }
      } else if (reasons.has(phase)) {
        if (stage === "STOPPED" && lastStop === phase) return;
        ++generation;
        stage = "STOPPED";
        lastStop = phase;
        log();
      } else if (
        ["RECOVERING", "WAITING", "PENDING", "RECEIPT"].includes(phase) &&
        stage !== phase
      ) {
        stage = phase;
        log();
      }
    },
    leave() {
      if (stage === "STOPPED") return;
      ++generation;
      stage = "STOPPED";
      lastStop = "LOCAL_LEAVE";
      log();
    },
    select(next) {
      if (next !== "host" && next !== "guest") throw Error("BAD_ROLE");
      role = next;
      generation++;
      stage = "READY";
      lastStop = "NONE";
      network = undefined;
      movies = attempts = delivered = displayed = 0;
      log();
    },
    connect(open, options) {
      attempts++;
      const current = ++generation;
      network = undefined;
      stage = "SEARCHING";
      delivered = displayed = 0;
      let endSeq;
      log();
      const wire = open({
        ...options,
        onNetwork(value) {
          if (
            current !== generation ||
            !["SEARCHING", "RECOVERING"].includes(stage)
          )
            return;
          if (
            (value === "ICE_CHECKING" && !network) ||
            (network === "ICE_CHECKING" &&
              ["ICE_REPLY", "ICE_UNANSWERED"].includes(value))
          ) {
            network = value;
            log();
          }
        },
        onClose(reason) {
          if (current === generation) {
            generation++;
            lastStop = reasons.has(reason) ? reason : "UNKNOWN";
            stage = "STOPPED";
            log();
          }
          options.onClose(reason);
        },
        receive(bytes) {
          const accepted = options.receive(bytes);
          if (accepted && current === generation) record(bytes);
          return accepted;
        },
      });
      function record(bytes) {
        const part = readPacket(bytes, 4);
        if (!part) return;
        if (part.kind === END) endSeq = part.seq;
        if (part.kind !== ACK) return;
        const first = stage !== "TRANSFER";
        stage = "TRANSFER";
        delivered++;
        displayed = part.displayed;
        if (endSeq === part.seq) {
          endSeq = undefined;
          movies++;
          stage = "DELIVERED";
          log();
        } else if (first || Date.now() - lastSample >= 10000) log();
      }
      return {
        ...wire,
        enableMedia() {
          wire.enableMedia();
          if (current === generation) {
            network = undefined;
            stage = "ADMITTED";
            log();
          }
        },
        post(bytes) {
          wire.post(bytes);
          if (current === generation) record(bytes);
        },
      };
    },
    report() {
      return JSON.stringify(summary(), null, 2);
    },
  };
}
