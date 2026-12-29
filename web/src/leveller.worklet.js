// Mono receive path. Meter the unmodified input; neither the listener's trim
// nor peak protection should feed back into the long-term estimate.
const energyAt = (lufs) => 10 ** ((lufs + 0.691) / 10);
const loudness = (energy) => -0.691 + 10 * Math.log10(energy);
const clamp = (db) => Math.max(-12, Math.min(12, db));
const floor = energyAt(-50);
const learningFloor = -36; // LUFS. Affects calibration only, never playback.
const referenceGap = 13;
const shout = energyAt(-6);
const ceiling = 10 ** (-3 / 20);
const knee = 0.60;

class Biquad {
  z1 = 0;
  z2 = 0;
  constructor(hz, q, shelf = false) {
    // BS.1770-4 K weighting, with the sample-rate mapping used by libebur128.
    const k = Math.tan(Math.PI * hz / sampleRate);
    const w = k / q, s = k * k, d = 1 + w + s;
    const high = 10 ** (3.999843853973347 / 20);
    const mid = high ** 0.4996667741545416;
    this.b0 = shelf ? (high + mid * w + s) / d : 1;
    this.b1 = shelf ? 2 * (s - high) / d : -2;
    this.b2 = shelf ? (high - mid * w + s) / d : 1;
    this.a1 = 2 * (s - 1) / d;
    this.a2 = (1 - w + s) / d;
  }

  filter(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

// P70 of the last 90 seconds of trusted 100 ms hops. Quarter-LU bins
// keep the work per update bounded and avoid sorting on the audio thread.
class SpeechReference {
  history = new Uint8Array(900);
  bins = new Uint16Array(181);
  count = 0;

  constructor(lufs) {
    this.lufs = lufs;
    this.minimum = energyAt(Math.max(learningFloor, lufs - referenceGap));
  }

  add(energy) {
    const index = this.count % this.history.length;
    const bin = Math.min(this.bins.length - 1, Math.round((loudness(energy) - learningFloor) * 4));
    if (this.count >= this.history.length) this.bins[this.history[index]]--;
    this.history[index] = bin;
    this.bins[bin]++;
    this.count++;

    // Wait for two seconds of credible speech before replacing a saved reference.
    if (this.count < 20) return;
    let rank = Math.ceil(0.7 * Math.min(this.count, this.history.length));
    let i = 0;
    while (rank > this.bins[i]) {
      rank -= this.bins[i];
      i++;
    }
    this.lufs = learningFloor + i / 4;
    this.minimum = energyAt(Math.max(learningFloor, this.lufs - referenceGap));
  }
}

class SpeechMeter {
  shelf = new Biquad(1681.974450955533, 0.7071752369554196, true);
  rlb = new Biquad(38.13547087602444, 0.5003270373238773);
  frame = Math.round(sampleRate / 100);
  samples = 0;
  sum = 0;
  frames = 0;
  present = 0;
  total = 0;
  strongest = 0;
  burst = 0;
  previous = 0;
  crossings = 0;
  // A short decimated history lets us reject unvoiced noise without an FFT.
  stride = Math.max(1, Math.round(sampleRate / 8000));
  pitch = new Float32Array(Math.ceil(sampleRate / this.stride * 0.032));
  phase = 0;
  partial = 0;
  position = 0;
  recent = new Float64Array(4);
  cursor = 0;
  hops = new Float64Array(4);
  blocks = new Float64Array(100);
  hop = 0;
  count = 0;
  power = 0;
  active = false;
  target = 0;
  settled = 0;
  saved = NaN;
  savedReference = NaN;
  quantumEnergy = 0;

  constructor(reference, initialGain) {
    this.reference = new SpeechReference(reference);
    this.saved = Number.isFinite(initialGain) && Number.isFinite(reference) ? clamp(initialGain) : NaN;
    this.savedReference = Number.isFinite(reference) ? reference : NaN;
  }

  sample(raw) {
    const y = this.rlb.filter(this.shelf.filter(raw));
    this.sum += y * y;
    this.quantumEnergy += y * y;
    if ((raw < 0) !== (this.previous < 0)) this.crossings++;
    this.previous = raw;
    this.partial += raw;
    if (++this.phase === this.stride) {
      this.pitch[this.position] = this.partial;
      this.position = (this.position + 1) % this.pitch.length;
      this.phase = this.partial = 0;
    }
    if (++this.samples !== this.frame) return false;
    const energy = this.sum / this.frame;
    this.samples = this.sum = 0;
    this.total += energy;
    this.strongest = Math.max(this.strongest, energy);
    if (energy > floor) this.present++;
    if (++this.frames !== 10) return false;
    const mean = this.total / 10;
    // Reject isolated strikes and steady 50/60 Hz hum before pitch analysis.
    const voiced = this.present >= 6 && this.crossings >= 14 &&
      this.strongest < mean * 5 && mean > floor && this.periodic();
    this.crossings = 0;
    const peak = this.strongest;
    this.total = this.strongest = this.frames = this.present = 0;
    this.active = this.update(mean, peak, voiced);
    return true;
  }

  periodic() {
    const x = this.pitch, n = x.length;
    const rate = sampleRate / this.stride;
    const width = Math.floor(rate * 0.018);
    for (let lag = Math.round(rate / 500); lag <= rate / 75; lag++) {
      let xx = 0, yy = 0, xy = 0;
      for (let i = this.position + n - width; i < this.position + n; i++) {
        const a = x[i % n], b = x[(i - lag) % n];
        xx += a * a;
        yy += b * b;
        xy += a * b;
      }
      if (xy > 0 && xy * xy > 0.20 * xx * yy) return true;
    }
    return false;
  }

  update(mean, peak, voiced) {
    // Check 400 ms of consecutive input, including quiet gaps. Isolated
    // syllables must not accumulate into a false calibration over minutes.
    const recent = this.recent;
    recent[this.cursor++ % 4] = mean;
    const sustained = (recent[0] + recent[1] + recent[2] + recent[3]) / 4;
    // Reject before either trusted history advances.
    if (!voiced || Math.min(mean, sustained) < this.reference.minimum) {
      this.burst = 0;
      return false;
    }
    // A short shout belongs to the peak limiter. Admit a sustained change
    // after a second so a new microphone can still be learned.
    if (peak > shout || (this.power && mean > this.power * 6.31)) {
      if (++this.burst <= 10) return false;
    } else this.burst = 0;

    this.reference.add(mean);
    // 400 ms windows, advanced by 100 ms of active audio. The absolute
    // gate is voice-specific. Recompute the relative gate over the last 10 s.
    const h = this.hops, b = this.blocks;
    h[this.hop++ % h.length] = mean;
    if (this.hop < h.length) return false;
    const block = (h[0] + h[1] + h[2] + h[3]) / 4;
    b[this.count++ % b.length] = block;
    const n = Math.min(b.length, this.count);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += b[i];
    const gate = Math.max(floor, sum / n * 0.1);
    if (mean < gate || block < gate) return false;
    sum = 0;
    let included = 0;
    for (let i = 0; i < n; i++) {
      if (b[i] < gate) continue;
      sum += b[i];
      included++;
    }
    this.power = sum / included;
    const desired = clamp(-18 - loudness(this.power));
    this.target = Number.isFinite(this.reference.lufs) ? desired : Math.min(0, desired);
    return true;
  }

  report(db, port) {
    if (!this.active || !Number.isFinite(this.reference.lufs)) return;
    const referenceLufs = this.reference.lufs;
    const moved = Number.isFinite(this.saved)
      ? Math.abs(db - this.saved) >= 1.0
      : Math.abs(db) >= 0.5;
    if (Math.abs(this.target - db) > 0.2) this.settled = 0;
    else this.settled++;
    const settledSave =
      this.settled >= 10 &&
      this.count >= 20 &&
      (!Number.isFinite(this.saved) ||
        Math.abs(this.saved - db) >= 0.15 ||
        Math.abs(this.savedReference - referenceLufs) >= 0.5);
    if ((this.count >= 17 && moved) || settledSave) {
      this.settled = 0;
      this.saved = db;
      this.savedReference = referenceLufs;
      port.postMessage({ gainDb: db, referenceLufs });
    }
  }
}

// Feed-forward limiter. A 2 ms delay allows the envelope to reach the
// soft-knee gain by the time its corresponding peak is played.
class PeakLimiter {
  delay = new Float32Array(Math.ceil(0.002 * sampleRate));
  index = 0;
  gain = 1;
  goal = 1;
  drop = 0;
  hold = 0;
  release = 1 - Math.exp(-1 / (0.08 * sampleRate));

  sample(x) {
    const d = this.delay;
    const delayed = d[this.index];
    d[this.index] = x;
    if (++this.index === d.length) this.index = 0;
    const peak = Math.abs(x);
    if (peak > knee) {
      const headroom = ceiling - knee;
      const want = (knee + headroom * Math.tanh((peak - knee) / headroom)) / peak;
      if (want <= this.goal) {
        this.goal = want;
        this.drop = Math.max(this.drop, (this.gain - want) / d.length);
        this.hold = 3 * d.length;
      }
    }
    if (this.hold > 0) {
      this.hold--;
      this.gain = Math.max(this.goal, this.gain - this.drop);
    } else {
      this.gain += (1 - this.gain) * this.release;
      this.goal = this.gain;
      this.drop = 0;
    }
    return Math.max(-ceiling, Math.min(ceiling, delayed * this.gain));
  }
}

class Leveller extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: "volume", defaultValue: 1, minValue: 0, maxValue: 2 }];
  }

  limiter = new PeakLimiter();
  stopped = false;

  constructor(options) {
    super();
    const initial = options.processorOptions?.gainDb;
    const reference = options.processorOptions?.referenceLufs;
    this.meter = new SpeechMeter(Number.isFinite(reference) ? reference : -Infinity, initial);
    this.db = Number.isFinite(initial) && Number.isFinite(reference) ? clamp(initial) : 0;
    this.port.onmessage = () => { this.stopped = true; };
  }

  process(inputs, outputs, params) {
    if (this.stopped) return false;
    const input = inputs[0][0], out = outputs[0][0], n = out.length;
    let power = 0, peak = 0;
    this.meter.quantumEnergy = 0;
    for (let i = 0; i < n; i++) {
      const x = input ? input[i] : 0;
      const e = x * x;
      power += e;
      peak = Math.max(peak, e);
      if (this.meter.sample(x)) this.meter.report(this.db, this.port);
    }
    power /= n;
    // Freeze immediately on silence or an impulse, even between meter hops.
    if (power < floor * 0.3 || peak > power * 16) this.meter.active = false;
    const duration = n / sampleRate;
    // A hop decision can be 100 ms old. Stop an unfinished ramp even
    // when the first quiet render quantum arrives between decisions.
    const eligible = this.meter.quantumEnergy / n >= this.meter.reference.minimum;
    const delta = this.meter.active && eligible && power < this.meter.power * 8
      ? Math.max(-2.5 * duration, Math.min(duration, this.meter.target - this.db))
      : 0;
    let gain = 10 ** (this.db / 20);
    const step = 10 ** (delta / (20 * n));
    this.db += delta;
    const trim = params.volume;
    for (let i = 0; i < n; i++) {
      gain *= step;
      const sample = input ? input[i] : 0;
      out[i] = this.limiter.sample(sample * gain * trim[trim.length === 1 ? 0 : i]);
    }
    return true;
  }
}

registerProcessor("tsuguspeak-leveller", Leveller);
