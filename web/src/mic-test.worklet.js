// A local sink with two inputs and no output. Never send samples to a speaker
// or to a MediaStream during capture.
class MicTestRecorder extends AudioWorkletProcessor {
  raw = new Float32Array(sampleRate * 5);
  processed = new Float32Array(this.raw.length);
  position = 0;
  next = 0;

  stopped = false;

  constructor() {
    super();
    this.port.onmessage = () => { this.stopped = true; };
  }

  process(inputs) {
    if (this.stopped) return false;
    const raw = inputs[0][0], processed = inputs[1][0];
    if (!raw || !processed) return true;
    const n = Math.min(raw.length, this.raw.length - this.position);
    this.raw.set(n === raw.length ? raw : raw.subarray(0, n), this.position);
    this.processed.set(n === processed.length ? processed : processed.subarray(0, n), this.position);
    this.position += n;
    if (this.position === this.raw.length) {
      this.port.postMessage({ raw: this.raw, processed: this.processed }, [this.raw.buffer, this.processed.buffer]);
      return false;
    }
    if (this.position >= this.next) {
      this.next += sampleRate / 10;
      this.port.postMessage(this.position / this.raw.length);
    }
    return true;
  }
}

registerProcessor("tsuguspeak-mic-test", MicTestRecorder);
