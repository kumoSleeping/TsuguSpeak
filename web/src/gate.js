// Keep gating in the audio thread when the tab is in the background.
class NoiseGate extends AudioWorkletProcessor {
  threshold = 0;
  gain = 0;
  remaining = 0;
  constructor() {
    super();
    this.port.onmessage = (e) => (this.threshold = e.data);
  }
  process(inputs, outputs) {
    const input = inputs[0][0];
    if (!input) return true;
    let energy = 0;
    for (const sample of input) energy += sample * sample;
    if (Math.sqrt(energy / input.length) >= this.threshold) this.remaining = sampleRate * 0.16;
    const open = this.remaining > 0;
    this.remaining -= input.length;
    const step = 1 / (sampleRate * (open ? 0.003 : 0.025));
    const output = outputs[0][0];
    for (let i = 0; i < input.length; i++) {
      this.gain = open ? Math.min(1, this.gain + step) : Math.max(0, this.gain - step);
      output[i] = input[i] * this.gain;
    }
    return true;
  }
}
registerProcessor("noise-gate", NoiseGate);
