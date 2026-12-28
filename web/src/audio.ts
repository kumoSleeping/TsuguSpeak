import { Playback } from "./playback";
import { monitor, type Network } from "./network";
import type { CoreRoom, LocalAudioTrack } from "livekit-client/core";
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
  playback: Playback;
  track: MediaStreamTrack;
};

type MicResult = { stream: MediaStream } | { error: unknown };
export type MicRequest = { result: Promise<MicResult>; cancel: () => void };
const opus = { dtx: true, red: true, forceStereo: false };

function micError(error: unknown) {
  if (!isSecureContext) return "请使用 HTTPS 连接，再开启麦克风";
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "麦克风权限被拒绝，请在网站设置中允许后再开麦";
      case "NotFoundError":
      case "OverconstrainedError":
        return "找不到可用的麦克风，请检查输入设备";
      case "NotReadableError":
      case "AbortError":
        return "麦克风无法读取，请检查设备是否被占用";
    }
  }
  return "麦克风不可用，请检查设备和权限。仍可收听和聊天";
}

function connectionError(error: unknown) {
  const reason = (error as { reasonName?: string })?.reasonName;
  if (reason === "NotAllowed") return "语音服务拒绝连接，请重新进房";
  if (reason === "ServerUnreachable" || reason === "WebSocket" || reason === "ServiceNotFound")
    return "无法连接语音信令服务，请检查网络";
  if (
    reason === "Timeout" ||
    (error instanceof Error && /ice|transport|peer connection|timed? ?out/i.test(error.message))
  )
    return "语音线路连接失败，请检查 ICE 和 UDP 连通性";
  return "语音连接失败，正在重试。仍可使用聊天";
}

type Input = {
  source: MediaStreamAudioSourceNode;
  gate?: AudioWorkletNode;
  level: Meter;
  raw: MediaStreamTrack;
  track: MediaStreamTrack;
  sender?: RTCRtpSender;
  local?: LocalAudioTrack;
};

type Events = {
  connected: () => void;
  reconnecting: () => void;
  disconnected: (duplicate: boolean) => void;
  playback: (blocked: boolean) => void;
  network: (stats?: Network) => void;
  devices: (list: MediaDeviceInfo[]) => void;
  micFound: () => void;
};

export class AudioEngine {
  private ctx?: AudioContext;
  private gateReady?: Promise<void>;
  private room?: CoreRoom;
  private input?: Input;
  private prepared?: MicRequest;
  private remotes = new Map<string, Remote>();
  private mix = new Map<string, { volume: number; hush: boolean }>();
  private current = 0;
  private capture = 0;
  private loading = false;
  private restartMic = false;
  private ready = false;
  private kbps = 48;
  private rateQueue = Promise.resolve();
  private stopMonitor?: () => void;
  private blocked = false;
  private missingInput = false;
  private temporary = false;
  private devicesRevision = 0;
  private mic = false;
  private snd = true;
  private id = "";
  device = "";
  output = "";
  ns = true;
  agc = false;
  echo = true;
  limit = true;
  threshold = 0;

  constructor(
    private warn: (message: string) => void,
    private failed: () => void,
    private events: Events,
  ) {
    navigator.mediaDevices?.addEventListener("devicechange", () => void this.devicesChanged());
  }

  // Unlock playback from the user gesture, before awaiting the join request.
  unlock() {
    if (!window.AudioContext) return;
    this.ctx ??= new AudioContext({ latencyHint: "interactive" });
    if (this.ctx.state !== "running") void this.ctx.resume().catch(() => this.playback(true));
  }

  private playback(blocked: boolean) {
    if (!this.room || blocked === this.blocked) return;
    this.blocked = blocked;
    this.events.playback(blocked);
  }

  async resume() {
    const room = this.room;
    if (!room || !this.ctx) return;
    try {
      await Promise.all([
        this.ctx.resume(),
        room.startAudio(),
        ...[...this.remotes.values()].map((p) => p.playback.resume()),
      ]);
      if (room === this.room) this.playback(this.ctx.state !== "running" || !room.canPlaybackAudio);
    } catch {
      if (room === this.room) {
        this.playback(true);
        this.warn("请在浏览器中允许播放声音");
      }
    }
  }

  requestMic(): MicRequest {
    const result = this.captureStream().then(
      (stream) => {
        for (const track of stream.getAudioTracks()) track.enabled = false;
        return { stream };
      },
      (error: unknown) => ({ error }),
    );
    return {
      result,
      cancel: () =>
        void result.then((r) => {
          if ("stream" in r) r.stream.getTracks().forEach((t) => t.stop());
        }),
    };
  }

  private async captureStream() {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: this.device ? { exact: this.device } : undefined,
        sampleRate: 48000,
        channelCount: 1,
        echoCancellation: this.echo,
        noiseSuppression: this.ns,
        autoGainControl: this.agc,
      },
    });
  }

  async connect(ticket: Ticket, id: string, prepared?: MicRequest) {
    this.stop();
    if (this.mic) this.prepared = prepared;
    else prepared?.cancel();
    this.id = id;

    const generation = this.current;
    try {
      this.unlock();
      if (!this.ctx) throw new Error("Web Audio unavailable");
      const { CoreRoom, RoomEvent, Track, DisconnectReason } = await import("livekit-client/core");
      if (generation !== this.current) return;
      this.kbps = ticket.effective_kbps || 48;
      const room = (this.room = new CoreRoom({
        publishDefaults: { audioPreset: { maxBitrate: this.kbps * 1000 }, ...opus },
      }));
      room.localParticipant.on("localSenderCreated", (sender, track) => {
        if (this.room === room && this.input?.track === track.mediaStreamTrack) this.input.sender = sender;
      });
      room.on(RoomEvent.AudioPlaybackStatusChanged, (playing) => {
        if (this.room === room)
          this.playback(
            !playing ||
              this.ctx?.state !== "running" ||
              [...this.remotes.values()].some((p) => p.playback.element.paused),
          );
      });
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
      // A signaling-only reconnect during a server update leaves RTP running.
      room.on(RoomEvent.Reconnecting, () => {
        if (this.room === room) this.events.reconnecting();
      });
      room.on(RoomEvent.Reconnected, () => {
        if (this.room !== room) return;
        this.events.connected();
        this.applyRate();
      });
      room.on(RoomEvent.Disconnected, (reason) => {
        if (this.room !== room || !this.ready) return;
        this.stop();
        this.events.disconnected(reason === DisconnectReason.DUPLICATE_IDENTITY);
      });
      await room.connect(ticket.livekit_url, ticket.token);
      if (this.room !== room) return;
      this.ready = true;
      this.stopMonitor = monitor(room, this.events.network);
      this.events.connected();
      this.playback(this.ctx.state !== "running" || !room.canPlaybackAudio || this.blocked);
      this.syncMic();
    } catch (err) {
      if (generation !== this.current) return;
      this.warn(!window.AudioContext ? "浏览器不支持音频播放，仍可聊天" : connectionError(err));
      this.stop();
      this.events.disconnected(false);
    }
  }

  stop() {
    this.current++;
    this.capture++;
    this.prepared?.cancel();
    this.prepared = undefined;
    this.devicesRevision++;
    this.missingInput = false;
    this.stopMonitor?.();
    this.stopMonitor = undefined;
    this.events.network();
    this.playback(false);
    this.restartMic = this.loading = this.ready = false;
    this.release();
    for (const id of this.remotes.keys()) this.remove(id);
    const room = this.room;
    this.room = undefined;
    void room?.disconnect().catch(() => this.warn("语音连接未正常关闭"));
  }

  private release() {
    const input = this.input;
    this.input = undefined;
    if (!input) return;
    input.raw.onended = null;
    input.raw.stop();
    input.source.disconnect();
    input.gate?.disconnect();
    input.track.stop();
  }

  private remove(id: string) {
    const peer = this.remotes.get(id);
    if (!peer) return;
    peer.playback.close();
    peer.source.disconnect();
    this.remotes.delete(id);
  }

  private receive(id: string, track: MediaStreamTrack) {
    this.remove(id);
    const ctx = this.ctx!,
      stream = new MediaStream([track]);
    const source = ctx.createMediaStreamSource(stream);
    const playback = new Playback(source, () => this.playback(true));
    this.remotes.set(id, { source, playback, meter: new Meter(source), track });
    if (this.output) void playback.element.setSinkId(this.output).catch(() => this.warn("无法使用选定的扬声器"));
    this.apply(id);
  }

  private apply(id: string) {
    const { volume, hush } = this.get(id);
    this.remotes.get(id)?.playback.mix(volume, !this.snd || hush, this.limit);
  }
  setLimit(enabled: boolean) {
    this.limit = enabled;
    for (const id of this.remotes.keys()) this.apply(id);
  }

  get(id: string) {
    return this.mix.get(id) ?? { volume: 100, hush: false };
  }
  set(id: string, change: { volume?: number; hush?: boolean }) {
    this.mix.set(id, { ...this.get(id), ...change });
    this.apply(id);
  }

  controls({ mic, snd, temp }: Controls) {
    this.temporary = temp;
    this.snd = snd;
    this.mic = mic && snd;
    if (!this.mic) {
      this.prepared?.cancel();
      this.prepared = undefined;
    }
    for (const id of this.remotes.keys()) this.apply(id);
    this.syncMic();
  }

  setBitrate(kbps: number) {
    if (this.kbps === kbps) return;
    this.kbps = kbps;
    this.applyRate();
  }

  private applyRate() {
    const sender = this.input?.sender;
    if (!sender || this.loading) return;
    // Serialize getParameters/setParameters pairs: each has a transaction id.
    this.rateQueue = this.rateQueue
      .then(async () => {
        if (this.input?.sender !== sender) return;
        const params = sender.getParameters();
        if (!params.encodings.length || params.encodings.every((e) => e.maxBitrate === this.kbps * 1000)) return;
        for (const encoding of params.encodings) encoding.maxBitrate = this.kbps * 1000;
        await sender.setParameters(params);
      })
      .catch(() => {
        if (this.input?.sender === sender) this.warn("浏览器未能更新发送码率");
      });
  }

  private async devicesChanged() {
    const revision = ++this.devicesRevision;
    const list = await navigator.mediaDevices.enumerateDevices().catch(() => undefined);
    if (!list || revision !== this.devicesRevision) return;
    const has = (kind: MediaDeviceKind, id: string) => list.some((d) => d.kind === kind && d.deviceId === id);
    if (this.output && !has("audiooutput", this.output)) {
      try {
        await this.setOutput("");
      } catch {
        this.playback(true);
      }
    }
    if (this.device && !has("audioinput", this.device)) {
      this.device = "";
      await this.replaceMic();
    }
    if (this.ready && this.missingInput && list.some((d) => d.kind === "audioinput")) {
      this.missingInput = false;
      this.events.micFound();
    }
    if (this.ready && this.ctx?.state !== "running") this.unlock();
    this.events.devices(list);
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
    if (this.loading) {
      this.restartMic = true;
      return;
    }
    const capture = ++this.capture;
    this.loading = true;
    const track = this.input?.track;
    if (track) {
      try {
        await this.room.localParticipant.unpublishTrack(track, false);
      } catch {
        if (capture === this.capture) this.warn("麦克风切换失败，请重新开麦");
      }
    }
    if (capture !== this.capture) return;
    this.release();
    this.restartMic = this.loading = false;
    this.syncMic();
  }

  private async openMic() {
    const capture = ++this.capture,
      room = this.room!,
      ctx = this.ctx!;
    this.loading = true;
    let raw: MediaStreamTrack | undefined;
    try {
      this.missingInput = false;
      const prepared = this.prepared;
      this.prepared = undefined;
      const result = await (prepared ?? this.requestMic()).result;
      if ("error" in result) throw result.error;
      const stream = result.stream;
      raw = stream.getAudioTracks()[0];
      if (capture !== this.capture || !this.mic) return raw.stop();
      raw.enabled = true;
      const source = ctx.createMediaStreamSource(stream);
      const input: Input = { raw, track: raw, source, level: new Meter(source) };
      this.input = input;
      if (this.threshold > 0) {
        const next = await this.gated(input);
        if (input !== this.input) {
          next?.track.stop();
          return;
        }
        if (next) Object.assign(input, next);
      }
      this.syncMic();
      raw.onended = () => {
        if (capture === this.capture) {
          this.device = "";
          void this.replaceMic();
          void this.devicesChanged();
          this.warn("麦克风已断开，切换到系统默认设备");
        }
      };
      const { Track } = await import("livekit-client/core");
      if (capture !== this.capture) return;
      const pub = await room.localParticipant.publishTrack(input.track, {
        source: Track.Source.Microphone,
        ...opus,
        audioPreset: { maxBitrate: this.kbps * 1000 },
      });
      if (capture !== this.capture) return;
      input.local = pub.audioTrack;
      this.syncMic();
    } catch (err) {
      raw?.stop();
      if (capture !== this.capture) return;
      this.release();
      if (err instanceof DOMException && ["OverconstrainedError", "NotFoundError"].includes(err.name)) {
        if (this.device) {
          this.device = "";
          return void this.replaceMic();
        }
        this.missingInput = this.mic && !this.temporary;
      }
      this.failed();
      this.warn(micError(err));
    } finally {
      if (capture === this.capture) {
        this.loading = false;
        this.applyRate();
        if (this.restartMic) void this.replaceMic();
        else void this.switchGate();
      }
    }
  }

  private async gated(input: Input) {
    const ctx = this.ctx!;
    if (!ctx.audioWorklet) {
      this.threshold = 0;
      this.warn("浏览器不支持噪声门，已关闭门限");
      return;
    }
    this.gateReady ??= ctx.audioWorklet.addModule(gateURL);
    await this.gateReady;
    if (input !== this.input || !this.threshold) return;
    const bus = ctx.createMediaStreamDestination();
    bus.channelCount = 1;
    const gate = new AudioWorkletNode(ctx, "noise-gate", { outputChannelCount: [1] });
    gate.port.postMessage(this.threshold / 800);
    input.source.connect(gate).connect(bus);
    return { gate, track: bus.stream.getAudioTracks()[0] };
  }

  // Keep the capture device and sender intact across zero. A new publication
  // would renegotiate the audio stream every time the slider crossed zero.
  private async switchGate() {
    const input = this.input;
    if (!input?.local || this.loading || !!input.gate === !!this.threshold) return;
    this.loading = true;
    let next;
    try {
      next = this.threshold > 0 ? await this.gated(input) : undefined;
      if (input !== this.input) {
        next?.track.stop();
        return;
      }
      const track = next?.track ?? input.raw;
      if (track !== input.track) {
        await input.local.replaceTrack(track, { userProvidedTrack: true });
        if (input !== this.input) {
          next?.track.stop();
          return;
        }
        if (input.gate) {
          input.source.disconnect(input.gate);
          input.gate.disconnect();
          input.track.stop();
        }
        input.gate = next?.gate;
        input.track = track;
        input.gate?.port.postMessage(this.threshold / 800);
        this.syncMic();
      }
    } catch {
      next?.gate.disconnect();
      next?.track.stop();
      if (input !== this.input) return;
      this.warn("无法切换噪声门，正在重新打开麦克风");
      this.restartMic = true;
    } finally {
      if (input === this.input) {
        this.loading = false;
        if (this.restartMic) void this.replaceMic();
        else void this.switchGate();
      }
    }
  }

  setGate(value: number) {
    this.threshold = value;
    this.input?.gate?.port.postMessage(value / 800);
    void this.switchGate();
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
    await Promise.all([...this.remotes.values()].map((peer) => peer.playback.element.setSinkId(id)));
    this.output = id;
  }
}
