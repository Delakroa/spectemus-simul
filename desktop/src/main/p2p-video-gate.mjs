import { randomUUID } from "node:crypto";
import {
  DATA,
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
export function createVideoBudget(now = () => performance.now()) {
  const recent = [];
  let total = 0,
    parts = 0;
  return (n) => {
    if (!n) return true;
    const time = now();
    while (recent.length && recent[0].time <= time - WINDOW_MS)
      total -= recent.shift().size;
    if (
      total + n > WINDOW_BYTES ||
      recent.length >= WINDOW_PARTS ||
      parts >= MAX_PARTS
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
  post,
  deliver,
  abort,
  ackMs = 5500,
}) {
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
        () => fail(host && !last ? "LINK_LOST" : "MEDIA_FAILED"),
        ackMs,
      ),
    };
    pending.timer.unref();
  }
  function complete(count) {
    if (count < displayed || (pending.last && count > seq)) return fail();
    displayed = count;
    // Neither control traffic nor unsent/unacknowledged chunks extend access.
    if (!pending.last && !progress()) return fail();
    clearTimeout(pending.timer);
    ended = pending.last;
    seq++;
    pending.resolve?.({ displayed });
    pending = undefined;
    return true;
  }
  return {
    id,
    close,
    send(grant, index, data) {
      if (!host || grant !== id || !permitted() || pending || seq !== index)
        return false;
      if (!(data instanceof Uint8Array) || !budget(data.byteLength))
        return fail();
      const kind = data.length ? DATA : END;
      return new Promise((resolve) => {
        try {
          const frame = packet(kind, seq, data);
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
      const part = readPacket(frame);
      if (!part || part.seq !== seq) return fail();
      if (host) {
        if (!pending || part.kind !== ACK) return fail();
        return complete(part.displayed);
      } else {
        if (pending || part.kind === ACK || !budget(part.payload.length))
          return fail();
        begin(part.kind === END);
        try {
          deliver(id, seq, part.payload);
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
        const frame = receipt(seq, count);
        if (!complete(count)) return false;
        post(frame);
        return true;
      } catch {
        return fail();
      }
    },
  };
}
