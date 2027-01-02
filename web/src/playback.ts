type Mode = "direct" | "limit" | "balance";

type Effect = {
  mode: Exclude<Mode, "direct">;
  element: HTMLAudioElement;
  output: MediaStreamAudioDestinationNode;
  input: AudioNode;
  tap: AudioNode;
  setVolume: (volume: number) => void;
  close: () => void;
};

export class Playback {
  // The native element stays attached even when it is the muted WebRTC decoder.
  readonly element = new Audio();
  /** Exact post-processed speaker feed for the local echo guard. */
  readonly tap: GainNode;
  private dryTap: GainNode;
  private active?: Effect;
  private pending?: Effect;
  private mode: Mode = "direct";
  private revision = 0;
  private bypass = false;
  private volume = 100;
  private muted = false;
  private limited = false;
  private sink = "";

  constructor(
    private source: MediaStreamAudioSourceNode,
    private memberId: string,
    private blocked: () => void,
    private unavailable: () => void,
  ) {
    const ctx = source.context as AudioContext;
    this.tap = ctx.createGain();
    this.dryTap = ctx.createGain();
    this.source.connect(this.dryTap).connect(this.tap);
    this.element.muted = true;
    this.element.srcObject = source.mediaStream;
    void this.element.play().catch(() => {
      if (this.element.srcObject) this.blocked();
    });
  }

  private detach(fx?: Effect) {
    if (!fx) return;
    fx.element.pause();
    fx.element.srcObject = null;
    this.source.disconnect(fx.input);
    try {
      fx.tap.disconnect(this.tap);
    } catch {
      // Pending effect was not connected to tap yet.
    }
    fx.close();
    fx.output.stream.getTracks().forEach((t) => t.stop());
  }

  private limiter(): Effect {
    const ctx = this.source.context as AudioContext;
    const gain = ctx.createGain();
    const output = ctx.createMediaStreamDestination();
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.12;
    const ceiling = ctx.createWaveShaper();
    ceiling.curve = softKnee;
    const tap = ctx.createGain();
    this.source.connect(gain).connect(limiter).connect(ceiling).connect(output);
    ceiling.connect(tap);
    const element = new Audio();
    return {
      mode: "limit",
      element,
      output,
      input: gain,
      tap,
      setVolume(volume) {
        // Match the dry level below the compressor knee.
        gain.gain.value = Math.max(1, volume / 100) * 0.925;
        element.volume = Math.min(1, volume / 100);
        tap.gain.value = element.volume;
      },
      close: () => {
        gain.disconnect();
        ceiling.disconnect();
        tap.disconnect();
      },
    };
  }

  private async balance(revision: number) {
    try {
      const { createLeveller } = await import("./leveller");
      if (revision !== this.revision) return;
      const ctx = this.source.context as AudioContext;
      const level = await createLeveller(ctx, this.memberId, this.volume);
      if (revision !== this.revision) return level.close();
      const output = ctx.createMediaStreamDestination();
      // One meter, manual trim and peak limiter, all inside the worklet.
      this.source.connect(level.node).connect(output);
      level.node.onprocessorerror = () => {
        if (this.mode === "balance" && (this.active?.input === level.node || this.pending?.input === level.node))
          this.fallback(this.revision);
      };
      this.prepare({
        mode: "balance",
        element: new Audio(),
        output,
        input: level.node,
        tap: level.node,
        setVolume: level.setVolume,
        close: level.close,
      });
    } catch {
      this.fallback(revision);
    }
  }

  private fallback(revision: number) {
    if (revision !== this.revision) return;
    // Avoid retrying a failed processor on each volume change. A new
    // subscription or an explicit off/on switch retries the worklet.
    this.bypass = true;
    this.mix(this.volume, this.muted, this.limited, true);
    this.unavailable();
  }

  private prepare(fx: Effect) {
    this.pending = fx;
    fx.element.muted = true;
    fx.element.srcObject = fx.output.stream;
    fx.setVolume(this.volume);
    void this.playEffect(fx).catch(() => {
      if (this.pending === fx) this.blocked();
    });
  }

  private async playEffect(fx: Effect) {
    if (this.sink && fx.element.sinkId !== this.sink) await fx.element.setSinkId(this.sink);
    if (this.pending !== fx) return;
    await fx.element.play();
    // Chrome resolves play() before the first processed audio buffers reach
    // the element. Keep the current path audible while the new stream primes.
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (this.pending !== fx) return;
    this.pending = undefined;
    this.activate(fx);
  }

  private activate(next?: Effect) {
    const old = this.active;
    this.active = next;
    if (next) next.tap.connect(this.tap);
    this.route();
    this.detach(old);
  }

  private route() {
    this.element.muted = this.muted || !!this.active;
    if (this.active) this.active.element.muted = this.muted;
    this.dryTap.gain.value = this.active ? 0 : Math.min(1, this.volume / 100);
    this.tap.gain.value = this.muted ? 0 : 1;
  }

  mix(volume: number, muted: boolean, limited: boolean, balance: boolean) {
    this.muted = muted || volume === 0;
    this.limited = limited;
    this.element.volume = Math.min(1, volume / 100);
    if (volume !== this.volume) {
      this.volume = volume;
      this.active?.setVolume(volume);
      this.pending?.setVolume(volume);
    }
    if (!balance) this.bypass = false;
    const mode = balance && !this.bypass ? "balance" : limited || volume > 100 ? "limit" : "direct";
    if (this.mode !== mode) {
      this.mode = mode;
      this.revision++;
      this.detach(this.pending);
      this.pending = undefined;
      if (mode === "direct") {
        return this.activate();
      } else if (mode !== this.active?.mode) {
        if (mode === "balance") void this.balance(this.revision);
        else this.prepare(this.limiter());
      }
    }
    this.route();
  }

  async setOutput(id: string) {
    this.sink = id;
    await Promise.all([
      this.element.setSinkId(id),
      this.active?.element.setSinkId(id),
      this.pending?.element.setSinkId(id),
    ]);
  }

  async resume() {
    await Promise.all([
      this.element.play(),
      this.active?.element.play(),
      this.pending && this.playEffect(this.pending),
    ]);
  }

  close() {
    this.revision++;
    this.element.pause();
    this.element.srcObject = null;
    this.detach(this.pending);
    this.detach(this.active);
    this.pending = this.active = undefined;
    try {
      this.source.disconnect(this.dryTap);
    } catch {
      // Source may already be disconnected.
    }
    this.dryTap.disconnect();
    this.tap.disconnect();
  }
}

const softKnee = Float32Array.from({ length: 2049 }, (_, i) => {
  const x = (i - 1024) / 1024,
    magnitude = Math.abs(x);
  return magnitude <= 0.6 ? x : Math.sign(x) * (0.6 + 0.107 * Math.tanh((magnitude - 0.6) / 0.107));
});
