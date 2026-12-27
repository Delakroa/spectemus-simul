export function createVoice() {
  const audio = new AudioContext({ sampleRate: 16000, latencyHint: "interactive" });
  const gain = audio.createGain();
  gain.connect(audio.destination);
  let stream: MediaStream | undefined, node: AudioWorkletNode | undefined;
  let closed = false,
    cursor = 0;
  return {
    listen: () => audio.resume(),
    volume(value: number) {
      gain.gain.value = value;
    },
    play(bytes: unknown) {
      if (
        closed ||
        audio.state !== "running" ||
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength !== 2048 ||
        cursor > audio.currentTime + 0.25
      )
        return false;
      const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const buffer = audio.createBuffer(1, 1024, 16000);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      if (cursor <= audio.currentTime) cursor = audio.currentTime + 0.06;
      source.start(cursor);
      cursor += buffer.duration;
      return true;
    },
    async capture(
      arm: () => Promise<boolean>,
      send: (data: Uint8Array) => void,
      ended: () => void,
    ) {
      await audio.audioWorklet.addModule("../src/main/direct-p2p-voice.js");
      if (closed || !(await arm()) || closed) throw Error("CANCELLED");
      const media = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (closed) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = media;
      const track = media.getAudioTracks()[0];
      track.addEventListener("ended", ended, { once: true });
      node = new AudioWorkletNode(audio, "spectemus-speech");
      node.port.onmessage = (e) => {
        if (!closed && track.enabled) send(e.data);
      };
      audio.createMediaStreamSource(media).connect(node).connect(audio.destination);
    },
    close() {
      closed = true;
      stream?.getTracks().forEach((t) => t.stop());
      node?.port.close();
      node?.disconnect();
      if (audio.state !== "closed") void audio.close().catch(() => {});
    },
  };
}
