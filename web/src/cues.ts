/** What the page's own sounds are for, in the order they are shown. A pack's file has the same name. */
export const cueNames = {
  mic_on: "开麦",
  mic_off: "闭麦",
  snd_on: "开听声",
  snd_off: "关听声",
  self_join: "加入",
  self_leave: "离开",
  peer_join: "成员加入",
  peer_leave: "成员离开",
  ptt_on: "按下说话",
  ptt_off: "松开说话",
  mention: "提及",
  conn_lost: "语音断开",
  conn_back: "语音重连",
};
export type Cue = keyof typeof cueNames;

/** One stroke: when, its pitch, how long it rings (s), how strong, and the pitch it slides from. */
type Note = [at: number, hz: number, ring: number, strength?: number, from?: number];

// A soft mallet on wood: up for on and in, down for off and out. One's own coming and going is a
// chord of three; another's a single drop, quieter; hearing is lower and rings longer than speaking.
const score: Record<Cue, Note[]> = {
  mic_on: [[0, 659, 0.05, 0.7], [0.055, 880, 0.09]],
  mic_off: [[0, 659, 0.05, 0.7], [0.055, 440, 0.1]],
  snd_on: [[0, 294, 0.16], [0.1, 440, 0.16], [0.1, 587, 0.2, 0.8]],
  snd_off: [[0, 440, 0.14], [0, 587, 0.12, 0.6], [0.11, 294, 0.22]],
  self_join: [[0, 587, 0.16, 0.75], [0.08, 740, 0.18, 0.85], [0.16, 880, 0.28]],
  self_leave: [[0, 880, 0.14, 0.85], [0.08, 740, 0.16, 0.8], [0.16, 587, 0.28]],
  peer_join: [[0, 698, 0.1, 1, 494]],
  peer_leave: [[0, 440, 0.11, 1, 659]],
  ptt_on: [[0, 988, 0.022]],
  ptt_off: [[0, 659, 0.026]],
  mention: [[0, 988, 0.12, 0.8], [0.1, 1319, 0.3]],
  conn_lost: [[0, 523, 0.09, 0.65], [0.1, 392, 0.16, 0.6]],
  conn_back: [[0, 392, 0.09, 0.65], [0.1, 523, 0.16, 0.7]],
};
// How loud each is beside the others.
const level: Partial<Record<Cue, number>> = { peer_join: 0.6, peer_leave: 0.6, ptt_on: 0.4, ptt_off: 0.4, conn_lost: 0.7, conn_back: 0.7 };
// The bar of a marimba: its own note, and a short knock two octaves up.
const partials = [
  [1, 1, 1],
  [2, 0.12, 0.5],
  [3.98, 0.16, 0.22],
];

export function synth(cue: Cue, rate: number) {
  const notes = score[cue];
  const out = new Float32Array(Math.ceil(rate * Math.max(...notes.map(([at, , ring]) => at + ring * 6 + 0.02))));
  for (const [at, hz, ring, strength = 1, from = hz] of notes) {
    const start = Math.round(at * rate),
      n = Math.min(out.length - start, Math.ceil(ring * 6 * rate));
    for (const [ratio, amount, share] of partials) {
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / rate;
        const slide = hz + (from - hz) * Math.exp(-t / 0.018);
        phase += (2 * Math.PI * slide * ratio) / rate;
        const attack = t < 0.004 ? 0.5 - 0.5 * Math.cos((Math.PI * t) / 0.004) : 1;
        out[start + i] += Math.sin(phase) * strength * amount * attack * Math.exp(-t / (ring * share));
      }
    }
  }
  return out;
}

/** The gain that has any sound, made here or in a pack, about as loud as the next. */
export function evened(channels: Float32Array[], rate: number) {
  const step = Math.max(1, Math.round(rate * 0.04));
  let loud = 0,
    peak = 0;
  for (const data of channels)
    for (let i = 0; i < data.length; i += step) {
      let sum = 0;
      const end = Math.min(data.length, i + step);
      for (let j = i; j < end; j++) {
        sum += data[j] * data[j];
        peak = Math.max(peak, Math.abs(data[j]));
      }
      loud = Math.max(loud, Math.sqrt(sum / step));
    }
  return loud > 0.0001 ? Math.min(0.35 / loud, 1 / peak) : 0;
}

const longest = 3;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Way = { sink: string; gain: GainNode; element?: HTMLAudioElement; ready: Promise<unknown> };

/** Plays them: the pack's where it has one, else those made here. */
export class Cues {
  volume = 65;
  private files: Record<string, string> = {};
  private made = new Map<string, Promise<AudioBuffer>>();
  private way?: Way;
  private closing = 0;
  private gains = new WeakMap<AudioBuffer, number>();

  /** The sounds of the pack in use, by what they are for. */
  use(ctx: AudioContext | undefined, files: Record<string, string> = {}) {
    if (JSON.stringify(files) === JSON.stringify(this.files)) return;
    this.files = files;
    for (const key of this.made.keys()) if (key.startsWith("/") && !Object.values(files).includes(key)) this.made.delete(key);
    if (this.way && ctx) this.load(ctx);
  }

  private load(ctx: AudioContext) {
    for (const cue of Object.keys(cueNames) as Cue[]) void this.sound(ctx, cue);
  }

  private sound(ctx: AudioContext, cue: Cue): Promise<AudioBuffer> {
    const own = this.files[cue],
      key = own ?? cue;
    let sound = this.made.get(key);
    if (!sound) {
      sound = own
        ? fetch(own)
            .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
            .then((data) => ctx.decodeAudioData(data))
            // Not to be had, or in a format not played here: the one made here.
            .catch(() => this.build(ctx, cue))
        : Promise.resolve(this.build(ctx, cue));
      this.made.set(key, sound);
    }
    return sound;
  }

  private build(ctx: AudioContext, cue: Cue) {
    const data = synth(cue, ctx.sampleRate),
      buffer = ctx.createBuffer(1, data.length, ctx.sampleRate);
    buffer.copyToChannel(data, 0);
    return buffer;
  }

  /** The way to the speaker, kept through a call: made for each sound, it would come late. */
  open(ctx: AudioContext, sink: string) {
    clearTimeout(this.closing);
    if (this.way?.sink === sink) return this.way;
    this.shut();
    const gain = ctx.createGain(),
      way: Way = { sink, gain, ready: Promise.resolve() };
    if (sink) {
      const to = ctx.createMediaStreamDestination(),
        element = (way.element = new Audio());
      gain.connect(to);
      element.srcObject = to.stream;
      way.ready = element
        .setSinkId(sink)
        .then(() => element.play())
        // play() is answered before the first of the stream is heard.
        .then(() => wait(150))
        .catch(() => {
          if (this.way === way) this.shut();
        });
    } else gain.connect(ctx.destination);
    this.way = way;
    this.load(ctx);
    return way;
  }

  /** The call over: open until its last sound is out. */
  close() {
    clearTimeout(this.closing);
    this.closing = window.setTimeout(() => this.shut(), longest * 1000 + 500);
  }

  private shut() {
    const way = this.way;
    this.way = undefined;
    way?.gain.disconnect();
    if (way?.element) {
      way.element.pause();
      way.element.srcObject = null;
    }
  }

  async play(ctx: AudioContext, cue: Cue, sink: string) {
    const began = performance.now(),
      way = this.open(ctx, sink);
    const [sound] = await Promise.all([this.sound(ctx, cue), way.ready]);
    // One that comes after what it was for says nothing.
    if (performance.now() - began > 1200) return;
    const source = ctx.createBufferSource(),
      gain = ctx.createGain();
    let base = this.gains.get(sound);
    if (base === undefined) {
      const channels = Array.from({ length: sound.numberOfChannels }, (_, i) => sound.getChannelData(i));
      base = evened(channels, sound.sampleRate);
      this.gains.set(sound, base);
    }
    source.buffer = sound;
    gain.gain.value = base * (level[cue] ?? 1) * 0.5 * (this.volume / 100) ** 2;
    source.connect(gain).connect(way.gain);
    source.onended = () => gain.disconnect();
    const at = ctx.currentTime + 0.01;
    source.start(at);
    source.stop(at + longest);
  }
}
