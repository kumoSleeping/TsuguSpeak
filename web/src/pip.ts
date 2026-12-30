import type { Channel, Member } from "./api";
import type { AudioEngine } from "./audio";
import type { Model } from "./model";
import { hueOf, identicon, notice, pref } from "./ui";

type WebKitVideo = HTMLVideoElement & {
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: "inline" | "picture-in-picture" | "fullscreen") => void;
  webkitPresentationMode?: string;
};

type Actions = {
  toggleMic: () => void;
  leave: () => void;
  onChange: () => void;
};

type Palette = {
  paper: string;
  surface: string;
  ink: string;
  ink2: string;
  ink3: string;
  dot: string;
  edge: string;
  run: string;
  runSoft: string;
  need: string;
  err: string;
};

const LIGHT: Palette = {
  paper: "#fdfdfd",
  surface: "#f3f4f6",
  ink: "#222326",
  ink2: "#5f6368",
  ink3: "#8a8f98",
  dot: "#d2d5da",
  edge: "rgba(0,0,0,0.08)",
  run: "#16a34a",
  runSoft: "rgba(22,163,74,0.08)",
  need: "#d97706",
  err: "#dc2626",
};

const DARK: Palette = {
  paper: "#1b1c1f",
  surface: "#26282c",
  ink: "#f2f3f5",
  ink2: "#bdbec4",
  ink3: "#8d9098",
  dot: "#4d5058",
  edge: "rgba(255,255,255,0.10)",
  run: "#22c55e",
  runSoft: "rgba(34,197,94,0.13)",
  need: "#eab308",
  err: "#ef4444",
};

export const pipModes = ["row", "col", "full"] as const;
export type PipMode = (typeof pipModes)[number];
export const pipModeNames = ["横排", "竖排", "完整"] as const;

const MODE_SIZE: Record<PipMode, { w: number; h: number }> = {
  row: { w: 640, h: 180 },
  col: { w: 180, h: 540 },
  full: { w: 800, h: 450 },
};

export function pipMode(): PipMode {
  const kept = pref("pip");
  return kept === "col" || kept === "full" ? kept : "row";
}

export function setPipMode(mode: PipMode) {
  pref("pip", mode === "row" ? null : mode);
}

const FPS = 15;
const SAMPLES = 56;
const MAX_VISIBLE = 6;
const FONT = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

const isDesktopShell = () => (window as Window & { _wails?: { desktop?: boolean } })._wails?.desktop === true;

export function pipSupported() {
  if (isDesktopShell()) return false;
  if (typeof HTMLCanvasElement.prototype.captureStream !== "function") return false;
  if (document.pictureInPictureEnabled && typeof HTMLVideoElement.prototype.requestPictureInPicture === "function")
    return true;
  const probe = document.createElement("video") as WebKitVideo;
  return Boolean(
    typeof probe.webkitSetPresentationMode === "function" &&
      probe.webkitSupportsPresentationMode?.("picture-in-picture"),
  );
}

type AvatarEntry = { img: HTMLImageElement; ok: boolean; failed: boolean };

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number) {
  if (maxW <= 0) return "";
  if (ctx.measureText(text).width <= maxW) return text;
  const chars = [...text];
  while (chars.length > 0 && ctx.measureText(chars.join("")).width > maxW) chars.pop();
  return chars.join("");
}

const MIC_OFF_PATHS = [
  "M12 19v3",
  "M15 9.34V5a3 3 0 0 0-5.68-1.33",
  "M16.95 16.95A7 7 0 0 1 5 12v-2",
  "M18.89 13.23A7 7 0 0 0 19 12v-2",
  "m2 2 20 20",
  "M9 9v3a3 3 0 0 0 5.12 2.12",
].map((d) => new Path2D(d));

const HEADPHONE_OFF_PATHS = [
  "M21 14h-1.343",
  "M9.128 3.47A9 9 0 0 1 21 12v3.343",
  "m2 2 20 20",
  "M20.414 20.414A2 2 0 0 1 19 21h-1a2 2 0 0 1-2-2v-3",
  "M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 2.636-6.364",
].map((d) => new Path2D(d));

const VOLUME_OFF_PATHS = [
  "M11 4.702a.7.7 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.7.7 0 0 0 11 19.298z",
  "m16.5 14.5 5-5",
  "m16.5 9.5 5 5",
].map((d) => new Path2D(d));

function strokePaths(ctx: CanvasRenderingContext2D, paths: Path2D[], x: number, y: number, size: number, color: string) {
  const s = size / 24;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.2;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const p of paths) ctx.stroke(p);
  ctx.restore();
}

/**
 * Single cross-browser monitor window using Canvas -> captureStream() -> Video Picture-in-Picture.
 * Runs a background-safe redraw timer only while open; zero CPU overhead when closed.
 */
export class CallPip {
  private canvas?: HTMLCanvasElement;
  private ctx?: CanvasRenderingContext2D;
  private video?: WebKitVideo;
  private stream?: MediaStream;
  private worker?: Worker;
  private timer = 0;
  private gen = 0;
  private open = false;
  private opening = false;
  private roomId = "";
  private roomTitle = "";
  private lastMicActive?: boolean;
  private mode: PipMode = pipMode();
  private bars = new Map<string, Float32Array>();
  private levels = new Map<string, number>();
  private activeAt = new Map<string, number>();
  private avatars = new Map<string, AvatarEntry>();
  private boundLeave = () => this.close();
  private boundWebKit = () => {
    if (this.video && this.video.webkitPresentationMode !== "picture-in-picture" && !this.opening) this.close();
  };

  constructor(
    private m: Model,
    private audio: AudioEngine,
    private actions: Actions,
  ) {}

  get active() {
    return this.open;
  }

  applyMode(mode: PipMode) {
    setPipMode(mode);
    this.mode = mode;
    if (!this.canvas) return;
    const { w, h } = MODE_SIZE[mode];
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    if (this.open || this.opening) this.render();
  }

  toggle() {
    if (this.open || this.opening) this.close();
    else void this.start();
  }

  sync() {
    if (!this.open && !this.opening) return;
    const room = this.m.room;
    if (!room) {
      this.close();
      return;
    }
    if (room.id !== this.roomId) {
      this.roomId = room.id;
      this.bars.clear();
      this.levels.clear();
      this.activeAt.clear();
    }
    if (room.name !== this.roomTitle) {
      this.roomTitle = room.name;
      this.updateMetadata(room);
    }
    this.syncMediaMic();
  }

  private ensureElements() {
    const { w, h } = MODE_SIZE[this.mode];
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.ctx = this.canvas.getContext("2d")!;
    }
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    if (!this.video) {
      const video = document.createElement("video") as WebKitVideo;
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.setAttribute("playsinline", "");
      video.setAttribute("webkit-playsinline", "");
      Object.assign(video.style, {
        position: "fixed",
        left: "-10px",
        top: "-10px",
        width: "1px",
        height: "1px",
        opacity: "0",
        pointerEvents: "none",
      });
      video.addEventListener("leavepictureinpicture", this.boundLeave);
      video.addEventListener("webkitpresentationmodechanged", this.boundWebKit);
      document.body.append(video);
      this.video = video;
    }
  }

  private startLoop() {
    this.stopLoop();
    const tick = () => {
      if (!this.open && !this.opening) return;
      if (!this.m.room) {
        this.close();
        return;
      }
      this.sync();
      this.render();
    };
    try {
      const url = URL.createObjectURL(new Blob([`setInterval(()=>postMessage(0),${Math.round(1000 / FPS)})`]));
      this.worker = new Worker(url);
      URL.revokeObjectURL(url);
      this.worker.onmessage = tick;
    } catch {
      this.timer = window.setInterval(tick, Math.round(1000 / FPS));
    }
  }

  private stopLoop() {
    this.worker?.terminate();
    this.worker = undefined;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = 0;
    }
  }

  private bindMediaSession(room: Channel) {
    const ms = navigator.mediaSession;
    if (!ms) return;
    this.roomTitle = room.name;
    this.updateMetadata(room);
    this.syncMediaMic();
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ["togglemicrophone" as MediaSessionAction, () => this.actions.toggleMic()],
      [
        "hangup" as MediaSessionAction,
        () => {
          this.actions.leave();
          this.close();
        },
      ],
    ];
    for (const [action, fn] of handlers) {
      try {
        ms.setActionHandler(action, fn);
      } catch {}
    }
  }

  private clearMediaSession() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    this.lastMicActive = undefined;
    const actions = ["togglemicrophone", "hangup"] as unknown as MediaSessionAction[];
    for (const action of actions) {
      try {
        ms.setActionHandler(action, null);
      } catch {}
    }
    try {
      ms.metadata = null;
    } catch {}
  }

  private updateMetadata(room: Channel) {
    try {
      if (navigator.mediaSession) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: room.name,
          artist: "TsuguSpeak",
        });
      }
    } catch {}
  }

  private syncMediaMic() {
    const ms = navigator.mediaSession as (MediaSession & { setMicrophoneActive?: (on: boolean) => void }) | undefined;
    if (!ms?.setMicrophoneActive) return;
    const me = this.m.me;
    const active = Boolean(this.m.room && this.m.media !== "other" && me.mic && me.snd && !me.gagged);
    if (this.lastMicActive === active) return;
    this.lastMicActive = active;
    try {
      ms.setMicrophoneActive(active);
    } catch {}
  }

  private async start() {
    const room = this.m.room;
    if (!room || !pipSupported()) {
      notice("当前浏览器不支持画中画");
      return;
    }
    const gen = ++this.gen;
    this.opening = true;
    this.mode = pipMode();
    this.roomId = room.id;
    this.bars.clear();
    this.levels.clear();
    this.activeAt.clear();
    this.ensureElements();
    const video = this.video!;
    const canvas = this.canvas!;
    this.render();
    try {
      const stream = canvas.captureStream(FPS);
      this.stream = stream;
      video.srcObject = stream;
      const useWebKit =
        !(document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") &&
        typeof video.webkitSetPresentationMode === "function";
      this.startLoop();
      const playPromise = video.play();
      if (useWebKit) {
        if (video.readyState < 1) {
          await new Promise<void>((resolve) => {
            const done = () => {
              video.removeEventListener("loadedmetadata", done);
              resolve();
            };
            video.addEventListener("loadedmetadata", done, { once: true });
            window.setTimeout(done, 400);
          });
        } else {
          await playPromise.catch(() => {});
        }
        if (gen !== this.gen) return;
        video.webkitSetPresentationMode?.("picture-in-picture");
      } else {
        await playPromise;
        if (gen !== this.gen) return;
        await video.requestPictureInPicture();
      }
      if (gen !== this.gen) {
        if (document.pictureInPictureElement === video) void document.exitPictureInPicture().catch(() => {});
        return;
      }
      this.opening = false;
      this.open = true;
      this.bindMediaSession(room);
      this.actions.onChange();
    } catch {
      if (gen === this.gen) {
        this.close();
        notice("无法开启画中画");
      }
    }
  }

  close() {
    this.gen++;
    const wasActive = this.open || this.opening;
    this.open = false;
    this.opening = false;
    this.roomId = "";
    this.roomTitle = "";
    this.stopLoop();
    this.clearMediaSession();
    const video = this.video;
    if (video) {
      if (document.pictureInPictureElement === video) void document.exitPictureInPicture().catch(() => {});
      else if (video.webkitPresentationMode === "picture-in-picture") {
        try {
          video.webkitSetPresentationMode?.("inline");
        } catch {}
      }
      video.pause();
      video.srcObject = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = undefined;
    }
    this.bars.clear();
    this.levels.clear();
    this.activeAt.clear();
    if (wasActive) this.actions.onChange();
  }

  private avatar(url: string): AvatarEntry | undefined {
    if (!url) return undefined;
    let entry = this.avatars.get(url);
    if (entry) return entry;
    if (this.avatars.size >= 64) {
      const oldest = this.avatars.keys().next().value;
      if (oldest) this.avatars.delete(oldest);
    }
    const img = new Image();
    img.crossOrigin = "anonymous";
    entry = { img, ok: false, failed: false };
    img.onload = () => {
      entry!.ok = true;
    };
    img.onerror = () => {
      entry!.failed = true;
    };
    img.src = url;
    this.avatars.set(url, entry);
    return entry;
  }

  private drawAvatarCircle(ctx: CanvasRenderingContext2D, p: Member, cx: number, cy: number, r: number) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();
    const loaded = p.avatar ? this.avatar(p.avatar) : undefined;
    if (loaded?.ok && loaded.img.naturalWidth > 0) {
      const iw = loaded.img.naturalWidth;
      const ih = loaded.img.naturalHeight;
      const size = Math.min(iw, ih);
      const sx = (iw - size) / 2;
      const sy = (ih - size) / 2;
      ctx.drawImage(loaded.img, sx, sy, size, size, cx - r, cy - r, r * 2, r * 2);
    } else {
      const { fg, bg, cells } = identicon(p.id);
      ctx.fillStyle = bg;
      ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
      ctx.fillStyle = fg;
      const cell = (r * 2) / 5;
      for (const [gx, gy] of cells) {
        ctx.fillRect(cx - r + gx * cell, cy - r + gy * cell, cell + 0.5, cell + 0.5);
      }
    }
    ctx.restore();
  }

  private drawFace(ctx: CanvasRenderingContext2D, p: Member, cx: number, cy: number, r: number, level: number, palette: Palette, rowBg: string) {
    const speaking = level > 0.06;
    if (speaking) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r + 3.5, 0, Math.PI * 2);
      ctx.strokeStyle = palette.run;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.restore();
    }
    this.drawAvatarCircle(ctx, p, cx, cy, r);
    if (!p.snd || !p.mic || p.gagged) {
      const br = Math.max(9, r * 0.44);
      const bx = cx + r * 0.72;
      const by = cy + r * 0.72;
      ctx.save();
      ctx.beginPath();
      ctx.arc(bx, by, br + 1.5, 0, Math.PI * 2);
      ctx.fillStyle = rowBg;
      ctx.fill();
      ctx.restore();
      const s = br * 1.4;
      strokePaths(ctx, p.snd ? MIC_OFF_PATHS : HEADPHONE_OFF_PATHS, bx - s / 2, by - s / 2, s, palette.err);
    }
  }

  private drawTile(ctx: CanvasRenderingContext2D, room: Channel, x: number, y: number, size: number) {
    ctx.save();
    roundRect(ctx, x, y, size, size, 9);
    ctx.clip();
    const loaded = room.avatar ? this.avatar(room.avatar) : undefined;
    if (loaded?.ok && loaded.img.naturalWidth > 0) {
      const iw = loaded.img.naturalWidth;
      const ih = loaded.img.naturalHeight;
      const sq = Math.min(iw, ih);
      ctx.drawImage(loaded.img, (iw - sq) / 2, (ih - sq) / 2, sq, sq, x, y, size, size);
    } else {
      const dark = document.documentElement.dataset.theme === "dark";
      const hue = hueOf(room.id);
      ctx.fillStyle = dark ? `hsl(${hue} 42% 30%)` : `hsl(${hue} 70% 90%)`;
      ctx.fillRect(x, y, size, size);
      ctx.fillStyle = dark ? `hsl(${hue} 80% 82%)` : `hsl(${hue} 65% 32%)`;
      ctx.font = `600 ${Math.round(size * 0.54)}px ${FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const ch = [...room.name.trim()][0]?.toUpperCase() ?? "#";
      ctx.fillText(ch, x + size / 2, y + size / 2 + 1);
    }
    ctx.restore();
  }

  private renderCompact(
    ctx: CanvasRenderingContext2D,
    all: Member[],
    palette: Palette,
    mode: "row" | "col",
  ) {
    const { w, h } = MODE_SIZE[mode];
    const dark = document.documentElement.dataset.theme === "dark";
    ctx.fillStyle = palette.paper;
    ctx.fillRect(0, 0, w, h);

    // Sleek rounded container frame so avatars read as one cohesive widget on any backdrop.
    const frameInset = 8;
    const frameX = frameInset;
    const frameY = frameInset;
    const frameW = w - frameInset * 2;
    const frameH = h - frameInset * 2;
    roundRect(ctx, frameX, frameY, frameW, frameH, 28);
    ctx.fillStyle = palette.surface;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = dark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.14)";
    ctx.stroke();

    if (!all.length) return;

    const maxCount = mode === "row" ? 10 : 12;
    let shown = all;
    if (all.length > maxCount) {
      const me = this.m.user.id;
      shown = [...all]
        .sort((a, b) => {
          if (a.id === me) return -1;
          if (b.id === me) return 1;
          return (this.activeAt.get(b.id) ?? 0) - (this.activeAt.get(a.id) ?? 0);
        })
        .slice(0, maxCount);
    }

    const n = shown.length;
    const pad = frameInset + 14;
    const twoLanes = n > 6;
    const cols = mode === "row" ? (twoLanes ? Math.ceil(n / 2) : n) : twoLanes ? 2 : 1;
    const rows = mode === "row" ? (twoLanes ? 2 : 1) : twoLanes ? Math.ceil(n / 2) : n;
    const cellW = Math.min(132, (w - pad * 2) / cols);
    const cellH = Math.min(120, (h - pad * 2) / rows);
    const ringAllowance = twoLanes ? 13 : 15;
    const maxR = mode === "row" ? (twoLanes ? 22 : 48) : twoLanes ? 22 : 46;
    const r = Math.max(16, Math.min(maxR, Math.floor((Math.min(cellW, cellH) - ringAllowance * 2) / 2)));

    for (let i = 0; i < n; i++) {
      const p = shown[i];
      const col = mode === "row" ? i % cols : Math.floor(i / rows);
      const row = mode === "row" ? Math.floor(i / cols) : i % rows;
      const inThisRow = mode === "row" ? (row === rows - 1 ? n - row * cols : cols) : cols;
      const inThisCol = mode === "col" ? (col === cols - 1 ? n - col * rows : rows) : rows;
      const cx =
        mode === "row"
          ? w / 2 + (col - (inThisRow - 1) / 2) * cellW
          : w / 2 + (col - (cols - 1) / 2) * cellW;
      const cy =
        mode === "col"
          ? h / 2 + (row - (inThisCol - 1) / 2) * cellH
          : h / 2 + (row - (rows - 1) / 2) * cellH;
      const lv = Math.min(1, this.levels.get(p.id) ?? 0);

      if (lv > 0.04) {
        const power = Math.min(1, lv * 1.15);
        const coreW = 2.5 + power * 2.5;
        const haloW = (twoLanes ? 3 : 4) + power * (twoLanes ? 3 : 4.5);
        const haloR = r + coreW + power * (twoLanes ? 2.5 : 4) + haloW / 2 - 1;
        // Outer soft halo expanding with real-time voice level.
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
        ctx.strokeStyle = palette.run;
        ctx.globalAlpha = 0.24 + power * 0.26;
        ctx.lineWidth = haloW;
        ctx.stroke();
        // Crisp inner speaking ring flush against the avatar edge.
        ctx.beginPath();
        ctx.arc(cx, cy, r + coreW / 2, 0, Math.PI * 2);
        ctx.globalAlpha = 0.85 + power * 0.15;
        ctx.lineWidth = coreW;
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, r + 1, 0, Math.PI * 2);
        ctx.strokeStyle = palette.edge;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
      }

      this.drawAvatarCircle(ctx, p, cx, cy, r);
    }
  }

  private render() {
    const ctx = this.ctx;
    const room = this.m.room;
    if (!ctx || !room) return;
    const mode = this.mode;
    const { w: W, h: H } = MODE_SIZE[mode];
    if (this.canvas && (this.canvas.width !== W || this.canvas.height !== H)) {
      this.canvas.width = W;
      this.canvas.height = H;
    }
    const palette = document.documentElement.dataset.theme === "dark" ? DARK : LIGHT;
    const all = this.m.participants(room.id);
    const alive = new Set(all.map((p) => p.id));
    for (const id of this.bars.keys()) {
      if (!alive.has(id)) {
        this.bars.delete(id);
        this.levels.delete(id);
        this.activeAt.delete(id);
      }
    }
    const now = performance.now();
    for (const p of all) {
      const active = p.mic && p.snd && !p.gagged;
      const raw = active ? this.audio.level(p.id) : 0;
      const prev = this.levels.get(p.id) ?? 0;
      const smooth = active ? Math.max(raw, prev * 0.72) : 0;
      this.levels.set(p.id, smooth);
      if (raw > 0.05) this.activeAt.set(p.id, now);
      if (mode === "full") {
        let ring = this.bars.get(p.id);
        if (!ring) {
          ring = new Float32Array(SAMPLES);
          this.bars.set(p.id, ring);
        }
        ring.copyWithin(0, 1);
        ring[SAMPLES - 1] = raw;
      }
    }
    if (mode !== "full") {
      this.renderCompact(ctx, all, palette, mode);
      return;
    }

    ctx.fillStyle = palette.paper;
    ctx.fillRect(0, 0, W, H);

    // Header: room tile, name, count, and self latency pill.
    const padX = 24;
    const headerH = 60;
    this.drawTile(ctx, room, padX, 14, 32);

    const ms = this.m.ms;
    const msText = `${ms ?? "—"} ms`;
    ctx.font = `600 18px ${FONT}`;
    const msW = ctx.measureText(msText).width;
    const pillW = msW + 36;
    const pillX = W - padX - pillW;
    roundRect(ctx, pillX, 15, pillW, 30, 15);
    ctx.fillStyle = palette.surface;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(pillX + 15, 30, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = ms === null ? palette.err : ms < 500 ? palette.run : ms <= 2000 ? palette.need : palette.err;
    ctx.fill();
    ctx.fillStyle = palette.ink;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(msText, pillX + 26, 30.5);

    const countText = `${all.length} 人`;
    ctx.font = `500 16px ${FONT}`;
    const countW = ctx.measureText(countText).width;
    const titleX = padX + 44;
    const titleMaxW = pillX - titleX - countW - 26;
    ctx.font = `700 22px ${FONT}`;
    ctx.fillStyle = palette.ink;
    const title = fitText(ctx, room.name, titleMaxW);
    ctx.fillText(title, titleX, 30.5);
    const titleW = ctx.measureText(title).width;
    ctx.font = `500 16px ${FONT}`;
    ctx.fillStyle = palette.ink3;
    ctx.fillText(countText, titleX + titleW + 10, 31);

    ctx.fillStyle = palette.edge;
    ctx.fillRect(padX, headerH, W - padX * 2, 1);

    // Choose rows: preserve natural order up to MAX_VISIBLE; otherwise keep self + most recently active.
    let shown: Member[];
    let extra = 0;
    if (all.length <= MAX_VISIBLE) {
      shown = all;
    } else {
      const me = this.m.user.id;
      shown = [...all]
        .sort((a, b) => {
          if (a.id === me) return -1;
          if (b.id === me) return 1;
          return (this.activeAt.get(b.id) ?? 0) - (this.activeAt.get(a.id) ?? 0);
        })
        .slice(0, MAX_VISIBLE - 1);
      extra = all.length - shown.length;
    }

    const bodyTop = headerH + 14;
    const footH = extra > 0 ? 30 : 0;
    const availH = H - bodyTop - 16 - footH;
    const gap = 8;
    const rowH = Math.min(72, Math.floor((availH - gap * Math.max(0, shown.length - 1)) / Math.max(1, shown.length)));
    const avatarR = Math.min(21, Math.max(15, Math.floor(rowH * 0.34)));

    const waveX = 330;
    const waveW = W - padX - 14 - waveX;
    const pitch = waveW / SAMPLES;
    const barW = Math.max(2.5, pitch * 0.56);

    for (let i = 0; i < shown.length; i++) {
      const p = shown[i];
      const ry = bodyTop + i * (rowH + gap);
      const cy = ry + rowH / 2;
      const lv = this.levels.get(p.id) ?? 0;
      const speaking = lv > 0.06;

      const rowBg = speaking ? palette.runSoft : palette.surface;
      roundRect(ctx, padX, ry, W - padX * 2, rowH, 14);
      ctx.fillStyle = rowBg;
      ctx.fill();

      const ax = padX + 16 + avatarR;
      this.drawFace(ctx, p, ax, cy, avatarR, lv, palette, rowBg);

      const textX = ax + avatarR + 14;
      const textMaxW = waveX - textX - 16;
      const lineOffset = rowH >= 58 ? 10 : 8.5;
      ctx.font = `600 ${rowH >= 58 ? 19 : 17}px ${FONT}`;
      ctx.fillStyle = p.away ? palette.ink3 : palette.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(fitText(ctx, p.name, textMaxW), textX, cy - lineOffset);

      const statusY = cy + lineOffset + 1;
      ctx.font = `500 ${rowH >= 58 ? 15 : 14}px ${FONT}`;
      const muted = this.audio.get(p.id).hush;
      if (muted) {
        strokePaths(ctx, VOLUME_OFF_PATHS, textX, statusY - 7, 14, palette.ink3);
        ctx.fillStyle = palette.ink3;
        ctx.fillText("已屏蔽", textX + 19, statusY);
      } else if (p.gagged) {
        ctx.fillStyle = palette.err;
        ctx.fillText("已禁言", textX, statusY);
      } else if (!p.snd) {
        strokePaths(ctx, HEADPHONE_OFF_PATHS, textX, statusY - 7, 14, palette.err);
        ctx.fillStyle = palette.err;
        ctx.fillText("已关声音", textX + 19, statusY);
      } else if (!p.mic) {
        strokePaths(ctx, MIC_OFF_PATHS, textX, statusY - 7, 14, palette.err);
        ctx.fillStyle = palette.err;
        ctx.fillText("已静音", textX + 19, statusY);
      } else {
        const pm = p.id === this.m.user.id ? this.m.ms : p.ms;
        ctx.fillStyle = palette.ink2;
        ctx.fillText(`${pm ?? "—"} ms`, textX, statusY);
      }

      const ring = this.bars.get(p.id);
      const maxBarH = Math.max(18, rowH - 22);
      if (ring) {
        for (let j = 0; j < SAMPLES; j++) {
          const v = ring[j];
          const bx = waveX + j * pitch + (pitch - barW) / 2;
          if (v > 0.03) {
            const bh = Math.max(5, Math.min(maxBarH, v * maxBarH * 1.15));
            roundRect(ctx, bx, cy - bh / 2, barW, bh, barW / 2);
            ctx.fillStyle = palette.run;
            ctx.fill();
          } else {
            ctx.beginPath();
            ctx.arc(bx + barW / 2, cy, 1.5, 0, Math.PI * 2);
            ctx.fillStyle = palette.dot;
            ctx.fill();
          }
        }
      }
    }

    if (extra > 0) {
      ctx.font = `500 15px ${FONT}`;
      ctx.fillStyle = palette.ink3;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`还有 ${extra} 人在频道`, W / 2, H - 22);
    }
  }
}
