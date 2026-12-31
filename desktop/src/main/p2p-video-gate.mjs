import { randomUUID } from "node:crypto";
import {
  DATA,
  DEMO,
  END,
  ACK,
  MEDIA_WINDOW,
  ROOM_MEDIA_VERSION,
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
  const hd = continuous && [5, 6, ROOM_MEDIA_VERSION].includes(profile);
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

// Admission owns a bounded window. Only the head reaches the decoder; only a
// matching acknowledgement advances the displayed frontier. END is a barrier.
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
    endedInput = false,
    closed = false,
    ended = false;
  const pending = [],
    limit = continuous ? MEDIA_WINDOW : 1;
  function permitted() {
    return !closed && !ended && active();
  }
  function close() {
    closed = true;
    for (const item of pending.splice(0)) {
      clearTimeout(item.timer);
      item.resolve?.(false);
    }
  }
  function fail(reason = "MEDIA_FAILED") {
    close();
    abort(reason);
    return false;
  }
  function begin(last, resolve, part) {
    if (last) {
      endedInput = true;
      onEnd();
    }
    const item = { part, last, resolve };
    pending.push(item);
    if (pending.length === 1) arm(item);
  }
  // Only the head can be acknowledged. Later parts have not even reached
  // the decoder; bound the interval without progress, not the entire batch.
  function arm(item) {
    const { last } = item;
    item.timer = setTimeout(
      // A missing final delivery receipt on a continuous wire is a
      // transport interruption, not evidence that the file is corrupt.
      () => fail(host && (continuous || !last) ? "LINK_LOST" : "MEDIA_FAILED"),
      // v4 confirms END after rendering the buffered tail (at most
      // ten seconds). Keep normal frame timeouts unchanged.
      continuous && last ? ackMs + 11000 : ackMs,
    );
    item.timer.unref();
  }
  function deliverHead() {
    const { part } = pending[0];
    if (continuous) deliver(id, seq, part.payload, part.kind === DEMO);
    else deliver(id, seq, part.payload);
  }
  function complete(count) {
    const head = pending[0];
    if (count < displayed || count > seq + (head.last ? 0 : 1)) return fail();
    displayed = count;
    // Neither control traffic nor unsent/unacknowledged chunks extend access.
    if (!head.last && !progress(displayed)) return fail();
    clearTimeout(head.timer);
    pending.shift();
    if (pending.length) arm(pending[0]);
    ended = head.last;
    seq++;
    head.resolve?.({ displayed });
    if (ended) onComplete(offset + seq);
    return true;
  }
  return {
    id,
    close,
    send(grant, index, data, demo = false) {
      if (
        !host ||
        grant !== id ||
        !permitted() ||
        endedInput ||
        pending.length >= limit ||
        seq + pending.length !== index
      )
        return false;
      if (!(data instanceof Uint8Array) || !budget(data.byteLength))
        return fail();
      if (
        typeof demo !== "boolean" ||
        (demo && (!continuous || index !== 0 || !data.length)) ||
        (!data.length && (!index || pending.length))
      )
        return fail();
      const kind = data.length ? (demo ? DEMO : DATA) : END;
      return new Promise((resolve) => {
        try {
          const frame = packet(kind, offset + index, data, version);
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
      if (!part || part.seq !== offset + seq + (host ? 0 : pending.length))
        return fail();
      if (host) {
        if (!pending.length || part.kind !== ACK) return fail();
        return complete(part.displayed);
      } else {
        if (
          endedInput ||
          pending.length >= limit ||
          part.kind === ACK ||
          (part.kind === END && (!seq || pending.length)) ||
          (part.kind === DEMO && (seq !== 0 || pending.length)) ||
          !budget(part.payload.length)
        )
          return fail();
        begin(part.kind === END, undefined, part);
        try {
          if (pending.length === 1) deliverHead();
        } catch {
          return fail();
        }
      }
      return true;
    },
    appended(grant, index, count = 0) {
      if (
        host ||
        id !== grant ||
        !permitted() ||
        !pending.length ||
        seq !== index
      )
        return false;
      try {
        const frame = receipt(offset + seq, count, version);
        if (!complete(count)) return false;
        post(frame);
        if (pending.length && permitted()) deliverHead();
        return true;
      } catch {
        return fail();
      }
    },
  };
}
