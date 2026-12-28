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

// Keep a fixed 4 ms of lookahead even in bypass, so moving the divider
// cannot skip or replay samples. Detect on the signal that will be expanded.
const tick = Math.round(sampleRate / 1000);
const anticipation = 4 * tick;
const db = (power) => Math.min(0, 10 * Math.log10(Math.max(1e-6, power)));

class Expander {
  delay = new Float32Array(anticipation);
  position = 0;
  reductions = new Float64Array(220);
  cursor = 0;
  sum = 0;
  filled = 0;
  goal = 1;
  floor = -54;
  reference = -36;
  quiet = 0;
  open = false;
  hold = 0;
  gain = 1;
  delta = 0;
  power = 0;
  energy = 0;
  count = 0;
  detectedSum = 0;
  rawSum = 0;
  outSum = 0;
  meterCount = 0;

  configure(options) {
    this.enabled = options.enabled;
    this.auto = options.auto;
    this.manual = options.thresholdDb;
  }

  get threshold() {
    if (!this.auto) return this.manual;
    return Math.max(-48, Math.min(-32, this.floor + 12), Math.min(-28, this.reference - 10));
  }

  detect(power) {
    // Give a weak initial consonant a head start after sustained silence.
    const instant = db(power);
    const onset = this.auto && this.reference < -32 && power > this.power * 4;
    const first = this.auto && this.quiet >= 450 && instant >= -51;
    this.quiet = instant < -51 ? this.quiet + 1 : 0;
    this.detectedSum += power;
    // A 4:1 ratio of down/up steps tracks the lower fifth of quiet frames.
    this.power += (power - this.power) * 0.12;
    const level = db(this.power);
    if (level < -34)
      this.floor = Math.max(-60, Math.min(-34, this.floor + (level < this.floor ? -0.016 : 0.004)));

    const threshold = this.threshold;
    // A strong onset gets a fast path before the smoothed detector catches up.
    if (first || level >= threshold - (this.open ? 5 : 0) || instant > threshold + (onset ? -3 : 5))
      this.hold = 300;
    else if (this.hold) this.hold--;
    this.open = this.hold > 0;
    const distance = threshold - level;
    // Continuous 8 dB knee, then 2:1 below it. Never mute a quiet voice.
    const cut = distance <= -4 ? 0 : distance < 4 ? (distance + 4) ** 2 / 16 : Math.min(18, distance);
    if (this.open || !this.enabled) {
      // The lookahead covers one detector tick and the full 3 ms opening ramp.
      if (this.goal !== 1) this.delta = (1 - this.gain) / (3 * tick);
      this.goal = 1;
      this.cursor = this.sum = this.filled = 0;
      return;
    }
    // A moving average fades down over 220 ms even when the target varies
    // from frame to frame. An onset discards all preceding attenuation.
    const history = this.reductions;
    if (this.filled === history.length) this.sum -= history[this.cursor];
    else this.filled++;
    history[this.cursor] = 1 - 10 ** (-cut / 20);
    this.sum += history[this.cursor];
    if (++this.cursor === history.length) this.cursor = 0;
    this.goal = 1 - this.sum / history.length;
    this.delta = (this.goal - this.gain) / tick;
  }

  sample(x) {
    const y = this.delay[this.position];
    this.delay[this.position] = x;
    if (++this.position === anticipation) this.position = 0;
    this.energy += x * x;
    if (++this.count === tick) {
      this.detect(this.energy / tick);
      this.count = this.energy = 0;
    }
    if (this.delta) {
      const next = this.gain + this.delta;
      this.gain = this.delta > 0 ? Math.min(this.goal, next) : Math.max(this.goal, next);
      if (this.gain === this.goal) this.delta = 0;
    }
    return y * this.gain;
  }

  meter(raw, out, port) {
    this.rawSum += raw * raw;
    this.outSum += out * out;
    if (++this.meterCount < 40 * tick) return;
    // Track typical strong syllables after denoising, before expansion.
    // Ignore quiet frames and cap each 40 ms adjustment to reject spikes.
    const level = db(this.detectedSum / 40);
    if (level > -32 && level < -10) this.reference += level > this.reference ? 0.2 : -0.08;
    port.postMessage({
      rawDb: db(this.rawSum / this.meterCount),
      outDb: db(this.outSum / this.meterCount),
      floorDb: this.floor,
      thresholdDb: this.threshold,
      open: !this.enabled || this.open,
    });
    this.detectedSum = this.rawSum = this.outSum = this.meterCount = 0;
  }

  clear() {
    this.delay.fill(0);
    this.open = false;
    this.quiet = this.hold = this.power = this.energy = this.count = this.delta = 0;
    this.detectedSum = this.rawSum = this.outSum = this.meterCount = 0;
    this.cursor = this.sum = this.filled = 0;
    this.gain = this.goal = 1;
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

  peak(x) {
    const h = this.history;
    h[this.head] = h[this.head + taps] = x;
    if (++this.head === taps) this.head = 0;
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

  sample(x) {
    const y = this.delay[this.index];
    this.delay[this.index] = x;
    if (++this.index === lookahead) this.index = 0;
    const peak = this.peak(x);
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
    return Math.max(-ceiling, Math.min(ceiling, y * this.gain));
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
  expander = new Expander();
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
    this.expander.configure(options.expander);
    this.muted = options.muted;
    this.port.onmessageerror = () => this.port.postMessage("unavailable");
    this.port.onmessage = ({ data }) => {
      switch (data.op) {
        case "expander":
          this.expander.configure(data.options);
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
    this.expander.clear();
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
        this.warmup = anticipation + lookahead + this.priming;
      }
      const raw = input && Number.isFinite(input[i]) ? input[i] : 0;
      this.observe(raw);
      let y = this.hp.sample(raw);
      if (this.noise || this.wet) {
        const clean = this.denoiser.sample(y);
        if (this.priming > 0) this.priming--;
        else this.wet = step(this.wet, Number(this.noise));
        y += this.wet * (clean - y);
      }
      y = this.limiter.sample(this.expander.sample(y));
      if (this.warmup > 0) this.warmup--;
      else this.gain = step(this.gain, Number(!this.muted));
      out[i] = y * this.gain;
      this.expander.meter(raw, out[i], this.port);
    }
    return true;
  }
}

registerProcessor("tsuguspeak-tx", TxAudio);
