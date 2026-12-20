/* Remote English capture only: 48 kHz, stereo PCM16LE, 200 ms per batch.
 * No microphone, recording, network, credentials or playback/monitoring here.
 */
class OpenaiDiscordCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.maxBatches = options?.processorOptions?.maxBatches;
    this.active =
      sampleRate === 48000 &&
      Number.isSafeInteger(this.maxBatches) &&
      this.maxBatches > 0;
    this.frames = 0;
    this.batches = 0;
    this.buffer = this.active ? new ArrayBuffer(38400) : null;
    this.pcm = this.buffer ? new DataView(this.buffer) : null;
    this.port.onmessage = event => {
      if (event.data && event.data.type === "stop") {
        this.active = false;
        this.buffer = null;
        this.pcm = null;
        this.port.onmessage = null;
      }
    };
  }

  sample(value) {
    if (!Number.isFinite(value)) return 0;
    const clamped = Math.max(-1, Math.min(1, value));
    return Math.round(clamped * (clamped < 0 ? 32768 : 32767));
  }

  process(inputs, outputs) {
    // This node is a capture tap, not a second monitor. Explicit silence and a
    // zero-gain sink keep graph processing alive without speaker feedback.
    for (const output of outputs) for (const channel of output) channel.fill(0);
    if (!this.active) return false;
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const left = input[0];
    const right = input[1] || left;
    for (let index = 0; index < left.length; index += 1) {
      const offset = this.frames * 4;
      this.pcm.setInt16(offset, this.sample(left[index]), true);
      this.pcm.setInt16(offset + 2, this.sample(right[index]), true);
      this.frames += 1;
      if (this.frames === 9600) {
        const completed = this.buffer;
        this.port.postMessage(completed, [completed]);
        this.frames = 0;
        this.batches += 1;
        if (this.batches >= this.maxBatches) {
          this.active = false;
          this.buffer = null;
          this.pcm = null;
          return false;
        }
        this.buffer = new ArrayBuffer(38400);
        this.pcm = new DataView(this.buffer);
      }
    }
    return true;
  }
}

registerProcessor("openai-discord-capture", OpenaiDiscordCapture);
