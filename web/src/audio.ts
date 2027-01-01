import { Cues, type Cue } from "./cues";
import { Diagnostics } from "./diag";
import { MicTest, type MicTestMode, type MicTestState } from "./mic-test";
import { browserNoise } from "./noise";
import { pref } from "./ui";
import { MemberMix, Stands, type ScrubSnapshot } from "./mix";
import { Playback } from "./playback";
import { monitor, type Downlink, type Network } from "./network";
import type { CoreRoom, LocalAudioTrack } from "livekit-client/core";
import type { Controls, Ticket } from "./api";
import type { Expander, MicGain, TxAudio, TxMeter } from "./tx-audio";
export type { MicTestMode, MicTestState } from "./mic-test";

const txGainKey = "tsuguspeak.txgain.v2";

export type AndroidRouteMode = "media" | "call_speaker" | "call_earpiece" | "call_headset" | "call_auto";
export type AndroidRouteInfo = {
  mode: AndroidRouteMode;
  label: string;
  earpiece: boolean;
  headset: boolean;
};
export type MobileSpeakerMode = "media" | "call";

type TsuguAndroidBridge = {
  getAudioRouteJson?: () => string;
  setAudioRoute?: (mode: string) => void;
};

function androidBridge(): TsuguAndroidBridge | undefined {
  return (window as Window & { TsuguAndroid?: TsuguAndroidBridge }).TsuguAndroid;
}

function isMacPlatform() {
  return /\bMac/i.test(navigator.platform || navigator.userAgent);
}

function isMobilePlatform() {
  if (androidBridge()) return true;
  if ((window as Window & { _wails?: { desktop?: boolean } })._wails?.desktop) return false;
  return (
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function isAndroid() {
  return !!androidBridge() || /Android/i.test(navigator.userAgent);
}

function inShell() {
  return !!androidBridge() || !!(window as Window & { _wails?: { desktop?: boolean } })._wails?.desktop;
}

function parseAndroidRoute(raw: unknown): AndroidRouteInfo | undefined {
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== "object") return undefined;
    const rec = obj as Record<string, unknown>;
    const mode = rec.mode;
    if (
      mode !== "media" &&
      mode !== "call_speaker" &&
      mode !== "call_earpiece" &&
      mode !== "call_headset" &&
      mode !== "call_auto"
    )
      return undefined;
    return {
      mode,
      label: typeof rec.label === "string" ? rec.label : mode === "media" ? "扬声器" : "通话自动",
      earpiece: Boolean(rec.earpiece),
      headset: Boolean(rec.headset),
    };
  } catch {
    return undefined;
  }
}

// LiveKit injects public Google/Twilio STUN URLs by default; strip them so Mainland China links
// never stall on blackholed STUN probes while keeping any custom STUN or TURN relays intact.
const blockedPublicStun = /^stun:(?:[\w-]+\.)*(?:google|twilio)\.com(?::|$)/i;
const patchedEngines = new WeakSet<object>();
function stripBlockedPublicStun(room: CoreRoom) {
  const engine = (room as unknown as { engine?: { makeRTCConfiguration?: (res?: unknown) => RTCConfiguration } })
    .engine;
  const proto = engine && Object.getPrototypeOf(engine);
  if (!proto || typeof proto.makeRTCConfiguration !== "function" || patchedEngines.has(proto)) return;
  const orig = proto.makeRTCConfiguration as (this: unknown, res?: unknown) => RTCConfiguration;
  proto.makeRTCConfiguration = function (res?: unknown) {
    const cfg = orig.call(this, res);
    if (Array.isArray(cfg?.iceServers)) {
      cfg.iceServers = cfg.iceServers.flatMap((entry) => {
        const raw = Array.isArray(entry.urls) ? entry.urls : typeof entry.urls === "string" ? [entry.urls] : [];
        const urls = raw.filter((u) => !blockedPublicStun.test(u));
        return urls.length ? [{ ...entry, urls }] : [];
      });
    }
    return cfg;
  };
  patchedEngines.add(proto);
}
function readAutoGain(device: string) {
  try {
    const raw = JSON.parse(localStorage.getItem(txGainKey) ?? "{}");
    const v = raw?.[device || "default"];
    return Number.isFinite(v) ? Math.max(-12, Math.min(12, v)) : undefined;
  } catch {
    return undefined;
  }
}
function saveAutoGain(device: string, db: number) {
  try {
    const raw = JSON.parse(localStorage.getItem(txGainKey) ?? "{}");
    raw[device || "default"] = Math.max(-12, Math.min(12, Math.round(db * 100) / 100));
    localStorage.setItem(txGainKey, JSON.stringify(raw));
  } catch {}
}

// Shared 21.3 ms buffer: keeps low-voice peaks intact during 30 Hz / 10 Hz polls without per-member allocations.
const meterSamples = new Float32Array(1024);

class Meter {
  private analyser: AnalyserNode;
  constructor(from: AudioNode) {
    this.analyser = from.context.createAnalyser();
    this.analyser.fftSize = meterSamples.length;
    from.connect(this.analyser);
  }
  rms() {
    this.analyser.getFloatTimeDomainData(meterSamples);
    let e = 0;
    for (let i = 0; i < meterSamples.length; i++) e += meterSamples[i] * meterSamples[i];
    return Math.sqrt(e / meterSamples.length);
  }
  level() {
    return Math.min(1, this.rms() * 8);
  }
}

type Remote = {
  source: MediaStreamAudioSourceNode;
  meter: Meter;
  playback: Playback;
  /** What of it reaches the speaker, for the echo guard. */
  far: GainNode;
  track: MediaStreamTrack;
  receiver?: RTCRtpReceiver;
  bufferTargetMs?: number;
  bufferSupported?: boolean;
  calmTicks?: number;
  /** How loud it is played right now, on its way to what it is set to. */
  heard?: number;
};

type MicResult = { stream: MediaStream } | { error: unknown };
export type MicRequest = { result: Promise<MicResult | undefined>; cancel: () => void; device?: string };
// Keep both DTX (protects the 3 Mbps egress cap and SPEC §1) and RED.
const opus = { dtx: true, red: true, forceStereo: false };
// Destructure directly on the dynamic import so Vite/Rolldown keeps tree-shaking unused livekit exports.
const loadLiveKit = () =>
  import("livekit-client/core").then(({ CoreRoom, RoomEvent, Track, DisconnectReason }) => ({
    CoreRoom,
    RoomEvent,
    Track,
    DisconnectReason,
  }));

// A browser remembers a module that failed to load, as when the server is being updated, and
// fails it again at once: no retry in this page can work. The call goes on after a reload.
function reloadOnce() {
  const key = "tsuguspeak.module.reload";
  try {
    if (Date.now() - Number(sessionStorage.getItem(key)) < 60_000) return;
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    return;
  }
  location.reload();
}

function micError(error: unknown) {
  if (!isSecureContext) return "使用麦克风需要 HTTPS";
  if (error instanceof DOMException) {
    switch (error.name) {
      case "TimeoutError":
        return "开麦超时，请重试";
      case "NotAllowedError":
      case "SecurityError":
        return "麦克风权限未允许";
      case "NotFoundError":
      case "OverconstrainedError":
        return "没有麦克风";
      case "NotReadableError":
      case "AbortError":
        return "麦克风被占用";
    }
  }
  return "麦克风不可用";
}

function connectionError(error: unknown) {
  const reason = (error as { reasonName?: string })?.reasonName;
  if (reason === "NotAllowed") return "语音连接被拒绝";
  if (reason === "ServerUnreachable" || reason === "WebSocket" || reason === "ServiceNotFound")
    return "无法连接语音服务器";
  if (
    reason === "Timeout" ||
    (error instanceof Error && /ice|transport|peer connection|timed? ?out/i.test(error.message))
  )
    return "语音线路不通";
  return "语音连接失败，重试中";
}

type SendEffects = {
  tx: TxAudio;
  track: MediaStreamTrack;
  level: Meter;
  noise: boolean;
  loaded: boolean;
};

type Input = {
  device: string;
  source: MediaStreamAudioSourceNode;
  effects?: SendEffects;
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
  isolate: () => boolean;
  micState: (starting: boolean) => void;
};

export class AudioEngine {
  private ctx?: AudioContext;
  private lastOverload = -Infinity;
  private room?: CoreRoom;
  private closing = Promise.resolve();
  private input?: Input;
  private prepared?: MicRequest;
  private acquiring?: MicRequest;
  private remotes = new Map<string, Remote>();
  private mix = new MemberMix();
  private stands = new Stands();
  private glider = 0;
  private glided = 0;
  private player = new Cues();
  private history = new Diagnostics();
  private test?: MicTest;
  private current = 0;
  private capture = 0;
  private loading = false;
  private restartMic = false;
  private deferredMic = false;
  private ready = false;
  private roomName = "";
  private kbps = 48;
  private rateQueue = Promise.resolve();
  private stopMonitor?: () => void;
  private blocked = false;
  private lastMicStarting = false;
  private devicesRevision = 0;
  private mic = false;
  private snd = true;
  private far?: GainNode;
  private id = "";
  private activeDevice = "";
  private sink = "";
  private sinkQueue = Promise.resolve();
  preferredDevice = "";
  preferredOutput = "";
  mobileSpeakerMode: MobileSpeakerMode = "media";
  private preloaded = false;
  private icePrimed = false;
  private mutedRelease = false;
  private temp = false;
  private holdWarm = false;
  private non48kDevices = new Set<string>();
  get hasAndroidBridge() {
    const b = androidBridge();
    return Boolean(b?.getAudioRouteJson || b?.setAudioRoute);
  }
  get isMobile() {
    return isMobilePlatform();
  }
  get mobileMediaSpeaker() {
    return this.isMobile && this.mobileSpeakerMode === "media";
  }
  /**
   * The system's echo canceller puts Android in call mode for as long as the mic is open, and
   * the phone maker then decides where sound comes out, often the earpiece. Plain speaker mode
   * never asks for it. The send chain keeps the echo out by itself there.
   */
  private get ownEcho() {
    return isAndroid() && this.mobileMediaSpeaker;
  }
  private get systemEcho() {
    return this.echo && !this.ownEcho;
  }
  get device() {
    return this.activeDevice;
  }
  set device(id: string) {
    this.devicesRevision++;
    if (id !== this.activeDevice) this.stopTest();
    this.preferredDevice = this.activeDevice = id;
  }
  get output() {
    return this.sink;
  }
  set output(id: string) {
    this.preferredOutput = id;
    this.sink = typeof HTMLMediaElement.prototype.setSinkId === "function" ? id : "";
  }
  ns = true;
  echo = true;
  cues = true;
  readonly txProtect = true;
  readonly balance = true;
  expander: Expander = { enabled: true, auto: true, thresholdDb: -42 };
  micGain: MicGain = { auto: true, manualDb: 0 };
  private workletFailed = false;
  private modelFailed = false;

  constructor(
    private warn: (message: string) => void,
    private failed: () => void,
    private events: Events,
  ) {
    navigator.mediaDevices?.addEventListener("devicechange", () => void this.devicesChanged());
    if (navigator.mediaDevices) queueMicrotask(() => void this.devicesChanged());
    const initialRoute = this.androidAudioRoute();
    if (initialRoute) this.mobileSpeakerMode = initialRoute.mode === "media" ? "media" : "call";
    window.addEventListener("tsugu:android-route", (ev) => {
      const info = parseAndroidRoute((ev as CustomEvent).detail);
      if (info) this.applyMobileSpeakerMode(info.mode === "media" ? "media" : "call");
    });
  }

  preload() {
    if (this.preloaded) return;
    this.preloaded = true;
    void loadLiveKit().catch(() => {});
    if (typeof AudioWorkletNode !== "undefined") void import("./tx-audio").catch(() => {});
  }

  androidAudioRoute(): AndroidRouteInfo | undefined {
    return parseAndroidRoute(androidBridge()?.getAudioRouteJson?.());
  }

  setAndroidAudioRoute(mode: AndroidRouteMode | string) {
    androidBridge()?.setAudioRoute?.(mode);
    this.applyMobileSpeakerMode(mode === "media" ? "media" : "call");
  }

  setMobileSpeakerMode(mode: MobileSpeakerMode) {
    this.applyMobileSpeakerMode(mode);
  }

  private guardEcho() {
    this.input?.effects?.tx.setEcho(this.echo && this.ownEcho);
  }

  private applyMobileSpeakerMode(mode: MobileSpeakerMode) {
    if (this.mobileSpeakerMode === mode) return;
    this.mobileSpeakerMode = mode;
    // Still opening with the mode of a moment ago: open once more when done.
    if (this.loading && isAndroid()) this.restartMic = true;
    if (!this.isMobile || !this.input) return;
    this.guardEcho();
    if (this.mic && isAndroid()) void this.replaceMic();
    if (!this.mic && mode === "media" && this.input.raw.readyState === "live") {
      this.holdWarm = false;
      this.mutedRelease = true;
      this.input.raw.onended = null;
      this.input.raw.stop();
      this.emitMicState();
    }
  }

  get testing() {
    return !!this.test;
  }

  testMic(onState: (state: MicTestState) => void) {
    this.stopTest();
    const error = (error: string) => onState({ phase: "error", progress: 0, mode: "processed", error });
    this.unlock();
    if (!this.ctx?.audioWorklet) return error("当前环境不支持试麦");
    if (!this.events.isolate()) return error("请在通话标签页试麦");
    // Do not wait for a fade or a network acknowledgement before recording.
    if (this.input) this.input.raw.enabled = this.input.track.enabled = false;
    const test = new MicTest(
      this.ctx,
      this.requestMic(),
      (state) => {
        if (this.test !== test) return;
        if (state.phase === "error" || state.phase === "stopped") this.test = undefined;
        onState(state);
      },
      micError,
    );
    this.test = test;
    const device = this.device;
    void test.start(this.expander, this.ns, this.micGain, readAutoGain(device), (db) => saveAutoGain(device, db));
  }

  playTest(mode: MicTestMode) {
    this.unlock();
    void this.test?.play(mode, this.output);
  }

  stopTest() {
    this.test?.stop();
  }

  diagnostics() {
    return this.history.members().filter((row) => this.remotes.has(row.id));
  }

  private setup() {
    const input = this.input;
    const settings = input?.raw.getSettings();
    const mode = !input || !this.mic ? "闭麦" : input.effects?.loaded ? "RNNoise"
      : settings?.noiseSuppression ? "浏览器" : input.effects?.noise ? "加载中" : "关";
    const gate = !this.mic || !input?.effects || !this.expander.enabled ? "关" :
      (this.expander.auto ? "自动 " : "手动 ") + Math.round(this.txMeter().thresholdDb) + " dB";
    const ec = settings?.echoCancellation === true ? "开" : settings?.echoCancellation === false ? "关" : "—";
    const agc = settings?.autoGainControl === true ? "开" : settings?.autoGainControl === false ? "关" : "—";
    const m = this.txMeter();
    const autoText = this.micGain.auto
      ? `开 ${(m.autoGainDb ?? 0) >= 0 ? "+" : ""}${(m.autoGainDb ?? 0).toFixed(1)} dB`
      : "关";
    const manualText = `${this.micGain.manualDb >= 0 ? "+" : ""}${this.micGain.manualDb.toFixed(0)} dB`;
    const baseMs = this.ctx && Number.isFinite(this.ctx.baseLatency) ? Math.round(this.ctx.baseLatency * 1000) + " ms" : "—";
    return "采集 " + (settings?.sampleRate ?? "—") + " Hz  处理 " + (this.ctx?.sampleRate ?? "—") +
      " Hz  延迟 " + baseMs + "  码率上限 " + this.kbps + " kbps  DTX 开 RED 开  回声消除 " + ec +
      "  浏览器AGC " + agc + "  自动增益 " + autoText + "  手动增益 " + manualText + "  降噪 " + mode + "  门限 " + gate;
  }

  diagnosticText() {
    return this.history.text(this.setup());
  }

  markConnection(event: "重连" | "重新连接成功" | "连接失败" | "断线" | "已连接") {
    this.history.mark(event);
  }

  // Unlock playback from the user gesture, before awaiting the join request.
  unlock() {
    if (!window.AudioContext) return;
    if (!this.ctx) {
      // RNNoise only runs at 48 kHz, while the default rate follows the output device
      // (44.1 kHz sound cards, 16/24 kHz Bluetooth calls). Firefox cannot connect a
      // microphone to a graph with another rate, and has noise suppression of its own.
      this.ctx = new AudioContext({
        latencyHint: "interactive",
        ...(!/Firefox\//.test(navigator.userAgent) && { sampleRate: 48000 }),
      });
      // A suspended graph can advertise a live but silent destination track.
      // Stay on the microphone itself until rendering actually resumes.
      this.ctx.onstatechange = () => {
        void this.switchProcessing();
        for (const id of this.remotes.keys()) this.apply(id);
      };
    }
    if (this.ctx.state !== "running") void this.ctx.resume().catch(() => this.playback(true));
  }

  /** A soft sound of the page's own, through the chosen speaker: someone in or out, a key on or off. */
  cue(kind: Cue) {
    if (!this.cues || this.ctx?.state !== "running" || (!this.snd && kind !== "snd_off")) return;
    void this.sounded(kind).catch(() => {});
  }

  /** One heard when asked for, whatever is on or off. */
  async tryCue(kind: Cue) {
    this.unlock();
    const ctx = this.ctx;
    if (!ctx) return;
    await ctx.resume();
    await this.sounded(kind);
  }

  private async sounded(kind: Cue) {
    await this.player.play(this.ctx!, kind, this.sink);
    if (!this.room) this.player.close();
  }

  /** The server's own sounds, in the place of those made here. */
  set sounds(files: Record<string, string> | undefined) {
    this.player.use(this.ctx, files);
  }

  get cueVolume() {
    return this.player.volume;
  }
  set cueVolume(volume: number) {
    this.player.volume = volume;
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
        this.warn("浏览器未允许播放声音");
      }
    }
  }

  async canRestoreMic() {
    let timer = 0;
    try {
      const permission = await Promise.race([
        navigator.permissions.query({ name: "microphone" }),
        new Promise<undefined>((resolve) => {
          timer = window.setTimeout(resolve, 1000);
        }),
      ]);
      // The app shells answer for the page, and WebKit there never says more than "prompt".
      return permission?.state === "granted" || (permission?.state === "prompt" && inShell() && pref("mic") === "on");
    } catch {
      // Firefox and some webviews do not expose microphone permission status.
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  requestMic(automatic = false): MicRequest {
    if (!this.ctx) this.unlock();
    // getUserMedia has no abort signal. Settle the caller on cancellation
    // and stop any stream the browser grants after that point.
    let cancel!: () => void;
    const result = new Promise<MicResult | undefined>((resolve) => {
      let expired = false;
      let stream: MediaStream | undefined;
      const timer = window.setTimeout(
        () => {
          expired = true;
          resolve({ error: new DOMException("Microphone request timed out", "TimeoutError") });
        },
        automatic ? 5000 : 45000,
      );
      cancel = () => {
        clearTimeout(timer);
        expired = true;
        stream?.getTracks().forEach((t) => t.stop());
        resolve(undefined);
      };
      void this.captureStream().then(
        (value) => {
          clearTimeout(timer);
          stream = value;
          if (expired) return value.getTracks().forEach((t) => t.stop());
          for (const track of value.getAudioTracks()) track.enabled = false;
          resolve({ stream: value });
        },
        (error) => {
          clearTimeout(timer);
          resolve({ error });
        },
      );
    });
    return { result, cancel };
  }

  private cancelMic() {
    this.prepared?.cancel();
    this.prepared = undefined;
    this.acquiring?.cancel();
    this.acquiring = undefined;
  }

  private constraints(requireProcessing = false): MediaTrackConstraints {
    const flag = (value: boolean) => (requireProcessing ? { exact: value } : value);
    return {
      deviceId: this.device ? { exact: this.device } : undefined,
      sampleRate: 48000,
      channelCount: 1,
      echoCancellation: flag(this.systemEcho),
      noiseSuppression: flag(this.ns && !this.useModel),
      autoGainControl: flag(false),
    };
  }

  // On macOS WKWebView, joining muted without prior capture restricts WebRTC host candidate
  // enumeration to the default route (utun 198.18.0.1 under TUN), blackholing TUN-bypassed UDP.
  // Briefly opening a disabled track when permission is already granted unlocks physical interfaces.
  private async primeNetworkInterfaces(): Promise<(() => void) | undefined> {
    if (
      !isMacPlatform() ||
      this.icePrimed ||
      this.mic ||
      this.input ||
      this.prepared ||
      this.acquiring ||
      !navigator.mediaDevices?.getUserMedia ||
      !navigator.permissions?.query
    )
      return undefined;
    let permTimer = 0;
    try {
      const perm = await Promise.race([
        navigator.permissions.query({ name: "microphone" }),
        new Promise<undefined>((resolve) => {
          permTimer = window.setTimeout(resolve, 100);
        }),
      ]);
      if (perm?.state !== "granted") return undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(permTimer);
    }
    if (this.mic || this.input || this.prepared || this.acquiring) return undefined;
    let released = false;
    let capTimer = 0;
    const capture = navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        this.icePrimed = true;
        for (const t of stream.getTracks()) {
          t.enabled = false;
          if (released) t.stop();
        }
        return released ? undefined : stream;
      })
      .catch(() => undefined);
    const stream = await Promise.race([
      capture,
      new Promise<undefined>((resolve) => {
        capTimer = window.setTimeout(resolve, 250);
      }),
    ]);
    clearTimeout(capTimer);
    if (!stream) {
      released = true;
      return undefined;
    }
    return () => {
      if (released) return;
      released = true;
      for (const t of stream.getTracks()) t.stop();
    };
  }

  private async captureStream(requireProcessing = false) {
    return navigator.mediaDevices.getUserMedia({ audio: this.constraints(requireProcessing) });
  }

  async connect(ticket: Ticket, id: string, silent = false) {
    // A manual unmute can precede the ticket response.
    const closing = this.stop(true);
    // Only a new session in the same room has to follow the end of the old one.
    const again = this.roomName === ticket.room_name;
    this.roomName = ticket.room_name;
    this.id = id;
    this.workletFailed = this.modelFailed = false;

    const generation = this.current;
    try {
      this.unlock();
      if (!this.ctx) throw new Error("Web Audio unavailable");
      if (again) await closing;
      if (generation !== this.current) return;
      const corePromise = loadLiveKit().catch((error) => {
        if (generation === this.current) reloadOnce();
        throw error;
      });
      if (this.processing) void import("./tx-audio").catch(() => {});
      const { CoreRoom, RoomEvent, Track, DisconnectReason } = await corePromise;
      if (generation !== this.current) return;
      this.kbps = ticket.effective_kbps || 48;
      const room = (this.room = new CoreRoom({
        publishDefaults: { audioPreset: { maxBitrate: this.kbps * 1000 }, ...opus },
      }));
      stripBlockedPublicStun(room);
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
        if (this.room === room && track.kind === Track.Kind.Audio)
          this.receive(p.identity, track.mediaStreamTrack, (track as { receiver?: RTCRtpReceiver }).receiver);
      });
      room.on(RoomEvent.TrackUnsubscribed, (track, _, p) => {
        if (this.remotes.get(p.identity)?.track === track.mediaStreamTrack) this.remove(p.identity);
      });
      // The SFU unpublishes the microphone when a moderator revokes permission.
      room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (this.room !== room || !this.input || publication.track?.mediaStreamTrack !== this.input.track) return;
        this.release();
        // A room disconnect also unpublishes tracks before the final disconnect event.
        queueMicrotask(() => {
          if (this.room === room) this.syncMic();
        });
      });
      room.on(RoomEvent.ParticipantPermissionsChanged, (_, participant) => {
        if (this.room === room && participant.isLocal) this.syncMic();
      });
      // A signaling-only reconnect during a server update leaves RTP running.
      room.on(RoomEvent.Reconnecting, () => {
        if (this.room !== room) return;
        this.markConnection("重连");
        this.events.reconnecting();
      });
      room.on(RoomEvent.Reconnected, () => {
        if (this.room !== room) return;
        this.markConnection("重新连接成功");
        this.events.connected();
        this.applyRate();
      });
      room.on(RoomEvent.Disconnected, (reason) => {
        // A takeover can arrive before connect() resolves. Yield immediately
        // so its rejection cannot start a retry against the new owner.
        const duplicate = reason === DisconnectReason.DUPLICATE_IDENTITY;
        if (this.room !== room || (!this.ready && !duplicate)) return;
        this.markConnection("断线");
        this.stop();
        this.events.disconnected(duplicate);
      });
      // A microphone kept from the last call goes into the join itself.
      if (this.mic && this.prepared?.device !== undefined) await this.openMic(true);
      if (this.room !== room) return;
      const releasePrime = await this.primeNetworkInterfaces();
      try {
        if (this.room !== room) return;
        await room.connect(ticket.livekit_url, ticket.token);
      } finally {
        releasePrime?.();
      }
      if (this.room !== room) return;
      this.ready = true;
      this.player.open(this.ctx, this.sink);
      this.markConnection("已连接");
      this.stopMonitor = monitor(room, (stats, tracks, uplink) => {
        this.tuneJitter(tracks);
        this.history.sample(tracks, this.setup(), uplink);
        this.events.network(stats);
      });
      this.events.connected();
      this.playback(this.ctx.state !== "running" || !room.canPlaybackAudio || this.blocked);
      this.syncMic();
    } catch (err) {
      if (generation !== this.current) return;
      this.markConnection("连接失败");
      if (!silent) this.warn(!window.AudioContext ? "浏览器不支持语音" : connectionError(err));
      this.stop();
      this.events.disconnected(false);
    }
  }

  /** keepMic: another call follows, and takes over the open microphone. */
  stop(keepMic = false) {
    const kept = keepMic && this.mic ? (this.prepared ?? this.keepMic()) : undefined;
    if (kept) this.prepared = undefined;
    this.stopTest();
    this.player.close();
    this.current++;
    this.capture++;
    this.cancelMic();
    this.prepared = kept;
    this.devicesRevision++;
    this.stopMonitor?.();
    this.stopMonitor = undefined;
    this.events.network();
    this.playback(false);
    this.deferredMic = this.restartMic = this.loading = this.ready = this.mutedRelease = this.temp = this.holdWarm = false;
    this.release();
    this.emitMicState();
    for (const id of this.remotes.keys()) this.remove(id);
    const room = this.room;
    this.room = undefined;
    // stop() can be called by the view, a handoff or a stale connect attempt.
    // Keep the outstanding close even when a later stop finds no current room.
    if (room) this.closing = room.disconnect().catch(() => this.warn("语音连接未正常关闭"));
    return this.closing;
  }

  // Closing and reopening the device can take a second, and makes a Bluetooth
  // headset change profiles twice. A clone holds it open, silent, in between.
  private keepMic(): MicRequest | undefined {
    const input = this.input;
    if (!input?.local || this.loading || this.deferredMic || input.raw.readyState !== "live") return;
    const raw = input.raw.clone();
    raw.enabled = false;
    const kept: MicRequest = {
      result: Promise.resolve({ stream: new MediaStream([raw]) }),
      cancel: () => raw.stop(),
      device: input.device,
    };
    raw.onended = () => {
      if (this.prepared === kept) this.prepared = undefined;
    };
    return kept;
  }

  private release() {
    const input = this.input;
    this.input = undefined;
    if (input) this.dispose(input);
  }

  private dispose(input: Input) {
    input.raw.onended = null;
    input.raw.stop();
    this.detach(input, input.effects);
    input.source.disconnect();
  }

  private remove(id: string) {
    const peer = this.remotes.get(id);
    if (!peer) return;
    peer.playback.close();
    peer.source.disconnect();
    peer.far.disconnect();
    this.remotes.delete(id);
  }

  private tuneJitter(tracks: Downlink[]) {
    for (const t of tracks) {
      const peer = this.remotes.get(t.id);
      if (!peer) continue;
      if (peer.bufferSupported === false) {
        t.bufferSupported = false;
        t.bufferTargetMs = null;
        continue;
      }
      const activeConcealed = t.audio && t.audio.silent !== null ? Math.max(0, t.audio.concealed - t.audio.silent) : 0;
      const cur = peer.bufferTargetMs ?? 0;
      let need = 0;
      if (t.jitter !== null && t.jitter >= 22) need = Math.max(need, Math.ceil((t.jitter * 2.2) / 20) * 20);
      if (activeConcealed > 0) need = Math.max(need, (cur || 60) + 20);
      if (need > 0) {
        peer.calmTicks = 0;
        const next = Math.min(180, Math.max(60, need));
        if (next > cur) this.applyBufferTarget(peer, next);
      } else if (cur > 0 && (t.jitter === null || t.jitter < 20) && activeConcealed === 0) {
        peer.calmTicks = (peer.calmTicks ?? 0) + 1;
        if (peer.calmTicks >= 5) {
          peer.calmTicks = 0;
          this.applyBufferTarget(peer, cur - 20 >= 60 ? cur - 20 : 0);
        }
      }
      t.bufferSupported = peer.bufferSupported ?? null;
      t.bufferTargetMs = peer.bufferSupported ? (peer.bufferTargetMs || null) : null;
    }
  }

  private supportsBufferTarget(receiver?: RTCRtpReceiver) {
    const rx = receiver as unknown as Record<string, unknown> | undefined;
    return !!rx && ("jitterBufferTarget" in rx || "playoutDelayHint" in rx);
  }

  private applyBufferTarget(peer: Remote, targetMs: number) {
    const rx = peer.receiver as unknown as Record<string, unknown> | undefined;
    if (!rx) {
      peer.bufferSupported = false;
      peer.bufferTargetMs = 0;
      return;
    }
    try {
      if ("jitterBufferTarget" in rx) {
        rx.jitterBufferTarget = targetMs || null;
        peer.bufferSupported = true;
        peer.bufferTargetMs = targetMs;
      } else if ("playoutDelayHint" in rx) {
        rx.playoutDelayHint = targetMs ? targetMs / 1000 : undefined;
        peer.bufferSupported = true;
        peer.bufferTargetMs = targetMs;
      } else {
        peer.bufferSupported = false;
        peer.bufferTargetMs = 0;
      }
    } catch {
      // Unsupported browser hints must never disrupt active playback.
      peer.bufferSupported = false;
      peer.bufferTargetMs = 0;
    }
  }

  private receive(id: string, track: MediaStreamTrack, receiver?: RTCRtpReceiver) {
    this.remove(id);
    const ctx = this.ctx!,
      stream = new MediaStream([track]);
    const source = ctx.createMediaStreamSource(stream);
    const playback = new Playback(
      source,
      id,
      () => this.playback(true),
      () => this.warn("自动音量平衡暂不可用，已恢复手动音量"),
    );
    const far = ctx.createGain();
    source.connect(far).connect((this.far ??= ctx.createGain()));
    this.remotes.set(id, {
      source,
      playback,
      far,
      meter: new Meter(source),
      track,
      receiver,
      bufferSupported: this.supportsBufferTarget(receiver),
    });
    const sink = this.output;
    if (sink)
      void playback.setOutput(sink).catch((error) => {
        if (this.output !== sink || this.remotes.get(id)?.track !== track) return;
        void this.routeOutput("").catch(() => this.playback(true));
        if (error?.name !== "NotSupportedError") this.warn("扬声器不可用");
      });
    this.apply(id);
  }

  private apply(id: string) {
    const peer = this.remotes.get(id);
    if (!peer) return;
    // The sound switched off is off at once; any other change is a short slope.
    if (!this.snd) peer.heard = 0;
    else peer.heard ??= this.loud(id);
    this.play(peer);
    if (this.snd && peer.heard !== this.loud(id) && !this.glider) {
      this.glided = performance.now();
      this.glider = window.setInterval(() => this.glide(), 10);
    }
  }

  private glide() {
    const now = performance.now(),
      part = 1 - Math.exp(-(now - this.glided) / 35);
    this.glided = now;
    let moving = false;
    for (const [id, peer] of this.remotes) {
      const goal = this.snd ? this.loud(id) : 0,
        from = peer.heard ?? goal;
      if (from === goal) continue;
      peer.heard = Math.abs(goal - from) < 0.6 ? goal : from + (goal - from) * part;
      moving ||= peer.heard !== goal;
      this.play(peer);
    }
    if (moving) return;
    clearInterval(this.glider);
    this.glider = 0;
  }

  private play({ playback, far, heard = 0 }: Remote) {
    const running = this.ctx?.state === "running";
    far.gain.value = this.snd ? heard / 100 : 0;
    playback.mix(
      running ? heard : Math.min(heard, 100),
      !this.snd || !heard,
      false,
      running && this.balance && !!this.ctx?.audioWorklet,
    );
  }

  get(id: string) {
    return this.mix.get(id);
  }
  set(id: string, change: { volume?: number; hush?: boolean }) {
    this.mix.set(id, change);
    this.apply(id);
  }

  /** How loud one is meant to be heard, 0–200: fixed volume attenuated by temporary in-call ducking. */
  loud(id: string) {
    const { volume, hush } = this.get(id);
    return hush ? 0 : Math.min(200, this.stands.over(id, volume));
  }
  factor(id: string) {
    return this.stands.factor(id);
  }
  get uneven() {
    return this.stands.any;
  }
  /** Held down for the moment, by direct ducking or by focusing another teammate. */
  lowered(id: string) {
    return this.stands.factor(id) < 1;
  }
  duckOne(id: string) {
    if (this.get(id).hush) this.mix.set(id, { hush: false });
    this.stands.toggleOne(id);
    this.all();
  }
  focusOne(id: string) {
    if (this.get(id).hush) this.mix.set(id, { hush: false });
    this.stands.toggleFocus(id);
    this.all();
  }
  setFactor(id: string, value: number) {
    if (value > 0 && this.get(id).hush) this.mix.set(id, { hush: false });
    this.stands.setOne(id, value);
    this.all();
  }
  beginScrub(ids: string[]) {
    return this.stands.snapshot(ids);
  }
  scrub(snap: ScrubSnapshot, id: string, delta: number) {
    if (delta > 0 && this.get(id).hush) this.mix.set(id, { hush: false });
    this.stands.scrub(snap, id, delta);
    this.all();
  }
  even() {
    this.stands.clear();
    this.all();
  }
  meet(ids: string[]) {
    if (this.stands.meet(ids.filter((id) => id !== this.id))) this.all();
  }
  private all() {
    for (const id of this.remotes.keys()) this.apply(id);
  }

  controls({ mic, snd, temp }: Controls, gesture = false) {
    const wasTemp = this.temp;
    this.snd = snd;
    const nextMic = mic && snd && !this.testing;
    this.temp = Boolean(temp && nextMic);
    if (this.temp) this.holdWarm = true;
    else if (nextMic || !wasTemp) this.holdWarm = false;
    this.mic = nextMic;
    if (!this.mic) this.cancelMic();
    else if (gesture && !this.input && !this.prepared && !this.acquiring) {
      this.unlock();
      this.prepared = this.requestMic();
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
        if (this.input?.sender === sender) this.warn("码率更新失败");
      });
  }

  private async devicesChanged() {
    const revision = ++this.devicesRevision;
    const list = await navigator.mediaDevices.enumerateDevices().catch(() => undefined);
    if (!list || revision !== this.devicesRevision) return;
    const has = (kind: MediaDeviceKind, id: string) => list.some((d) => d.kind === kind && d.deviceId === id);
    // Device IDs can be redacted before the first permission grant.
    const visible = list.some((d) => d.deviceId);
    const knownInputs = new Set(list.filter((d) => d.kind === "audioinput").map((d) => d.deviceId));
    for (const key of this.non48kDevices) {
      const id = key.split("\0")[0];
      if (id && !knownInputs.has(id)) this.non48kDevices.delete(key);
    }
    const input = has("audioinput", this.preferredDevice) ? this.preferredDevice : "";
    const output = has("audiooutput", this.preferredOutput) ? this.preferredOutput : "";
    if (visible || !list.length) {
      if (this.device !== input) {
        this.activeDevice = input;
        if (this.test) this.stopTest();
        if (this.input || this.loading) void this.replaceMic();
      }
      if (this.output !== output && typeof HTMLMediaElement.prototype.setSinkId === "function") {
        try {
          await this.routeOutput(output);
        } catch {
          if (!output) this.playback(true);
        }
      }
    }
    if (revision !== this.devicesRevision) return;
    if (this.ready && this.ctx?.state !== "running") this.unlock();
    this.events.devices(list);
  }

  get hasLiveMic() {
    return !!this.input?.local && this.input.raw.readyState === "live" && !this.deferredMic && !this.loading;
  }

  private emitMicState() {
    const starting = this.mic && !this.testing && !this.hasLiveMic;
    if (starting === this.lastMicStarting) return;
    this.lastMicStarting = starting;
    this.events.micState(starting);
  }

  private syncMic() {
    this.emitMicState();
    if (!this.ready) return;
    const allowed = this.room?.localParticipant.permissions?.canPublish !== false;
    if (this.input) {
      const changed = this.deferredMic || this.input.device !== this.device || this.input.raw.readyState === "ended";
      if (this.mic && allowed && !this.loading && changed) {
        this.deferredMic = false;
        void this.replaceMic();
        return;
      }
      const input = this.input,
        effect = input.effects;
      const active = this.mic && allowed && !this.testing;
      const stopRawIfMobileMedia = () => {
        if (!this.mic && !this.holdWarm && this.mobileMediaSpeaker && this.input === input && input.raw.readyState === "live") {
          this.mutedRelease = true;
          input.raw.onended = null;
          input.raw.stop();
          androidBridge()?.setAudioRoute?.("media");
          this.emitMicState();
        }
      };
      if (!effect) {
        input.raw.enabled = active;
        if (!active) stopRawIfMobileMedia();
      } else if (active) {
        input.raw.enabled = input.track.enabled = true;
        void effect.tx.setMuted(false);
      } else {
        // Keep capture running for the short fade. A new unmute cancels this acknowledgement.
        void effect.tx.setMuted(true).then((done) => {
          if (done && this.input === input && input.effects === effect) {
            input.raw.enabled = input.track.enabled = false;
            stopRawIfMobileMedia();
          }
        });
      }
    } else if (allowed && this.mic && !this.loading) void this.openMic();
  }

  // Keep the latest settings during capture or a processing change.
  // Never unpublish the working microphone to edit it.
  async replaceMic() {
    this.guardEcho();
    if (!this.ns || this.input?.device !== this.device) this.modelFailed = false;
    if (!this.room || !this.ready) return;
    if (this.loading) {
      this.restartMic = true;
      return;
    }
    const input = this.input;
    if (!input?.local) return this.syncMic();
    // Never request or enable another capture as a side effect of plugging
    // a headset into a muted call. Apply it on the next explicit unmute.
    if (!this.mic || this.testing) {
      this.deferredMic = true;
      return;
    }
    const capture = this.capture;
    this.loading = true;
    const device = this.device;
    const reopenedFromEnded = input.raw.readyState === "ended";
    const chimeOnOpen = reopenedFromEnded && this.mutedRelease;
    this.mutedRelease = false;
    let next: Input | undefined;
    let raw: MediaStreamTrack | undefined;
    try {
      // Android picks call or media mode when the first capture opens and keeps it until the last
      // one closes, so the old one has to go before the new one comes.
      const echo = input.raw.getSettings().echoCancellation;
      const reroute = isAndroid() && !reopenedFromEnded && echo !== undefined && echo !== this.systemEcho;
      if (reroute) {
        input.raw.onended = null;
        input.raw.stop();
      }
      const processingOnly = input.device === device && !reopenedFromEnded && !reroute;
      if (processingOnly) {
        if (await this.configure(input.raw)) return this.syncMic();
        if (this.input !== input || this.restartMic) return;
      }
      let stream = await this.captureStream(processingOnly);
      raw = stream.getAudioTracks()[0];
      raw.enabled = false;
      if (this.input !== input || this.restartMic) return;
      // With all processing turned off, Chromium may still share the old
      // processed source even for exact constraints. Free only that capture
      // and leave the publication and sender intact while reopening it.
      if (processingOnly && !this.matches(raw)) {
        raw.stop();
        input.raw.stop();
        stream = await this.captureStream(true);
        raw = stream.getAudioTracks()[0];
        raw.enabled = false;
        if (this.input !== input || this.restartMic) return;
      }
      next = this.makeInput(stream, device);
      await this.attach(next);
      if (this.input !== input || this.restartMic) return;
      next.raw.enabled = next.track.enabled = false;
      await input.local.replaceTrack(next.track, { userProvidedTrack: true });
      if (this.input !== input) return;
      next.local = input.local;
      next.sender = input.sender;
      this.adopt(next);
      this.dispose(input);
      this.syncMic();
      if (chimeOnOpen && this.mic && next.local) {
        const opened = next;
        window.setTimeout(() => {
          if (this.mic && this.input === opened && opened.local) this.cue("mic_on");
        }, 120);
      }
    } catch (err) {
      if (this.input !== input) return;
      if (this.device === device) {
        this.preferredDevice = this.activeDevice = input.device;
        void this.devicesChanged();
      }
      if (input.raw.readyState === "ended") this.failed();
      this.warn(micError(err));
    } finally {
      if (next && this.input !== next) this.dispose(next);
      else if (!next) raw?.stop();
      this.finishMic(capture);
    }
  }

  private matches(raw: MediaStreamTrack) {
    const settings = raw.getSettings();
    const requested = this.constraints();
    return (["echoCancellation", "noiseSuppression", "autoGainControl"] as const).every(
      (key) => typeof settings[key] !== "boolean" || settings[key] === requested[key],
    );
  }

  private async configure(raw: MediaStreamTrack) {
    try {
      await raw.applyConstraints(this.constraints());
      // Chromium can resolve a best-effort request without changing the source.
      return this.matches(raw);
    } catch {
      return false;
    }
  }

  private makeInput(stream: MediaStream, device: string): Input {
    const raw = stream.getAudioTracks()[0],
      source = this.ctx!.createMediaStreamSource(stream);
    const input: Input = { raw, device, track: raw, source, level: new Meter(source) };
    raw.onended = () => {
      if (this.input !== input) return;
      this.activeDevice = "";
      void this.replaceMic();
      void this.devicesChanged();
      this.warn("麦克风已断开，改用系统默认");
    };
    return input;
  }

  private rawRateKey(device = this.device) {
    return `${device}\0${this.systemEcho}`;
  }

  private adopt(input: Input) {
    // A device may ignore the requested capture rate even with a 48 kHz graph.
    // Remember per-(device, echo) when an unprocessed track reports non-48 kHz so stopping
    // input.raw or enabling browser noiseSuppression never oscillates, while turning echo back
    // on immediately re-probes 48 kHz RNNoise without needing a page reload.
    const expected = this.useModel;
    const first = !this.input;
    const settings = input.raw.getSettings();
    if (settings.noiseSuppression !== true && settings.sampleRate) {
      const key = this.rawRateKey(input.device);
      if (settings.sampleRate === 48000) this.non48kDevices.delete(key);
      else this.non48kDevices.add(key);
    }
    this.input = input;
    if (first) void this.devicesChanged();
    if (expected !== this.useModel) this.restartMic = true;
  }

  private finishMic(capture: number, updateEffects = true) {
    if (capture !== this.capture) return;
    this.loading = false;
    this.applyRate();
    if (this.restartMic) {
      this.restartMic = false;
      void this.replaceMic();
    } else if (!this.input && this.mic) this.syncMic();
    else if (updateEffects) void this.switchProcessing();
    this.emitMicState();
  }

  /** early: before the room connects. Resolves once the track is handed over, not when it is published. */
  private async openMic(early = false) {
    const capture = ++this.capture,
      room = this.room!,
      device = this.prepared?.device ?? this.device;
    this.loading = true;
    this.emitMicState();
    let raw: MediaStreamTrack | undefined;
    const automatic = !this.prepared;
    const fail = (err: unknown, phase: "capture" | "publish" = "capture") => {
      raw?.stop();
      if (capture !== this.capture || this.room !== room) return;
      this.release();
      if (
        phase === "capture" &&
        this.device &&
        err instanceof DOMException &&
        ["OverconstrainedError", "NotFoundError"].includes(err.name)
      ) {
        this.activeDevice = "";
        return void this.replaceMic();
      }
      // Early pre-connect publish failures recover automatically once room.connect() finishes and runs syncMic().
      if (phase === "publish" && (early || !this.ready)) return;
      this.failed();
      // Automatic restore can time out waiting for a gesture. The mic key already offers to retry.
      if (automatic && err instanceof DOMException && err.name === "TimeoutError") return;
      this.warn(phase === "publish" ? "麦克风连接失败，请重试" : micError(err));
    };
    try {
      // Fetch processing and LiveKit Track helpers in parallel with microphone permission/capture.
      const corePromise = loadLiveKit();
      if (this.processing) void import("./tx-audio").catch(() => {});
      const prepared = this.prepared;
      this.prepared = undefined;
      const request = (this.acquiring = prepared ?? this.requestMic(true));
      const result = await request.result;
      if (this.acquiring !== request || !result) return;
      this.acquiring = undefined;
      if ("error" in result) throw result.error;
      const stream = result.stream;
      raw = stream.getAudioTracks()[0];
      if (capture !== this.capture || !this.mic) return raw.stop();
      raw.enabled = true;
      const input = this.makeInput(stream, device);
      this.adopt(input);
      const [, { Track }] = await Promise.all([this.attach(input), corePromise]);
      if (input !== this.input) return;
      this.syncMic();
      if (capture !== this.capture) return;
      const publishing = room.localParticipant
        .publishTrack(input.track, {
          source: Track.Source.Microphone,
          ...opus,
          audioPreset: { maxBitrate: this.kbps * 1000 },
        })
        .then((pub) => {
          if (capture !== this.capture) return;
          input.local = pub.audioTrack;
          this.syncMic();
          if (this.mic && this.input === input && input.local) {
            this.emitMicState();
            // Let CoreAudio / WebRTC sender settle past the initial publish frame so the ready chime never clicks.
            window.setTimeout(() => {
              if (this.mic && this.input === input && input.local) this.cue("mic_on");
            }, 120);
          }
        });
      if (early) return void publishing.catch((err) => fail(err, "publish")).finally(() => this.finishMic(capture));
      try {
        await publishing;
      } catch (err) {
        fail(err, "publish");
      }
    } catch (err) {
      fail(err, "capture");
    } finally {
      if (!early || !this.input) this.finishMic(capture);
    }
  }

  setExpander(patch: Partial<Expander>) {
    const value = this.expander,
      threshold = patch.thresholdDb ?? value.thresholdDb;
    this.expander = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : value.enabled,
      auto: typeof patch.auto === "boolean" ? patch.auto : value.auto,
      thresholdDb: Number.isFinite(threshold) ? Math.min(-12, Math.max(-60, threshold)) : value.thresholdDb,
    };
    this.input?.effects?.tx.setExpander(this.expander);
  }

  setMicGain(patch: Partial<MicGain>) {
    const prev = this.micGain,
      manual = patch.manualDb ?? prev.manualDb;
    this.micGain = {
      auto: typeof patch.auto === "boolean" ? patch.auto : prev.auto,
      manualDb: Number.isFinite(manual) ? Math.min(18, Math.max(-12, Math.round(manual))) : prev.manualDb,
    };
    this.input?.effects?.tx.setGain(this.micGain);
    this.test?.setGain(this.micGain);
  }

  txMeter(): TxMeter {
    if (this.test?.meter) return this.test.meter;
    const input = this.input;
    const active = this.mic && input?.raw.enabled && input.track.enabled;
    const meter = active && input.effects?.tx.meter;
    if (meter) return meter;
    const level = active && !input.effects ? Math.min(0, 20 * Math.log10(Math.max(0.001, input.level.rms()))) : -60;
    return {
      rawDb: level,
      outDb: level,
      peakDb: level,
      floorDb: -60,
      thresholdDb: this.expander.auto ? -42 : this.expander.thresholdDb,
      open: level > -60,
      autoGainDb: this.micGain.auto ? (readAutoGain(this.device) ?? 0) : 0,
      manualGainDb: this.micGain.manualDb,
    };
  }

  private get processing() {
    return this.txProtect && this.ctx?.state === "running" && !this.workletFailed;
  }

  private get useModel() {
    if (
      !this.ns ||
      this.modelFailed ||
      this.workletFailed ||
      !this.ctx?.audioWorklet ||
      this.ctx.sampleRate !== 48000 ||
      (browserNoise() && this.non48kDevices.has(this.rawRateKey()))
    )
      return false;
    const settings = this.input?.device === this.device ? this.input.raw.getSettings() : undefined;
    if (settings?.noiseSuppression === true && settings.echoCancellation === this.systemEcho) return false;
    const rate = settings?.sampleRate;
    // The graph resamples any other rate. That beats sending the noise untouched.
    return !rate || rate === 48000 || !browserNoise();
  }

  private unavailable() {
    this.workletFailed = true;
    this.warn("麦克风处理暂不可用");
    if (this.ns && this.input?.raw.getSettings().noiseSuppression !== true) void this.replaceMic();
  }

  private detach(input: Input, effect?: SendEffects) {
    if (!effect) return;
    input.source.disconnect(effect.tx.node);
    this.far?.disconnect(effect.tx.node);
    effect.tx.close();
    effect.track.stop();
  }

  private async prepare(input: Input): Promise<SendEffects | undefined> {
    if (!this.processing) return;
    const ctx = this.ctx!;
    let tx: TxAudio | undefined;
    try {
      if (!ctx.audioWorklet) throw new Error("AudioWorklet unavailable");
      const { createTxAudio } = await import("./tx-audio");
      if (input.raw.readyState !== "live" || !this.processing) return;
      tx = await createTxAudio(ctx, {
        expander: this.expander,
        micGain: this.micGain,
        initialAutoGainDb: readAutoGain(input.device),
        muted: !this.mic,
        echoGuard: this.echo && this.ownEcho,
        onAutoGain: (db) => saveAutoGain(input.device, db),
        onOverload: () => {
          if (
            this.input !== input ||
            input.effects?.tx !== tx ||
            !this.mic ||
            performance.now() - this.lastOverload < 5000
          )
            return;
          this.lastOverload = performance.now();
          this.warn("麦克风输入过载，建议调低系统音量");
        },
        onFallback: () => {
          if (this.input !== input || !input.effects || input.effects.tx !== tx || !this.useModel) return;
          input.effects.loaded = false;
          this.modelFailed = true;
          this.warn(browserNoise() ? "已改用浏览器降噪" : "降噪加载失败，请关闭降噪再打开重试");
          void this.replaceMic();
        },
      });
      if (!this.processing || input.raw.readyState !== "live") {
        tx.close();
        return;
      }
      tx.node.onprocessorerror = () => {
        if (this.input !== input || input.effects?.tx !== tx) return;
        this.unavailable();
        void this.switchProcessing();
      };
      const output = ctx.createMediaStreamDestination();
      output.channelCount = 1;
      input.source.connect(tx.node).connect(output);
      (this.far ??= ctx.createGain()).connect(tx.node, 0, 1);
      // Sample post-RNNoise/post-SendGain output so own waveform bar and
      // uploaded history replay match the level heard by remote members.
      return { tx, track: output.stream.getAudioTracks()[0], level: new Meter(tx.node), noise: false, loaded: false };
    } catch {
      tx?.close();
      if (input.raw.readyState === "live") this.unavailable();
    }
  }

  private async attach(input: Input) {
    const next = await this.prepare(input);
    if (!next) return;
    if (input.raw.readyState !== "live") return this.detach(input, next);
    input.effects = next;
    input.track = next.track;
  }

  private configureProcessing(input: Input) {
    const effect = input.effects!;
    effect.tx.setExpander(this.expander);
    effect.tx.setGain(this.micGain);
    const settings = input.raw.getSettings();
    const noise = this.useModel && settings.noiseSuppression !== true;
    if (effect.noise === noise) return;
    // Never wait for the model download while holding the microphone lock.
    effect.noise = noise;
    effect.loaded = false;
    void effect.tx.setRNNoise(noise).then(() => {
      if (effect.noise && noise && this.useModel) effect.loaded = true;
    });
  }

  private async switchProcessing() {
    const input = this.input;
    if (!input?.local || this.loading || input.raw.readyState === "ended") return;
    if (input.effects && this.processing) return this.configureProcessing(input);
    if (!input.effects && !this.processing) return;
    const capture = this.capture;
    this.loading = true;
    let next: SendEffects | undefined;
    let switched = true;
    try {
      next = await this.prepare(input);
      if (input !== this.input || !!next !== this.processing) return;
      const track = next?.track ?? input.raw;
      if (track === input.track) return;
      track.enabled = false;
      await input.local.replaceTrack(track, { userProvidedTrack: true });
      if (input !== this.input) return;
      this.detach(input, input.effects);
      input.effects = next;
      input.track = track;
      this.syncMic();
    } catch {
      if (input !== this.input) return;
      switched = false;
      this.warn("切换麦克风处理失败，已保留原音轨");
    } finally {
      if (next && input.effects !== next) this.detach(input, next);
      this.finishMic(capture, switched);
    }
  }

  level(id: string) {
    if (id === this.id) return this.mic ? ((this.input?.effects?.level ?? this.input?.level)?.level() ?? 0) : 0;
    return this.remotes.get(id)?.meter.level() ?? 0;
  }

  private routeOutput(id: string) {
    const change = this.sinkQueue.then(async () => {
      const players = [...this.remotes.values()].map((peer) => peer.playback);
      try {
        await Promise.all(players.map((p) => p.setOutput(id)));
        this.sink = id;
        if (this.ready && this.ctx) this.player.open(this.ctx, id);
      } catch (error) {
        await Promise.allSettled(players.map((p) => p.setOutput(this.sink)));
        throw error;
      }
    });
    this.sinkQueue = change.catch(() => {});
    return change;
  }

  async setOutput(id: string) {
    if (typeof HTMLMediaElement.prototype.setSinkId !== "function") return;
    this.devicesRevision++;
    await this.routeOutput(id);
    this.preferredOutput = id;
  }
}
