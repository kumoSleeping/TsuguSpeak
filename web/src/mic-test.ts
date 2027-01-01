import recorderURL from "./mic-test.worklet.js?url&no-inline";
import { browserNoise } from "./noise";
import type { Expander, MicGain, TxAudio } from "./tx-audio";
import type { MicRequest } from "./audio";

export type MicTestMode = "processed" | "raw";
export type MicTestState = {
  phase: "starting" | "recording" | "ready" | "playing" | "stopped" | "error";
  mode: MicTestMode;
  progress: number;
  error?: string;
};

const modules = new WeakMap<AudioContext, Promise<void>>();
function load(ctx: AudioContext) {
  let ready = modules.get(ctx);
  if (!ready) {
    ready = ctx.audioWorklet.addModule(recorderURL).catch((error) => {
      modules.delete(ctx);
      throw error;
    });
    modules.set(ctx, ready);
  }
  return ready;
}

// The test owns a separate capture and a private graph. It has no call sender.
export class MicTest {
  private recorder?: AudioWorkletNode;
  private source?: MediaStreamAudioSourceNode;
  private tx?: TxAudio;
  private clips?: Record<MicTestMode, Float32Array>;
  private player?: AudioBufferSourceNode;
  private output?: HTMLAudioElement;
  private started = 0;
  private timer = 0;
  private closed = false;
  private mode: MicTestMode = "processed";

  constructor(
    private ctx: AudioContext,
    private request: MicRequest,
    private emit: (state: MicTestState) => void,
    private describe: (error: unknown) => string,
  ) {}

  get meter() {
    return this.tx?.meter;
  }

  setGain(options: MicGain) {
    this.tx?.setGain(options);
  }

  async start(
    expander: Expander,
    noise: boolean,
    micGain?: MicGain,
    initialAutoGainDb?: number,
    onAutoGain?: (db: number) => void,
  ) {
    const ctx = this.ctx;
    this.emit({ phase: "starting", mode: this.mode, progress: 0 });
    const result = await this.request.result;
    if (!result || this.closed) return;
    if ("error" in result) return this.stop(this.describe(result.error));
    const track = result.stream.getAudioTracks()[0];
    track.onended = () => this.stop("麦克风已断开");
    this.timer = window.setTimeout(() => this.stop("试麦启动超时"), 25000);
    try {
      const [{ createTxAudio }] = await Promise.all([import("./tx-audio"), load(ctx), ctx.resume()]);
      if (this.closed) return;
      let fallback = false;
      const tx = await createTxAudio(ctx, {
        expander,
        micGain,
        initialAutoGainDb,
        onAutoGain,
        onFallback: () => {
          if (this.recorder) this.stop("降噪加载失败，请重试");
          fallback = true;
        },
      });
      if (this.closed) return tx.close();
      this.tx = tx;
      const settings = track.getSettings();
      if (noise && !settings.noiseSuppression && ctx.sampleRate === 48000) {
        if (!settings.sampleRate || settings.sampleRate === 48000 || !browserNoise()) await tx.setRNNoise(true);
        else fallback = true;
        if (!this.closed && fallback)
          await track.applyConstraints({ ...track.getConstraints(), noiseSuppression: true });
      }
      if (this.closed) return;
      const recorder = (this.recorder = new AudioWorkletNode(ctx, "tsuguspeak-mic-test", {
        numberOfInputs: 2,
        numberOfOutputs: 0,
        channelCount: 1,
        channelCountMode: "explicit",
      }));
      tx.node.onprocessorerror = recorder.onprocessorerror = () => this.stop("录音失败");
      recorder.port.onmessage = ({ data }) => {
        if (this.closed || this.recorder !== recorder) return;
        if (typeof data === "number") this.emit({ phase: "recording", mode: this.mode, progress: data });
        else {
          this.release();
          this.clips = data;
          this.emit({ phase: "ready", mode: this.mode, progress: 0 });
        }
      };
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.stop("录音中断"), 8000);
      if (track.readyState !== "live") return this.stop("麦克风已断开");
      track.enabled = true;
      this.source = ctx.createMediaStreamSource(result.stream);
      this.source.connect(recorder, 0, 0);
      this.source.connect(tx.node).connect(recorder, 0, 1);
    } catch {
      this.stop("无法启动试麦");
    }
  }

  private release() {
    clearTimeout(this.timer);
    this.request.cancel();
    this.source?.disconnect();
    this.tx?.close();
    this.recorder?.port.postMessage("stop");
    this.recorder?.port.close();
    this.recorder?.disconnect();
    this.source = this.tx = this.recorder = undefined;
  }

  async play(mode: MicTestMode, sink: string) {
    if (!this.clips || this.closed) return;
    const ctx = this.ctx;
    const offset = this.player && mode !== this.mode ? Math.max(0, ctx.currentTime - this.started) % 5 : 0;
    this.pause();
    this.mode = mode;
    const player = (this.player = ctx.createBufferSource());
    try {
      const data = this.clips[mode];
      const buffer = ctx.createBuffer(1, data.length, ctx.sampleRate);
      buffer.getChannelData(0).set(data);
      player.buffer = buffer;
      if (sink) {
        const dest = ctx.createMediaStreamDestination();
        const el = (this.output = new Audio());
        el.srcObject = dest.stream;
        player.connect(dest);
        await el.setSinkId(sink);
        if (this.player !== player) return;
        await el.play();
      } else player.connect(ctx.destination);
      if (this.player !== player) return;
      this.started = ctx.currentTime - offset;
      player.onended = () => {
        if (this.player !== player) return;
        this.pause();
        this.emit({ phase: "ready", mode, progress: 0 });
      };
      player.start(0, offset);
      const progress = () => this.emit({ phase: "playing", mode, progress: Math.min(1, (ctx.currentTime - this.started) / 5) });
      this.timer = window.setInterval(progress, 80);
      progress();
    } catch {
      if (this.player === player) this.stop("无法回放试麦录音");
    }
  }

  private pause() {
    clearInterval(this.timer);
    if (this.player) {
      this.player.onended = null;
      if (this.started) this.player.stop();
      this.player.disconnect();
      this.player = undefined;
      this.started = 0;
    }
    if (this.output) {
      this.output.pause();
      (this.output.srcObject as MediaStream).getTracks().forEach((t) => t.stop());
      this.output.srcObject = null;
      this.output = undefined;
    }
  }

  stop(error?: string) {
    if (this.closed) return;
    this.closed = true;
    this.release();
    this.pause();
    this.clips = undefined;
    this.emit({ phase: error ? "error" : "stopped", mode: this.mode, progress: 0, error });
  }
}
