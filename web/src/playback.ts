type Effect = {
  element: HTMLAudioElement;
  gain: GainNode;
  output: MediaStreamAudioDestinationNode;
  ready: boolean;
};

export class Playback {
  // Leave the WebRTC track attached for its whole lifetime, even when it
  // becomes the muted decoder behind the optional processing path.
  readonly element = new Audio();
  private effect?: Effect;
  private muted = false;
  private sink = "";

  constructor(
    private source: MediaStreamAudioSourceNode,
    private blocked: () => void,
  ) {
    this.element.muted = true;
    this.element.srcObject = source.mediaStream;
    void this.element.play().catch(() => {
      if (this.element.srcObject) this.blocked();
    });
  }

  private detach() {
    const fx = this.effect;
    if (!fx) return;
    this.effect = undefined;
    fx.element.pause();
    fx.element.srcObject = null;
    this.source.disconnect(fx.gain);
    fx.gain.disconnect();
    fx.output.stream.getTracks().forEach((t) => t.stop());
  }

  private process() {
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
    this.source.connect(gain).connect(limiter).connect(ceiling).connect(output);
    const element = new Audio();
    element.muted = true;
    element.srcObject = output.stream;
    const fx: Effect = { element, gain, output, ready: false };
    this.effect = fx;
    void this.playEffect(fx).catch(() => {
      if (this.effect === fx) this.blocked();
    });
    return fx;
  }

  private async playEffect(fx: Effect) {
    if (this.sink && fx.element.sinkId !== this.sink) await fx.element.setSinkId(this.sink);
    await fx.element.play();
    if (this.effect !== fx) return;
    fx.ready = true;
    this.route();
  }

  private route() {
    const fx = this.effect;
    this.element.muted = this.muted || !!fx?.ready;
    if (fx) fx.element.muted = this.muted || !fx.ready;
  }

  mix(volume: number, muted: boolean, limited: boolean) {
    this.muted = muted || volume === 0;
    this.element.volume = Math.min(1, volume / 100);
    if (limited || volume > 100) {
      const fx = this.effect ?? this.process();
      // Match the dry level below the compressor knee.
      fx.gain.gain.value = 0.925 * Math.max(1, volume / 100);
      fx.element.volume = this.element.volume;
    } else this.detach();
    this.route();
  }

  async setOutput(id: string) {
    this.sink = id;
    await Promise.all([this.element.setSinkId(id), this.effect?.element.setSinkId(id)]);
  }

  async resume() {
    await Promise.all([this.element.play(), this.effect && this.playEffect(this.effect)]);
  }

  close() {
    this.element.pause();
    this.element.srcObject = null;
    this.detach();
  }
}

const softKnee = Float32Array.from({ length: 2049 }, (_, i) => {
  const x = (i - 1024) / 1024,
    magnitude = Math.abs(x);
  return magnitude <= 0.6 ? x : Math.sign(x) * (0.6 + 0.107 * Math.tanh((magnitude - 0.6) / 0.107));
});
