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
  vad = 0;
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
    this.vad = this.position = 0;
  }

  sample(x) {
    // Drain the previous result while filling the same slot with 16-bit-scale PCM.
    // The C API consumes a whole frame in place, independently of render quantum size.
    const i = this.position;
    const out = this.pcm[i] / 32768;
    this.pcm[i] = x * 32768;
    if (++this.position === frame) {
      this.vad = this.api.process();
      this.position = 0;
    }
    return out;
  }
}

// Keep a fixed 4 ms of lookahead even in bypass, so moving the divider
// cannot skip or replay samples. Detect on the signal that will be expanded.
const tick = Math.round(sampleRate / 1000);
const anticipation = 4 * tick;
// RNNoise gives us 30 ms of preview. In its absence buffer only the
// 14 ms needed to confirm the onset before the existing 4 ms gain ramp.
const preview = 14;
const support = 12;
const dryDelay = preview * tick;
const db = (power) => Math.min(0, 10 * Math.log10(Math.max(1e-6, power)));

class Expander {
  delay = new Float32Array(anticipation);
  rawEnergy = 0;
  recent = new Float32Array(32);
  index = 0;
  background = -48;
  position = 0;
  reductions = new Float64Array(220);
  cursor = 0;
  sum = 0;
  filled = 0;
  goal = 1;
  floor = -54;
  reference = -36;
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
  peak = 0;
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

  // An isolated switch click can score highly in a single RNNoise frame.
  // Check the undelayed mic, before filter ringing or envelope smoothing.
  sustained(start, minimum, length = preview, required = support) {
    let count = 0;
    for (let i = 0; i <= length; i++) if (this.recent[(start + i) & 31] >= minimum) count++;
    return count >= required;
  }

  detect(power, vad, frozen = false) {
    const model = vad >= 0;
    const instant = db(power);
    const raw = this.rawEnergy / tick;
    this.recent[this.index] = raw;
    // A separate raw floor stops constant fan noise from counting as
    // support for the one loud tick, even before the denoiser settles.
    // Freeze floor tracking while EchoGuard is ducking so attenuated audio
    // cannot collapse the room noise floor and falsely open the gate on release.
    if (!frozen) {
      const observed = 10 * Math.log10(Math.max(1e-8, raw));
      this.background += Math.min(0.02, (observed - this.background) * 0.08);
    }
    this.rawEnergy = 0;
    const threshold = this.threshold;
    const soft = this.auto && this.reference < -32 && threshold <= -38;
    const speech = vad >= 0.25;
    const fast = !model || speech;
    const floor = this.background + 7;
    const minimumDb = this.auto
      ? Math.max(soft ? -70 : threshold - 12, Math.min(-38, floor))
      : Math.max(threshold - 9, Math.min(threshold - 4, floor));
    const minimum = 10 ** (minimumDb / 10);
    const start = this.index - (model ? 30 : preview);
    const sustained = this.sustained(start, minimum);
    // A click on the first consonant can also cause a low VAD score.
    // Confirm a sustained quiet onset after the level check below.
    this.index = (this.index + 1) & 31;
    this.detectedSum += power;
    // A 4:1 ratio of down/up steps tracks the lower fifth of quiet frames.
    this.power += (power - this.power) * 0.12;
    const level = db(this.power);
    if (!frozen && level < -34)
      this.floor = Math.max(-60, Math.min(-34, this.floor + (level < this.floor ? -0.016 : 0.004)));

    // Check both paths: one impulse also lingers in the smoothed level.
    // The last qualifying window still contains about 12 ms of speech.
    // Gate quietOnset on denoised energy and require speech probability on
    // `above` when RNNoise is active, so loud broadband noise (e.g. hair dryer)
    // cannot hold the gate open and bypass the 38 dB non-speech cut.
    const above = level >= threshold - (this.open ? 5 : 0);
    // Require denoised energy on the low-VAD quietOnset fallback and ensure
    // RNNoise is not actively crushing a loud noise floor (background - 14 dB),
    // so quiet speech (gunmu -12 dB) keeps all onsets while broadband noise stays gated.
    const quietOnset =
      soft &&
      sustained &&
      (!model || level >= this.background - 14) &&
      (fast || (above && this.sustained(start, minimum, 26, 22)));
    if (quietOnset || (sustained && fast && (above || instant > threshold + 5)))
      this.hold = 300 + support;
    else if (this.hold) this.hold--;
    this.open = this.hold > 0;
    if (this.open || !this.enabled) {
      // The lookahead covers one detector tick and the full 3 ms opening ramp.
      if (this.goal !== 1) this.delta = (1 - this.gain) / (3 * tick);
      this.goal = 1;
      this.cursor = this.sum = this.filled = 0;
      return;
    }
    // A brief spike must not lift the gain through the soft knee either.
    // Keep the 2:1 curve for steady signals below a manual threshold.
    const distance = threshold - level;
    let cut = distance <= -4 ? 0 : distance < 4 ? (distance + 4) ** 2 / 16 : Math.min(18, distance);
    if (model && (!speech || !sustained)) cut = 38;
    else if (!sustained && (this.auto || distance <= 0)) cut = 18;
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

  sample(x, raw, vad, frozen = false) {
    const y = this.delay[this.position];
    this.delay[this.position] = x;
    if (++this.position === anticipation) this.position = 0;
    this.rawEnergy += raw * raw;
    this.energy += x * x;
    if (++this.count === tick) {
      this.detect(this.energy / tick, vad, frozen);
      this.count = this.energy = 0;
    }
    if (this.delta) {
      const next = this.gain + this.delta;
      this.gain = this.delta > 0 ? Math.min(this.goal, next) : Math.max(this.goal, next);
      if (this.gain === this.goal) this.delta = 0;
    }
    return y * this.gain;
  }

  meter(raw, out, port, gainInfo) {
    this.rawSum += raw * raw;
    this.outSum += out * out;
    const mag = Math.abs(out);
    if (mag > this.peak) this.peak = mag;
    if (++this.meterCount < 40 * tick) return;
    // Track typical strong syllables after denoising, before expansion.
    // Ignore quiet frames and cap each 40 ms adjustment to reject spikes.
    const level = db(this.detectedSum / 40);
    if (this.open && level > -32 && level < -10) this.reference += level > this.reference ? 0.2 : -0.08;
    port.postMessage({
      rawDb: db(this.rawSum / this.meterCount),
      outDb: db(this.outSum / this.meterCount),
      peakDb: db(this.peak * this.peak),
      floorDb: this.floor,
      thresholdDb: this.threshold,
      open: !this.enabled || this.open,
      autoGainDb: gainInfo?.autoGainDb ?? 0,
      manualGainDb: gainInfo?.manualGainDb ?? 0,
    });
    this.detectedSum = this.rawSum = this.outSum = this.peak = this.meterCount = 0;
  }

  clear() {
    this.delay.fill(0);
    this.open = false;
    this.recent.fill(0);
    this.background = -48;
    this.rawEnergy = 0;
    this.hold = this.power = this.energy = this.count = this.delta = 0;
    this.detectedSum = this.rawSum = this.outSum = this.peak = this.meterCount = 0;
    this.cursor = this.sum = this.filled = 0;
    this.gain = this.goal = 1;
  }
}

// Post-denoise, post-expander speech-only makeup gain plus manual trim.
// Freezing while muted, gated, or non-speech keeps keyboard clicks, fans,
// and speaker leak from pumping up the floor.
class SendGain {
  auto = true;
  manualDb = 0;
  manualCurrent = 1;
  manualTarget = 1;
  manualStep = 1 / Math.round(sampleRate * 0.01);
  autoDb = 0;
  targetDb = 0;
  savedDb = NaN;
  active = false;
  frame = Math.round(sampleRate / 100);
  samples = 0;
  sum = 0;
  peak = 0;
  frames = 0;
  total = 0;
  strongest = 0;
  speechFrames = 0;
  modelFrames = 0;
  history = new Uint8Array(40);
  bins = new Uint16Array(121);
  recent = new Float64Array(4);
  recentCursor = 0;
  count = 0;
  settled = 0;
  targetLufs = -18;
  upRate = 3 / sampleRate;
  downRate = 6 / sampleRate;

  configure(options, initialAutoDb) {
    if (options) {
      if (typeof options.auto === "boolean") this.auto = options.auto;
      if (Number.isFinite(options.manualDb)) this.manualDb = Math.max(-12, Math.min(18, options.manualDb));
      this.manualTarget = 10 ** (this.manualDb / 20);
      if (!this.auto) {
        this.active = false;
        this.targetDb = 0;
      }
    }
    if (Number.isFinite(initialAutoDb)) {
      this.autoDb = this.targetDb = Math.max(-12, Math.min(12, initialAutoDb));
      this.savedDb = this.autoDb;
    }
  }

  sample(x, eligible, vad, port) {
    if (this.manualCurrent !== this.manualTarget) {
      const diff = this.manualTarget - this.manualCurrent;
      if (Math.abs(diff) <= this.manualStep) this.manualCurrent = this.manualTarget;
      else this.manualCurrent += Math.sign(diff) * this.manualStep;
    }
    if (this.auto) {
      // Measure pre-manual voice so dragging manual trim gives immediate feedback
      // instead of fighting the automatic estimator.
      const e = x * x;
      this.sum += e;
      if (e > this.peak) this.peak = e;
      if (++this.samples === this.frame) {
        const mean = this.sum / this.frame;
        this.sum = this.samples = 0;
        const model = vad >= 0;
        if (eligible && (!model || vad >= 0.35)) {
          this.speechFrames++;
          this.total += mean;
          if (this.peak > this.strongest) this.strongest = this.peak;
        }
        if (model) this.modelFrames++;
        this.peak = 0;
        if (++this.frames === 10) {
          this.update(port);
          this.frames = this.total = this.strongest = this.speechFrames = this.modelFrames = 0;
        }
      }
      if (this.active) {
        const diff = this.targetDb - this.autoDb;
        if (diff > 0) this.autoDb += Math.min(diff, this.upRate);
        else if (diff < 0) this.autoDb += Math.max(diff, -this.downRate);
      }
      return x * this.manualCurrent * 10 ** (this.autoDb / 20);
    }
    if (this.autoDb !== 0) {
      const diff = -this.autoDb;
      if (Math.abs(diff) <= this.downRate) this.autoDb = 0;
      else this.autoDb += Math.sign(diff) * this.downRate;
      return x * this.manualCurrent * 10 ** (this.autoDb / 20);
    }
    return x * this.manualCurrent;
  }

  update(port) {
    const model = this.modelFrames >= 5;
    const mean = this.speechFrames >= 6 ? this.total / this.speechFrames : 0;
    this.recent[this.recentCursor++ % 4] = mean;
    const sustained = (this.recent[0] + this.recent[1] + this.recent[2] + this.recent[3]) / 4;
    if (this.speechFrames < 6) {
      this.active = false;
      return;
    }
    const meanDb = 10 * Math.log10(Math.max(1e-8, mean));
    const sustainedDb = 10 * Math.log10(Math.max(1e-8, sustained));
    const minDb = -36;
    const crest = model ? 12 : 8;
    // Match the receive-side -36 dBFS learning floor and require 400 ms of
    // sustained voiced energy so quiet speaker leak (-45..-40 dBFS), typing,
    // and clicks never lift auto gain.
    if (meanDb < minDb || sustainedDb < minDb || this.strongest > mean * crest) {
      this.active = false;
      return;
    }
    this.active = true;
    const bin = Math.max(0, Math.min(120, Math.round((meanDb + 60) * 2)));
    const idx = this.count % this.history.length;
    if (this.count >= this.history.length) this.bins[this.history[idx]]--;
    this.history[idx] = bin;
    this.bins[bin]++;
    this.count++;
    if (this.count < 3) return;
    const size = Math.min(this.count, this.history.length);
    let rank = Math.ceil(0.7 * size);
    let i = 0;
    while (i < 120 && rank > this.bins[i]) {
      rank -= this.bins[i];
      i++;
    }
    const estDb = -60 + i / 2;
    this.targetDb = Math.max(-12, Math.min(12, this.targetLufs - estDb));
    if (Math.abs(this.targetDb - this.autoDb) <= 0.3) this.settled++;
    else this.settled = 0;
    const moved = Number.isFinite(this.savedDb)
      ? Math.abs(this.autoDb - this.savedDb) >= 1.0
      : Math.abs(this.autoDb) >= 0.5;
    const settledSave =
      this.settled >= 8 &&
      (!Number.isFinite(this.savedDb) || Math.abs(this.autoDb - this.savedDb) >= 0.25);
    if (moved || settledSave) {
      this.settled = 0;
      this.savedDb = this.autoDb;
      port.postMessage({ op: "gain", autoGainDb: Math.round(this.autoDb * 100) / 100 });
    }
  }

  resetWindow() {
    this.samples = this.sum = this.peak = this.frames = 0;
    this.total = this.strongest = this.speechFrames = this.modelFrames = 0;
    this.recent.fill(0);
    this.active = false;
  }

  get info() {
    return {
      autoGainDb: this.auto ? Math.round(this.autoDb * 10) / 10 : 0,
      manualGainDb: Math.round(this.manualDb * 10) / 10,
    };
  }
}

// A phone playing through its own speaker without the system's echo canceller (that one
// would force the call route) hears the others again. Their mix arrives on a second input.
// Learn how loud and how late it comes back, and drop the mic while it holds nothing more.
const slots = 256;
const loudness = (sum, count) => 10 * Math.log10(Math.max(1e-9, sum / count));

// The same slice of the spectrum as played and as picked up, in 10 ms steps.
class EchoBand {
  far = new Float32Array(slots).fill(-90);
  mic = new Float32Array(slots).fill(-90);
  farSum = 0;
  micSum = 0;
  // Until something is learnt, expect it back louder than it was played.
  coupling = 12;

  push(index, count) {
    this.far[index] = loudness(this.farSum, count);
    this.mic[index] = loudness(this.micSum, count);
    this.farSum = this.micSum = 0;
  }

  top(list, index, from, to) {
    let top = -90;
    for (let i = from; i <= to; i++) top = Math.max(top, list[(index - i) & (slots - 1)]);
    return top;
  }

  adapt(offset, rate) {
    this.coupling += (Math.max(-60, Math.min(20, offset)) - this.coupling) * rate;
  }

  /** The echo to expect now. The room rings on after the speaker stops. */
  echo(index, lag) {
    let echo = -90;
    const from = lag < 0 ? 0 : Math.max(0, lag - 8),
      to = lag < 0 ? 70 : lag + 38;
    for (let i = from; i <= to; i++) {
      const tail = lag < 0 ? 0 : Math.max(0, i - lag - 8) * 0.6;
      echo = Math.max(echo, this.far[(index - i) & (slots - 1)] - tail);
    }
    return echo + this.coupling;
  }
}

class EchoGuard {
  frame = Math.round(sampleRate / 100);
  smooth = 1 - Math.exp((-2 * Math.PI * 220) / sampleRate);
  enabled = false;
  gain = 1;
  goal = 1;

  constructor() {
    this.reset();
  }

  reset() {
    this.all = new EchoBand();
    // A phone speaker has next to no bass, a voice at the mic does.
    this.low = new EchoBand();
    this.filters = new Float64Array(4);
    this.index = this.samples = this.near = this.hold = 0;
    this.lag = this.candidate = -1;
    this.agreed = 0;
  }

  clearTransient() {
    this.near = this.hold = 0;
  }

  get cutting() {
    return this.goal < 1;
  }

  configure(enabled) {
    if (enabled && !this.enabled) this.reset();
    this.enabled = enabled;
    if (!enabled) this.goal = 1;
  }

  learn() {
    const { far, mic } = this.all;
    const size = 100;
    const loudest = this.all.top(far, this.index, 0, size);
    if (loudest < -50) return;
    // The same rises and falls a moment later, time after time, can only be the echo.
    let best = 0,
      late = -1;
    for (let lag = 0; lag < 70; lag += 2) {
      let n = 0,
        a = 0,
        b = 0,
        aa = 0,
        bb = 0,
        ab = 0;
      for (let i = 0; i < size; i += 2) {
        const x = Math.max(-65, far[(this.index - i - lag) & (slots - 1)]),
          y = Math.max(-75, mic[(this.index - i) & (slots - 1)]);
        n++;
        a += x;
        b += y;
        aa += x * x;
        bb += y * y;
        ab += x * y;
      }
      const spread = (aa - (a * a) / n) * (bb - (b * b) / n);
      const match = spread > 1 ? (ab - (a * b) / n) / Math.sqrt(spread) : 0;
      if (match > best) {
        best = match;
        late = lag;
      }
    }
    if (best > 0.72) {
      if (this.candidate >= 0 && Math.abs(late - this.candidate) <= 4) this.agreed = Math.min(6, this.agreed + 1);
      else this.agreed = 1;
      this.candidate = late;
    } else if (this.agreed > 0) {
      this.agreed--;
    }
    const sure = best > 0.72 && this.agreed >= 3;
    if (sure) this.lag = this.lag < 0 ? late : Math.round(this.lag + (late - this.lag) * 0.4);
    for (const band of [this.all, this.low]) {
      if (sure) {
        // Point-by-point median at the matched lag resists brief near-end double-talk
        // inside the 1 s window while still tracking real speaker volume changes.
        const diffs = [];
        for (let i = 0; i < size; i += 2) {
          const x = band.far[(this.index - i - late) & (slots - 1)];
          if (x < -48) continue;
          const y = band.mic[(this.index - i) & (slots - 1)];
          diffs.push(y - x);
        }
        if (diffs.length >= 6) {
          diffs.sort((u, v) => u - v);
          const est = diffs[Math.floor(diffs.length * 0.65)];
          if (this.hold === 0 || est < band.coupling) {
            band.adapt(est, est > band.coupling ? 0.45 : 0.25);
          }
        }
        continue;
      }
      const heard = band.top(band.mic, this.index, 0, size);
      // Unsure of the delay, count only what has had the time to come back.
      const played = band.top(band.far, this.index, 70, size);
      if (played < -60) continue;
      const offset = heard - played;
      // Quieter than expected: less of it comes back than assumed (a headset).
      if (offset < band.coupling) band.adapt(offset, 0.25);
    }
  }

  detect() {
    const index = (this.index = (this.index + 1) & (slots - 1));
    this.all.push(index, this.frame);
    this.low.push(index, this.frame);
    if (index % 10 === 0) this.learn();
    const echo = this.all.echo(index, this.lag),
      mic = this.all.mic[index],
      low = this.low.mic[index];
    if (echo < -64) {
      this.near = this.hold = 0;
      this.goal = 1;
      return;
    }
    // Require sustained wideband margin, or strong bass margin not buried under wideband echo.
    const wideVoice = mic > -52 && mic > echo + 9;
    const bassVoice = low > -50 && low > this.low.echo(index, this.lag) + 11 && mic > -54 && mic > echo + 2;
    const voice = wideVoice || bassVoice;
    this.near = voice ? this.near + 1 : 0;
    if (this.near >= 3) this.hold = 10;
    else if (this.hold) this.hold--;
    this.goal = this.hold ? 1 : 0.004;
  }

  // Two gentle poles are enough to tell bass from the rest.
  bass(x, at) {
    const f = this.filters;
    f[at] += (x - f[at]) * this.smooth;
    return (f[at + 1] += (f[at] - f[at + 1]) * this.smooth);
  }

  sample(far, mic) {
    if (this.enabled) {
      this.all.farSum += far * far;
      this.all.micSum += mic * mic;
      this.low.farSum += this.bass(far, 0) ** 2;
      this.low.micSum += this.bass(mic, 2) ** 2;
      if (++this.samples >= this.frame) {
        this.samples = 0;
        this.detect();
      }
    }
    if (this.gain < this.goal) this.gain = step(this.gain, this.goal);
    else if (this.gain > this.goal) this.gain = Math.max(this.goal, step(this.gain, 0));
    return this.gain;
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
  dry = new Float32Array(dryDelay);
  dryPosition = 0;
  limiter = new Limiter();
  expander = new Expander();
  sendGain = new SendGain();
  echo = new EchoGuard();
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
    this.sendGain.configure(options.micGain, options.initialAutoGainDb);
    this.echo.configure(!!options.echoGuard);
    this.muted = options.muted;
    this.port.onmessageerror = () => this.port.postMessage("unavailable");
    this.port.onmessage = ({ data }) => {
      switch (data.op) {
        case "expander":
          this.expander.configure(data.options);
          break;
        case "gain":
          this.sendGain.configure(data.options);
          break;
        case "echo":
          this.echo.configure(data.enabled);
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
    this.dry.fill(0);
    this.expander.clear();
    this.sendGain.resetWindow();
    this.limiter.clear();
    this.echo.clearTransient();
    this.denoiser?.reset();
    this.priming = this.noise ? frame * 3 : 0;
    this.clipRun = this.clippedFrames = 0;
    this.clipped = false;
    this.drained = true;
  }

  process(inputs, outputs) {
    if (this.stopped) return false;
    const input = inputs[0][0],
      far = inputs[1]?.[0],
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
        this.warmup = anticipation + lookahead + (this.priming || dryDelay);
      }
      const raw = input && Number.isFinite(input[i]) ? input[i] : 0;
      this.observe(raw);
      const filtered = this.hp.sample(raw);
      // Measure unattenuated mic against speaker feed, then duck before RNNoise/Expander
      // so the 34 ms denoiser+lookahead buffer cannot leak echo tails or trip the gate.
      const echoGain = this.echo.sample(far ? far[i] : 0, filtered);
      const guarded = filtered * echoGain;
      let y = this.dry[this.dryPosition];
      this.dry[this.dryPosition] = guarded;
      if (++this.dryPosition === dryDelay) this.dryPosition = 0;
      if (this.noise || this.wet) {
        const clean = this.denoiser.sample(guarded);
        if (this.priming > 0) this.priming--;
        else this.wet = step(this.wet, Number(this.noise));
        y += this.wet * (clean - y);
      }
      const vad = this.wet >= 0.5 ? this.denoiser.vad : -1;
      const expanded = this.expander.sample(y, raw * echoGain, vad, this.echo.cutting);
      const eligible = !this.muted && !this.echo.cutting && (!this.expander.enabled || this.expander.open);
      y = this.limiter.sample(this.sendGain.sample(expanded, eligible, vad, this.port));
      if (this.warmup > 0) this.warmup--;
      else this.gain = step(this.gain, Number(!this.muted));
      out[i] = y * this.gain;
      this.expander.meter(raw, out[i], this.port, this.sendGain.info);
    }
    return true;
  }
}

registerProcessor("tsuguspeak-tx", TxAudio);
