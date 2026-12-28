import type { CoreRoom } from "livekit-client/core";
import type { Controls, Ticket } from "./api";
import gateURL from "./gate.js?url&no-inline";

class Meter {
  private samples = new Float32Array(1024);
  private analyser: AnalyserNode;
  constructor(from: AudioNode) {
    this.analyser = from.context.createAnalyser();
    this.analyser.fftSize = this.samples.length;
    from.connect(this.analyser);
  }
  level() {
    this.analyser.getFloatTimeDomainData(this.samples);
    let e = 0;
    for (const v of this.samples) e += v * v;
    return Math.min(1, Math.sqrt(e / this.samples.length) * 8);
  }
}

type Remote = {
  source: MediaStreamAudioSourceNode;
  meter: Meter;
  volume: GainNode;
  element: HTMLAudioElement;
  track: MediaStreamTrack;
};

type Input = {
  source: MediaStreamAudioSourceNode;
  gate?: AudioWorkletNode;
  level: Meter;
  raw: MediaStreamTrack;
  track: MediaStreamTrack;
};

export class AudioEngine {
  private ctx?: AudioContext;
  private gateReady?: Promise<void>;
  private room?: CoreRoom;
  private input?: Input;
  private remotes = new Map<string, Remote>();
  private mix = new Map<string, { volume: number; hush: boolean }>();
  private current = 0;
  private capture = 0;
  private loading = false;
  private ready = false;
  private kbps = 32;
  private mic = false;
  private snd = true;
  private id = "";
  device = "";
  output = "";
  ns = true;
  agc = true;
  threshold = 5;

  constructor(
    private warn: (message: string) => void,
    private failed: () => void,
    private disconnected: () => void,
  ) {}

  // Unlock playback from the user gesture, before awaiting the join request.
  unlock() {
    if (!window.AudioContext) return;
    this.ctx ??= new AudioContext({ latencyHint: "interactive" });
    if (this.ctx.state !== "running") void this.ctx.resume().catch(() => this.warn("点一下页面开启声音"));
  }

  async connect(ticket: Ticket, id: string) {
    this.stop();
    this.id = id;
    if (!ticket.livekit_url || !ticket.token) return this.warn("语音服务未开启，仍可聊天");
    const generation = this.current;
    try {
      this.unlock();
      if (!this.ctx) return this.warn("浏览器不支持音频播放，仍可聊天");
      if (this.ctx.state !== "running") this.warn("点一下页面开启声音");
      const { CoreRoom, RoomEvent, Track } = await import("livekit-client/core");
      if (generation !== this.current) return;
      this.kbps = ticket.effective_kbps || 32;
      const room = (this.room = new CoreRoom({
        publishDefaults: { audioPreset: { maxBitrate: this.kbps * 1000 }, dtx: true, red: false, forceStereo: false },
      }));
      room.on(RoomEvent.TrackSubscribed, (track, _, p) => {
        if (this.room === room && track.kind === Track.Kind.Audio) this.receive(p.identity, track.mediaStreamTrack);
      });
      room.on(RoomEvent.TrackUnsubscribed, (track, _, p) => {
        if (this.remotes.get(p.identity)?.track === track.mediaStreamTrack) this.remove(p.identity);
      });
      // The SFU unpublishes the microphone when a moderator revokes permission.
      room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (this.room !== room || !this.input || publication.track?.mediaStreamTrack !== this.input.track) return;
        this.release();
        this.syncMic();
      });
      room.on(RoomEvent.ParticipantPermissionsChanged, (_, participant) => {
        if (this.room === room && participant.isLocal) this.syncMic();
      });
      room.on(RoomEvent.Disconnected, () => {
        if (this.room !== room || !this.ready) return;
        this.stop();
        this.disconnected();
      });
      await room.connect(ticket.livekit_url, ticket.token);
      if (this.room !== room) return;
      this.ready = true;
      this.syncMic();
    } catch {
      if (generation !== this.current) return;
      this.stop();
      this.warn("语音连接失败，仍可聊天");
      this.disconnected();
    }
  }

  stop() {
    this.current++;
    this.capture++;
    this.loading = this.ready = false;
    this.release();
    for (const id of this.remotes.keys()) this.remove(id);
    const room = this.room;
    this.room = undefined;
    void room?.disconnect().catch(() => {});
  }

  private release() {
    const input = this.input;
    this.input = undefined;
    if (!input) return;
    input.raw.stop();
    input.source.disconnect();
    input.gate?.disconnect();
    input.track.stop();
  }

  private remove(id: string) {
    const peer = this.remotes.get(id);
    if (!peer) return;
    peer.source.disconnect();
    peer.volume.disconnect();
    peer.element.srcObject = null;
    this.remotes.delete(id);
  }

  private receive(id: string, track: MediaStreamTrack) {
    this.remove(id);
    const ctx = this.ctx!,
      stream = new MediaStream([track]);
    // Chromium needs a playing element to keep remote WebRTC audio flowing.
    // Only the gain node feeds the speakers.
    const element = new Audio();
    element.muted = true;
    element.srcObject = stream;
    void element.play().catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    const volume = ctx.createGain();
    this.remotes.set(id, { source, volume, meter: new Meter(source), track, element });
    this.apply(id);
    source.connect(volume).connect(ctx.destination);
  }

  private apply(id: string) {
    const peer = this.remotes.get(id);
    if (!peer) return;
    const { volume, hush } = this.get(id);
    peer.volume.gain.value = this.snd && !hush ? volume / 100 : 0;
  }
  get(id: string) {
    return this.mix.get(id) ?? { volume: 100, hush: false };
  }
  set(id: string, change: { volume?: number; hush?: boolean }) {
    this.mix.set(id, { ...this.get(id), ...change });
    this.apply(id);
  }

  controls({ mic, snd }: Controls) {
    this.snd = snd;
    this.mic = mic && snd;
    for (const id of this.remotes.keys()) this.apply(id);
    this.syncMic();
  }

  private syncMic() {
    if (!this.ready) return;
    const allowed = this.room?.localParticipant.permissions?.canPublish !== false;
    if (this.input) {
      this.input.raw.enabled = this.input.track.enabled = this.mic && allowed;
    } else if (allowed && this.mic && !this.loading) void this.openMic();
  }

  async replaceMic() {
    if (!this.room || !this.ready) return;
    const capture = ++this.capture;
    this.loading = true;
    const track = this.input?.track;
    this.release();
    if (track) await this.room.localParticipant.unpublishTrack(track).catch(() => {});
    if (capture !== this.capture) return;
    this.loading = false;
    this.syncMic();
  }

  private async openMic() {
    const capture = ++this.capture,
      room = this.room!,
      ctx = this.ctx!;
    this.loading = true;
    let raw: MediaStreamTrack | undefined;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: this.device ? { exact: this.device } : undefined,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: this.ns,
          autoGainControl: this.agc,
        },
      });
      raw = stream.getAudioTracks()[0];
      if (capture !== this.capture || !this.mic) return raw.stop();
      const source = ctx.createMediaStreamSource(stream),
        bus = ctx.createMediaStreamDestination();
      bus.channelCount = 1;
      let gate: AudioWorkletNode | undefined;
      if (ctx.audioWorklet) {
        this.gateReady ??= ctx.audioWorklet.addModule(gateURL);
        await this.gateReady;
        if (capture !== this.capture || !this.mic) return raw.stop();
        gate = new AudioWorkletNode(ctx, "noise-gate", { outputChannelCount: [1] });
        source.connect(gate).connect(bus);
      } else source.connect(bus);
      const track = bus.stream.getAudioTracks()[0];
      this.input = { raw, track, source, level: new Meter(source), gate };
      this.setGate(this.threshold);
      raw.onended = () => {
        if (capture === this.capture) {
          this.failed();
          void this.replaceMic();
          this.warn("麦克风已断开");
        }
      };
      const { Track } = await import("livekit-client/core");
      if (capture !== this.capture) return;
      await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
      this.syncMic();
    } catch {
      raw?.stop();
      if (capture !== this.capture) return;
      this.release();
      this.failed();
      this.warn(!isSecureContext ? "请用 HTTPS 打开以启用麦克风" : "麦克风不可用，请检查设备和权限。仍可收听和聊天");
    } finally {
      if (capture === this.capture) this.loading = false;
    }
  }

  setGate(value: number) {
    this.threshold = value;
    this.input?.gate?.port.postMessage(value / 800);
  }
  meter() {
    return this.mic ? (this.input?.level.level() ?? 0) : 0;
  }
  level(id: string) {
    if (id === this.id) {
      const v = this.meter();
      return v * 100 >= this.threshold ? v : 0;
    }
    return this.remotes.get(id)?.meter.level() ?? 0;
  }

  async setOutput(id: string) {
    this.unlock();
    const context = this.ctx as AudioContext & { setSinkId: (device: string) => Promise<void> };
    await context.setSinkId(id);
    this.output = id;
  }
}
