import { randomUUID } from "node:crypto";
import {
  DATA,
  END,
  ACK,
  MAX_CLIP,
  packet,
  readPacket,
} from "./p2p-video-packet.mjs";

// A new, non-transferable main-process grant per admitted wire. Only one
// fragment can be in flight, including the time spent in the guest decoder.
export function createVideoGate({
  role,
  active,
  post,
  deliver,
  abort,
  ackMs = 5500,
}) {
  const host = role === "host",
    id = randomUUID();
  let seq = 0,
    total = 0,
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
  function fail() {
    close();
    abort();
    return false;
  }
  function begin(last, n, resolve) {
    total += n;
    pending = { last, resolve, timer: setTimeout(fail, ackMs) };
    pending.timer.unref();
  }
  function complete() {
    clearTimeout(pending.timer);
    ended = pending.last;
    seq++;
    pending.resolve?.(true);
    pending = undefined;
  }
  return {
    id,
    close,
    send(grant, index, data) {
      if (!host || grant !== id || !permitted() || pending || seq !== index)
        return false;
      if (!(data instanceof Uint8Array) || total + data.byteLength > MAX_CLIP)
        return fail();
      const kind = data.length ? DATA : END;
      return new Promise((resolve) => {
        try {
          const frame = packet(kind, seq, data);
          begin(kind === END, data.length, resolve);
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
        complete();
      } else {
        if (
          pending ||
          part.kind === ACK ||
          total + part.payload.length > MAX_CLIP
        )
          return fail();
        begin(part.kind === END, part.payload.length);
        try {
          deliver(id, seq, part.payload);
        } catch {
          return fail();
        }
      }
      return true;
    },
    appended(grant, index) {
      if (host || id !== grant || !permitted() || !pending || seq !== index)
        return false;
      try {
        const frame = packet(ACK, seq);
        complete();
        post(frame);
        return true;
      } catch {
        return fail();
      }
    },
  };
}
