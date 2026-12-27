// Worklet only. No local monitoring: output buffers are always silent.
class SpeechCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Int16Array(1024);
    this.offset = 0;
  }
  process(inputs) {
    const samples = inputs[0]?.[0];
    if (samples)
      for (const value of samples) {
        this.block[this.offset++] = Math.round(
          32767 * Math.max(-1, Math.min(1, value)),
        );
        if (this.offset === this.block.length) {
          this.port.postMessage(new Uint8Array(this.block.buffer));
          this.offset = 0;
        }
      }
    return true;
  }
}
registerProcessor("spectemus-speech", SpeechCapture);
