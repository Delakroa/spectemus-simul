// Separate negotiated channels on the admitted, pinned peer, never signaling.
// Text is UTF-8. Voice is 64 ms of 16 kHz mono signed PCM, little-endian.
// No remote-controlled markup, sender, timing, file or device parameters.
export const VOICE_BYTES = 2048;
export function validMessage(kind, data) {
  if (kind === "voice")
    return data instanceof Uint8Array && data.byteLength === VOICE_BYTES;
  return (
    kind === "chat" &&
    typeof data === "string" &&
    data.length <= 1000 &&
    Array.from(data).length <= 500 &&
    !!data.trim() &&
    !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(data)
  );
}

export function conversationLimit(now = () => performance.now()) {
  const events = { chat: [], voice: [] };
  return (kind, data) => {
    if (!validMessage(kind, data)) return false;
    const queue = events[kind];
    const time = now();
    while (queue.length && queue[0] <= time - 1000) queue.shift();
    if (queue.length >= (kind === "chat" ? 5 : 22)) return false;
    queue.push(time);
    return true;
  };
}

export function prepareConversation(pc) {
  const chat = pc.createDataChannel("spectemus-chat-v1", {
    negotiated: true,
    id: 45,
    ordered: true,
  });
  const voice = pc.createDataChannel("spectemus-voice-v1", {
    negotiated: true,
    id: 46,
    ordered: true,
    maxRetransmits: 0,
  });
  voice.binaryType = "arraybuffer";
  return (api, verify, active) => {
    let open = false;
    api.onEnable(() => {
      open = active();
    });
    const inbound = conversationLimit(),
      outbound = conversationLimit();
    // Serialise each reliable stream; voice never blocks text or video.
    // Drop late voice and bound work even while a route check is pending.
    function pipe(limit, send) {
      let pending = 0,
        tail = Promise.resolve();
      return (kind, data) => {
        if (!open || !active() || pending >= 6 || !limit(kind, data))
          return Promise.resolve(false);
        pending++;
        const at = performance.now();
        tail = tail
          .then(async () => {
            if (
              !active() ||
              !(await verify()) ||
              !active() ||
              !(await api.permit()) ||
              !active()
            )
              return false;
            if (kind === "voice" && performance.now() - at > 200) return false;
            return send(kind, data);
          })
          .catch(() => false)
          .finally(() => {
            pending--;
          });
        return tail;
      };
    }
    for (const [kind, channel] of [
      ["chat", chat],
      ["voice", voice],
    ]) {
      const receive = pipe(inbound, api.conversation);
      channel.onmessage = ({ data }) => {
        if (kind === "voice" && data instanceof ArrayBuffer)
          data = new Uint8Array(data);
        void receive(kind, data);
      };
      const send = pipe(outbound, (_, data) => {
        if (channel.readyState !== "open" || channel.bufferedAmount > 8192)
          return false;
        channel.send(data);
        return true;
      });
      api.onConversation(kind, (data) => send(kind, data));
    }
  };
}
