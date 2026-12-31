import {
  END,
  ACK,
  ROOM_MEDIA_VERSION,
  readPacket,
} from "../main/p2p-video-packet.mjs";

export const P2P_VERSION = "0.8.0-rc.4";
export const P2P_BUILD =
  P2P_VERSION + " · SPS-776 · профиль " + ROOM_MEDIA_VERSION;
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
  let screen,
    route,
    lastAckMs,
    peakAckMs,
    speed,
    bytes = 0,
    measuredAt;
  const sentAt = new Map();
  function clearSample() {
    sentAt.clear();
    screen = route = lastAckMs = peakAckMs = speed = undefined;
    bytes = 0;
    measuredAt = performance.now();
  }
  let role = "none",
    generation = 0,
    attempts = 0,
    delivered = 0,
    displayed = 0,
    stage = "START",
    lastStop = "NONE",
    lastStopDetail,
    movies = 0,
    network,
    lastSample = 0;
  function summary() {
    return {
      build: P2P_BUILD,
      protocol: ROOM_MEDIA_VERSION,
      platform: process.platform,
      arch: process.arch,
      role,
      stage,
      attempts,
      lastStop,
      ...(lastStopDetail && { lastStopDetail }),
      ...(network && { network }),
      ...(route && { route }),
      ...(screen && { screen }),
      ...(lastAckMs !== undefined && { lastAckMs, peakAckMs }),
      ...(speed !== undefined && { videoKbps: speed }),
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
          lastStopDetail = undefined;
          stage = "WAITING_FOR_NETWORK_APPROVAL";
          log();
        }
      } else if (reasons.has(phase)) {
        if (stage === "STOPPED" && lastStop === phase) return;
        ++generation;
        stage = "STOPPED";
        lastStop = phase;
        lastStopDetail = route;
        log();
      } else if (
        ["RECOVERING", "WAITING", "PENDING", "RECEIPT"].includes(phase) &&
        stage !== phase
      ) {
        // A wire-originated failure has already set STOPPED. The local
        // media gate instead publishes RECOVERING before closing the wire.
        // Don't attribute that interruption to an earlier ICE failure.
        if (
          phase === "RECOVERING" &&
          ["ADMITTED", "TRANSFER", "DELIVERED"].includes(stage)
        ) {
          lastStop = "LINK_LOST";
          lastStopDetail = "MEDIA_INTERRUPTED";
        }
        stage = phase;
        log();
      }
    },
    leave() {
      if (stage === "STOPPED") return;
      ++generation;
      stage = "STOPPED";
      lastStop = "LOCAL_LEAVE";
      lastStopDetail = undefined;
      log();
    },
    sample(values) {
      if (
        !["ADMITTED", "TRANSFER", "DELIVERED"].includes(stage) ||
        !Array.isArray(values) ||
        values.length !== 6
      )
        return false;
      const limits = [4096, 4096, 240, 60000, 10000000, 10000000];
      for (let i = 0; i < limits.length; i++) {
        if (
          !Number.isInteger(values[i]) ||
          values[i] < 0 ||
          values[i] > limits[i]
        )
          return false;
      }
      const [width, height, fps, bufferMs, dropped, waits] = values;
      screen = { width, height, fps, bufferMs, dropped, waits };
      return { lastAckMs, peakAckMs, videoKbps: speed };
    },
    select(next) {
      clearSample();
      if (next !== "host" && next !== "guest") throw Error("BAD_ROLE");
      role = next;
      generation++;
      stage = "READY";
      lastStop = "NONE";
      lastStopDetail = undefined;
      network = undefined;
      movies = attempts = delivered = displayed = 0;
      log();
    },
    connect(open, options) {
      clearSample();
      attempts++;
      const current = ++generation;
      network = undefined;
      stage = "SEARCHING";
      delivered = displayed = 0;
      let endSeq;
      log();
      const wire = open({
        ...options,
        onObservation(value) {
          if (current !== generation) return;
          if (
            [
              "PAIR_CHANGED",
              "PAIR_UNSTABLE",
              "BINDING_CHANGED",
              "LEASE_CHANGED",
              "LEASE_CHECK_FAILED",
              "PAIR_UNVERIFIED",
              "RECHECK_TIMEOUT",
              "VALIDATION_FAILED",
              "PEER_LEFT",
              "TRANSPORT_DOWN",
              "MEDIA_QUEUE_TIMEOUT",
            ].includes(value)
          )
            route = value;
        },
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
            if (stage !== "RECOVERING" || reason !== "CLOSED") {
              lastStop = reasons.has(reason) ? reason : "UNKNOWN";
              lastStopDetail = route;
              stage = "STOPPED";
            }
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
      function record(frame) {
        const part = readPacket(frame, 4);
        if (!part) return;
        if (part.kind === END) endSeq = part.seq;
        const now = performance.now();
        if (part.kind !== ACK) {
          if (part.kind !== END) {
            if (role === "host") sentAt.set(part.seq, now);
            bytes += part.payload.length;
            if (now - measuredAt >= 2000) {
              speed = Math.round((bytes * 8) / (now - measuredAt));
              measuredAt = now;
              bytes = 0;
            }
          }
          return;
        }
        if (sentAt.has(part.seq)) {
          lastAckMs = Math.round(now - sentAt.get(part.seq));
          peakAckMs = Math.max(peakAckMs ?? 0, lastAckMs);
          sentAt.delete(part.seq);
        }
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
