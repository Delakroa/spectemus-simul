import { randomUUID } from "node:crypto";
import {
  DATA,
  DEMO,
  END,
  ACK,
  WINDOW_MS,
  WINDOW_BYTES,
  WINDOW_PARTS,
  MAX_PARTS,
  packet,
  receipt,
  readPacket,
} from "./p2p-video-packet.mjs";

// Account across replacement wires, including unacknowledged packets.
export function createVideoBudget(
  now = () => performance.now(),
  continuous = false,
  profile = 4,
) {
  const hd = continuous && profile === 5;
  const recent = [];
  let total = 0,
    parts = 0;
  return (n) => {
    if (!n) return true;
    const time = now();
    while (recent.length && recent[0].time <= time - WINDOW_MS)
      total -= recent.shift().size;
    if (
      total + n > (hd ? 15 * 1024 * 1024 : WINDOW_BYTES) ||
      recent.length >= (hd ? 512 : WINDOW_PARTS) ||
      (!continuous && parts >= MAX_PARTS)
    )
      return false;
    recent.push({ time, size: n });
    total += n;
    parts++;
    return true;
  };
}

// A new, non-transferable main-process grant per admitted wire. Only one
// fragment can be in flight, including the time spent in the guest decoder.
export function createVideoGate({
  role,
  active,
  progress,
  now = () => performance.now(),
  budget = createVideoBudget(now),
  onEnd = () => {},
  onComplete = () => {},
  continuous = false,
  offset = 0,
  post,
  deliver,
  abort,
  ackMs = 5500,
}) {
  const version = continuous ? 4 : 3;
  const host = role === "host",
    id = randomUUID();
  let seq = 0,
    displayed = 0,
    pending,
    closed = false,
    ended = false;
  function permitted() {
    return !closed && !ended && active();
  }
  function close() {
    closed = true;
    clearTimeout(pending?.timer);
    pending?.resolve?.(false);
    pending = undefined;
  }
  function fail(reason = "MEDIA_FAILED") {
    close();
    abort(reason);
    return false;
  }
  function begin(last, resolve) {
    if (last) onEnd();
    pending = {
      last,
      resolve,
      timer: setTimeout(
        // A missing final delivery receipt on a continuous wire is a
        // transport interruption, not evidence that the file is corrupt.
        () =>
          fail(host && (continuous || !last) ? "LINK_LOST" : "MEDIA_FAILED"),
        // v4 confirms END after rendering the buffered tail (at most
        // ten seconds). Keep normal frame timeouts unchanged.
        continuous && last ? ackMs + 11000 : ackMs,
      ),
    };
    pending.timer.unref();
  }
  function complete(count) {
    if (count < displayed || count > seq + (pending.last ? 0 : 1))
      return fail();
    displayed = count;
    // Neither control traffic nor unsent/unacknowledged chunks extend access.
    if (!pending.last && !progress()) return fail();
    clearTimeout(pending.timer);
    ended = pending.last;
    seq++;
    pending.resolve?.({ displayed });
    pending = undefined;
    if (ended) onComplete(offset + seq);
    return true;
  }
  return {
    id,
    close,
    send(grant, index, data, demo = false) {
      if (!host || grant !== id || !permitted() || pending || seq !== index)
        return false;
      if (!(data instanceof Uint8Array) || !budget(data.byteLength))
        return fail();
      if (
        typeof demo !== "boolean" ||
        (demo && (!continuous || seq !== 0 || !data.length)) ||
        (!seq && !data.length)
      )
        return fail();
      const kind = data.length ? (demo ? DEMO : DATA) : END;
      return new Promise((resolve) => {
        try {
          const frame = packet(kind, offset + seq, data, version);
          begin(kind === END, resolve);
          post(frame);
        } catch {
          resolve(false);
          fail();
        }
      });
    },
    receive(frame) {
      if (!permitted()) return false;
      const part = readPacket(frame, version);
      if (!part || part.seq !== offset + seq) return fail();
      if (host) {
        if (!pending || part.kind !== ACK) return fail();
        return complete(part.displayed);
      } else {
        if (
          pending ||
          part.kind === ACK ||
          (part.kind === END && !seq) ||
          (part.kind === DEMO && seq !== 0) ||
          !budget(part.payload.length)
        )
          return fail();
        begin(part.kind === END);
        try {
          if (continuous) deliver(id, seq, part.payload, part.kind === DEMO);
          else deliver(id, seq, part.payload);
        } catch {
          return fail();
        }
      }
      return true;
    },
    appended(grant, index, count = 0) {
      if (host || id !== grant || !permitted() || !pending || seq !== index)
        return false;
      try {
        const frame = receipt(offset + seq, count, version);
        if (!complete(count)) return false;
        post(frame);
        return true;
      } catch {
        return fail();
      }
    },
  };
}
