// The element owns playback and output selection. Keep the original stream
// for unity gain with limiting off; processing is confined to the receive side.
export class Playback {
  readonly element = new Audio();
  private stream: MediaStream;
  private effect?: {
    decoder: HTMLAudioElement;
    gain: GainNode;
    output: MediaStreamAudioDestinationNode;
    limited: boolean;
  };

  constructor(
    private source: MediaStreamAudioSourceNode,
    private blocked: () => void,
  ) {
    this.stream = source.mediaStream;
    this.element.autoplay = true;
  }

  private detach() {
    const fx = this.effect;
    if (!fx) return;
    fx.decoder.pause();
    fx.decoder.srcObject = null;
    this.source.disconnect(fx.gain);
    fx.gain.disconnect();
    fx.output.stream.getTracks().forEach((t) => t.stop());
    this.effect = undefined;
  }

  private process(limited: boolean) {
    const ctx = this.source.context as AudioContext;
    const gain = ctx.createGain();
    const output = ctx.createMediaStreamDestination();
    this.source.connect(gain);
    if (limited) {
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.knee.value = 6;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.12;
      // Offset automatic makeup gain. A soft knee catches the first transient
      // during the compressor's attack without touching quieter samples.
      const ceiling = ctx.createWaveShaper();
      ceiling.curve = softKnee;
      gain.connect(limiter).connect(ceiling).connect(output);
    } else gain.connect(output);
    // Chromium needs a renderer attached to the original WebRTC stream
    // while the audible element is playing the processed stream.
    const decoder = new Audio();
    decoder.muted = true;
    decoder.srcObject = this.stream;
    void decoder.play().catch(() => {
      if (this.effect?.decoder === decoder) this.blocked();
    });
    this.effect = { gain, output, limited, decoder };
    return this.effect;
  }

  mix(volume: number, muted: boolean, limited: boolean) {
    const boost = volume > 100;
    if (this.effect && (limited !== this.effect.limited || (!limited && !boost))) this.detach();
    let target = this.stream;
    if (limited || boost) {
      const fx = this.effect ?? this.process(limited);
      // Match the dry level below the knee at the compressor settings above.
      fx.gain.gain.value = Math.max(1, volume / 100) * (limited ? 0.925 : 1);
      target = fx.output.stream;
    }
    const audio = this.element;
    audio.muted = muted || volume === 0;
    audio.volume = Math.min(1, volume / 100);
    if (audio.srcObject !== target) {
      audio.srcObject = target;
      void audio.play().catch(() => {
        if (audio.srcObject === target) this.blocked();
      });
    }
  }

  async resume() {
    await Promise.all([this.element.play(), this.effect?.decoder.play()]);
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
