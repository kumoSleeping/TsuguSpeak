// Mono microphone path. All times except the RNNoise frame size follow the context.
const frame = 480;
const fade = Math.round(sampleRate * 0.005);
const lookahead = Math.max(16, Math.round(sampleRate * 0.002));
const step = (current, target) =>
  current < target ? Math.min(target, current + 1 / fade) : Math.max(target, current - 1 / fade);

class HighPass {
  z1 = 0;
  z2 = 0;
  constructor() {
    const k = Math.tan((Math.PI * 85) / sampleRate);
    this.b = 1 / (1 + Math.SQRT2 * k + k * k);
    this.a1 = 2 * (k * k - 1) * this.b;
    this.a2 = (1 - Math.SQRT2 * k + k * k) * this.b;
  }

  sample(x) {
    const scaled = this.b * x;
    const y = scaled + this.z1;
    this.z1 = this.z2 - 2 * scaled - this.a1 * y;
    this.z2 = scaled - this.a2 * y;
    return y;
  }
}

class Denoiser {
  constructor(module) {
    // Each track owns one fixed memory. init() reuses the same state and frame.
    this.api = new WebAssembly.Instance(module, { env: { log10: Math.log10 } }).exports;
    const offset = this.api.init();
    if (!offset) throw new Error("RNNoise initialization failed");
    this.pcm = new Float32Array(this.api.memory.buffer, offset, frame);
    this.position = 0;
  }

  reset() {
    this.api.init();
    this.position = 0;
  }

  sample(x) {
    // Drain the previous result while filling the same slot with 16-bit-scale PCM.
    // The C API consumes a whole frame in place, independently of render quantum size.
    const i = this.position;
    const out = this.pcm[i] / 32768;
    this.pcm[i] = x * 32768;
    if (++this.position === frame) {
      this.api.process();
      this.position = 0;
    }
    return out;
  }
}

// Fourfold true-peak detection (BS.1770 Annex 2). Long, Blackman-windowed
// sinc phases reduce under-reading on sharp transients. The 3/4 phase is
// the time reverse of 1/4; the original samples supply the fourth phase.
const radius = Math.min(32, Math.floor(lookahead / 3));
const taps = 2 * radius;
function phase(fraction) {
  const coefficients = new Float64Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const x = Math.PI * (i - radius + 1 - fraction);
    const window = 0.42 + 0.5 * Math.cos(x / radius) + 0.08 * Math.cos((2 * x) / radius);
    coefficients[i] = (Math.sin(x) / x) * window;
    sum += coefficients[i];
  }
  for (let i = 0; i < taps; i++) coefficients[i] /= sum;
  return coefficients;
}
const quarter = phase(0.25);
const half = phase(0.5);
const ceiling = 10 ** (-1.5 / 20);
const knee = 0.68;
const release = 1 - Math.exp(-1 / (0.08 * sampleRate));

class Limiter {
  history = new Float32Array(2 * taps);
  delay = new Float32Array(lookahead);
  head = 0;
  index = 0;
  gain = 1;
  goal = 1;
  attack = 0;
  hold = 0;

  peak(x, mix) {
    const h = this.history;
    h[this.head] = h[this.head + taps] = x;
    if (++this.head === taps) this.head = 0;
    if (mix === 0) return 0;
    let a = 0,
      b = 0,
      c = 0;
    for (let j = 0; j < radius; j++) {
      const k = taps - 1 - j;
      const left = h[this.head + j],
        right = h[this.head + k];
      a += left * quarter[j] + right * quarter[k];
      b += (left + right) * half[j];
      c += right * quarter[j] + left * quarter[k];
    }
    return Math.max(Math.abs(x), Math.abs(a), Math.abs(b), Math.abs(c));
  }

  sample(x, mix) {
    const y = this.delay[this.index];
    this.delay[this.index] = x;
    if (++this.index === lookahead) this.index = 0;
    const peak = this.peak(x, mix);
    if (peak > knee) {
      // Leave headroom for inter-sample estimation error. Finish the attack
      // before the oldest supporting sample reaches the output.
      const span = ceiling * 0.96 - knee;
      const want = (knee + span * Math.tanh((peak - knee) / span)) / peak;
      if (want <= this.goal) {
        this.goal = want;
        this.attack = Math.max(this.attack, (this.gain - want) / (lookahead - taps));
        this.hold = lookahead * 3;
      }
    }
    if (this.hold > 0) {
      this.hold--;
      this.gain = Math.max(this.goal, this.gain - this.attack);
    } else {
      this.gain += (1 - this.gain) * release;
      this.goal = this.gain;
      this.attack = 0;
    }
    const limited = Math.max(-ceiling, Math.min(ceiling, y * this.gain));
    return y + mix * (limited - y);
  }

  clear() {
    this.delay.fill(0);
    this.history.fill(0);
    this.gain = this.goal = 1;
    this.hold = this.attack = 0;
  }
}

class TxAudio extends AudioWorkletProcessor {
  hp = new HighPass();
  limiter = new Limiter();
  gain = 0;
  wet = 0;
  noise = false;
  priming = 0;
  drained = true;
  stopped = false;
  revision = 0;
  clipRun = 0;
  clipped = false;
  clipWindow = Math.round(sampleRate * 0.01);
  left = this.clipWindow;
  clippedFrames = 0;
  cooldown = 0;

  constructor({ processorOptions: options }) {
    super();
    this.protect = options.protection;
    this.mix = Number(this.protect);
    this.muted = options.muted;
    if (options.module) this.setNoise(true, options.module);
    this.port.onmessageerror = () => this.port.postMessage("unavailable");
    this.port.onmessage = ({ data }) => {
      switch (data.op) {
        case "protect":
          this.protect = data.enabled;
          break;
        case "noise":
          this.requestNoise(data.enabled, data.bytes);
          break;
        case "mute":
          this.muted = data.muted;
          this.ack = data.muted ? data.id : 0;
          break;
        case "stop":
          this.denoiser = undefined;
          this.stopped = true;
          this.pendingModel = undefined;
          break;
      }
    };
  }

  async requestNoise(enabled, bytes) {
    const revision = ++this.revision;
    if (bytes) this.pendingModel = WebAssembly.compile(bytes);
    if (!enabled || !this.pendingModel) return this.setNoise(enabled);
    try {
      const module = await this.pendingModel;
      if (this.stopped || revision !== this.revision) return;
      this.pendingModel = undefined;
      this.setNoise(true, module);
    } catch {
      if (this.stopped || revision !== this.revision) return;
      this.pendingModel = undefined;
      this.port.postMessage("unavailable");
    }
  }

  setNoise(enabled, module) {
    if (this.noise === enabled) return;
    if (enabled) {
      try {
        if (sampleRate !== 48000) throw new Error("Unsupported RNNoise rate");
        if (!this.denoiser) this.denoiser = new Denoiser(module);
        else if (!this.wet) this.denoiser.reset();
      } catch {
        this.port.postMessage("unavailable");
        return;
      }
      // Two frames of model delay plus one for filling the in-place buffer.
      if (!this.wet || this.drained) this.priming = frame * 3;
    } else if (!this.wet || this.drained) this.priming = 0;
    this.noise = enabled;
  }

  observe(x) {
    this.clipRun = Math.abs(x) >= 0.995 ? this.clipRun + 1 : 0;
    if (this.clipRun >= 3) this.clipped = true;
    if (--this.left !== 0) return;
    this.left = this.clipWindow;
    this.clippedFrames = this.clipped ? this.clippedFrames + 1 : 0;
    this.clipped = false;
    if (this.cooldown) this.cooldown--;
    if (this.clippedFrames === 3 && !this.cooldown) {
      this.port.postMessage("overload");
      this.cooldown = 500;
    }
  }

  clear() {
    this.hp.z1 = this.hp.z2 = 0;
    this.limiter.clear();
    this.denoiser?.reset();
    this.priming = this.noise ? frame * 3 : 0;
    this.clipRun = this.clippedFrames = 0;
    this.clipped = false;
    this.drained = true;
  }

  process(inputs, outputs) {
    if (this.stopped) return false;
    const input = inputs[0][0],
      out = outputs[0][0];
    for (let i = 0; i < out.length; i++) {
      if (this.muted && this.gain === 0) {
        if (!this.drained) this.clear();
        if (this.ack) {
          this.port.postMessage(this.ack);
          this.ack = 0;
        }
        out[i] = 0;
        continue;
      }
      if (this.drained) {
        this.drained = false;
        this.wet = Number(this.noise);
        this.warmup = lookahead + this.priming;
      }
      const raw = input && Number.isFinite(input[i]) ? input[i] : 0;
      this.observe(raw);
      this.mix = step(this.mix, Number(this.protect));
      let y = raw + this.mix * (this.hp.sample(raw) - raw);
      if (this.noise || this.wet) {
        const clean = this.denoiser.sample(y);
        if (this.priming > 0) this.priming--;
        else this.wet = step(this.wet, Number(this.noise));
        y += this.wet * (clean - y);
      }
      y = this.limiter.sample(y, this.mix);
      if (this.warmup > 0) this.warmup--;
      else this.gain = step(this.gain, Number(!this.muted));
      out[i] = y * this.gain;
    }
    return true;
  }
}

registerProcessor("tsuguspeak-tx", TxAudio);
