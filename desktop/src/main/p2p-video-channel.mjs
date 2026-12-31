import {
  ACK,
  MEDIA_WINDOW,
  readPacket,
  MAX_PAYLOAD,
} from "./p2p-video-packet.mjs";

export function prepareVideo(pc, role, stop, continuous = false, observe) {
  const version = continuous ? 4 : 3;
  const channel = pc.createDataChannel("spectemus-video-v" + version, {
    id: 44,
    ordered: true,
    negotiated: true,
  });
  channel.binaryType = "arraybuffer";
  const reject = () => stop("MEDIA_FAILED");
  channel.onmessage = reject;
  channel.onerror = channel.onclose = () => stop("LINK_LOST");
  return {
    connect(api, verify, active) {
      let open = false,
        leaving = false;
      // The control channel has a bounded grace period for its own checked
      // leave. No pending media may be sent or interrupt that notification.
      api.onLeave?.(() => {
        leaving = true;
      });
      api.onEnable(() => {
        if (active()) open = true;
      });
      function valid(bytes, outbound) {
        const part = readPacket(bytes, version);
        const expectPayload = outbound ? role === "host" : role === "guest";
        return (
          open &&
          active() &&
          part &&
          (expectPayload ? part.kind !== ACK : part.kind === ACK)
        );
      }
      // One route check covers only a snapshot of already queued parts.
      // Messages arriving while it is pending require their own fresh check.
      const limit = continuous ? MEDIA_WINDOW : 1;
      const highWater = 96 * 1024;
      function ordered(outbound) {
        const queue = [];
        let busy = 0,
          draining = false;
        return async (bytes) => {
          if (leaving) return;
          if (!active()) return stop("LINK_LOST");
          if (!valid(bytes, outbound) || busy + queue.length >= limit)
            return reject();
          queue.push(bytes);
          if (draining) return;
          draining = true;
          try {
            while (queue.length) {
              const batch = queue.splice(0);
              busy = batch.length;
              if (continuous && outbound) {
                for (
                  let i = 0;
                  !leaving &&
                  active() &&
                  channel.bufferedAmount + batch[0].byteLength > highWater;
                  i++
                ) {
                  // A short SCTP stall can fit inside the 5.8 s reserve.
                  // Stay below the independent 5.5 s head receipt timeout.
                  if (channel.readyState !== "open") return stop("LINK_LOST");
                  if (i >= 250) {
                    observe?.("MEDIA_QUEUE_TIMEOUT");
                    return stop("LINK_LOST");
                  }
                  await new Promise((resolve) => setTimeout(resolve, 20));
                }
              }
              if (leaving) return;
              if (!active() || !(await verify()) || !active())
                return stop("LINK_LOST");
              if (leaving) return;
              if (outbound) {
                const permitted = await api.permit();
                if (leaving) return;
                if (!permitted || !active()) return stop("LINK_LOST");
                if (
                  channel.readyState !== "open" ||
                  (!continuous && channel.bufferedAmount > MAX_PAYLOAD)
                )
                  return stop("LINK_LOST");
                let available = highWater - channel.bufferedAmount;
                for (const [index, data] of batch.entries()) {
                  if (continuous && data.byteLength > available) {
                    // Recheck the unsent suffix after drain, before newer parts.
                    queue.unshift(...batch.slice(index));
                    break;
                  }
                  channel.send(data);
                  available -= data.byteLength;
                }
              } else {
                const results = await Promise.all(
                  batch.map(async (data) => {
                    // A completed IPC delivery may already have returned its
                    // credit while the rest of the same batch is still pending.
                    const ok = await api.receive(data);
                    if (ok && draining) busy--;
                    return ok;
                  }),
                );
                if (leaving) return;
                if (!results.every(Boolean)) return reject();
              }
            }
          } catch {
            stop("LINK_LOST");
          } finally {
            busy = 0;
            draining = false;
          }
        };
      }
      api.onPost(ordered(true));
      const receive = ordered(false);
      channel.onmessage = ({ data }) => {
        if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_PAYLOAD + 8)
          return reject();
        return receive(new Uint8Array(data));
      };
    },
  };
}
