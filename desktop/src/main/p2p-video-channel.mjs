import { ACK, readPacket, MAX_PAYLOAD } from "./p2p-video-packet.mjs";

export function prepareVideo(pc, role, stop, continuous = false) {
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
        sending = false,
        receiving = false;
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
      api.onPost(async (bytes) => {
        if (sending || !valid(bytes, true)) return reject();
        sending = true;
        try {
          if (
            !(await verify()) ||
            !active() ||
            !(await api.permit()) ||
            !active()
          )
            return reject();
          if (
            channel.readyState !== "open" ||
            channel.bufferedAmount > MAX_PAYLOAD
          )
            return reject();
          channel.send(bytes);
        } catch {
          reject();
        } finally {
          sending = false;
        }
      });
      channel.onmessage = async ({ data }) => {
        if (
          receiving ||
          !(data instanceof ArrayBuffer) ||
          data.byteLength > MAX_PAYLOAD + 8
        )
          return reject();
        const bytes = new Uint8Array(data);
        if (!valid(bytes, false)) return reject();
        receiving = true;
        try {
          if (!(await verify()) || !active() || !(await api.receive(bytes)))
            reject();
        } catch {
          reject();
        } finally {
          receiving = false;
        }
      };
    },
  };
}
