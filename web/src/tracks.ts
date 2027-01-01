import { records, type api as endpoints, type Member } from "./api";
import type { AudioEngine } from "./audio";
import type { ScrubSnapshot } from "./mix";
import type { Model } from "./model";
import { moment, point, quiet, Timeline } from "./timeline";
import { $, all, list, pref, reduced } from "./ui";

const second = 1000,
  minute = 60 * second,
  hour = 60 * minute,
  day = 24 * hour;
const spans: [number, string][] = [
  [15 * second, "15 秒"],
  [minute, "1 分钟"],
  [5 * minute, "5 分钟"],
  [30 * minute, "30 分钟"],
  [6 * hour, "6 小时"],
  [day, "24 小时"],
];
const shortest = 10 * second,
  longest = day;
const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map(
  (s) => s * second,
);
const zoomStops = [
  10 * second,
  15 * second,
  30 * second,
  minute,
  2 * minute,
  5 * minute,
  15 * minute,
  30 * minute,
  hour,
  3 * hour,
  6 * hour,
  12 * hour,
  day,
];
const two = (n: number) => String(n).padStart(2, "0");
const clip = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));

/** What stands over the tracks: a roomy rounded zoom capsule, the time axis, and the way back to now. */
export const ruler = (shown: boolean, uneven: boolean) =>
  `<div class="scale${shown ? "" : " bare"}"${shown || uneven ? "" : " hidden"}><div class="zoom-ctl" role="group" aria-label="缩放时间轴"><button class="zbtn" type="button" data-zoom="out" aria-label="拉远时间轴" title="拉远时间轴"><svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M2.5 6h7" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg></button><button class="choose zmid" type="button" data-pick="span" aria-label="时间范围" aria-haspopup="listbox" aria-expanded="false"><span>1 分钟</span><svg class="i" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button><button class="zbtn" type="button" data-zoom="in" aria-label="拉近时间轴" title="拉近时间轴"><svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M6 2.5v7M2.5 6h7" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg></button></div><div class="ruler wave" role="slider" tabindex="0" aria-label="时间轴" aria-valuemin="0" aria-valuemax="100"><canvas></canvas><span class="pills-left"><button class="pill even${uneven ? " on" : ""}" type="button" data-do="even"${uneven ? "" : " inert"}>恢复</button></span><span class="pills"><button class="pill now" type="button" inert><i></i>实时</button></span></div></div>`;
export const track = (id: string, recorded: boolean) =>
  `<div class="lane">${recorded ? `<canvas class="wave" data-cv="${id}"></canvas>` : '<span class="norec xs">未记录</span>'}</div>`;
/** Flat hairline horizontal volume bar under the teammate's name (Scheme A),
 *  with rightward rubber-band tension and a magnetic focus-snap detent. */
export const fader = (id: string, name: string, factor: number) => {
  const pct = Math.round(factor * 100),
    dim = factor < 0.995,
    text = pct ? pct + "%" : "静音";
  return `<button class="hfader${dim ? " on" : ""}${!pct ? " zero" : ""}" type="button" role="slider" draggable="false" data-duck="${id}" aria-label="${name}的音量" title="左右拖动或滚轮调节，拉过 100% 转满蓄力环后继续右拉压低其他成员，右键聚焦" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-valuetext="${text}" style="--v:${factor.toFixed(3)}"><span class="hf-track" aria-hidden="true"><i class="hf-fill"></i></span></button>`;
};

type ScrubState = {
  id: string;
  el: HTMLElement;
  pointer: number;
  startX: number;
  snap: ScrubSnapshot;
  moved: boolean;
  snapped: boolean;
};

type TrackCache = {
  canvas: HTMLCanvasElement;
  w: number;
  h: number;
  level: number;
  bar: number;
  end: number;
  span: number;
  lastBar: number;
  lastVal: number;
  lit: number;
  silent: boolean;
  mic: boolean;
  themeKey: string;
  step: number;
  hover: number;
  px: number;
  clipped: boolean;
};

export class Tracks {
  private line: Timeline;
  /** How far each track is lit: one held down fades and sinks proportionally. */
  private lit = new Map<string, number>();
  private members: Member[] = [];
  private recorded = new Set<string>();
  private listening = false;
  private lastFrame = 0;
  private lastNeed = 0;
  private animation = 0;
  private idleTimer = 0;
  private sampleTimer = 0;
  private hasRoom = false;
  private labels: HTMLElement[] = [];
  private canvases: HTMLCanvasElement[] = [];
  private levels = new Map<string, number>();
  private colors = { run: "", ink: "", dot: "", edge: "", text: "", paper: "" };
  private font = "";
  private worker?: Worker;
  private scrub?: ScrubState;
  private scrubbedAt = 0;

  // The time in view: how much, up to when. Live, its end is now, or on its way there.
  private span = clip(Number(pref("span")) || minute, shortest, longest);
  private goal = this.span;
  private end = 0;
  private live = true;
  private lag = 0;
  /** While it zooms, the moment that stays where it is. */
  private held?: { x: number; t: number };
  private width = 0;
  /** What the keys over its left and right ends take. */
  private leftPill = 0;
  private pills = 0;
  private moved = 0;
  private hover = -1;
  private dirty = true;
  private fullRedraw = true;
  private caches = new Map<string, TrackCache>();
  private scratch = document.createElement("canvas");
  private dotSprite = document.createElement("canvas");
  private dotKey = "";
  private lastScaleEnd = 0;
  private lastScaleSpan = 0;
  private lastScaleHover = -2;
  private lastScaleWidth = 0;
  private lastScaleLogs = -1;
  private lastScaleLive = false;
  private lastScaleLeftPill = -1;
  private lastScalePills = -1;
  private lastScaleTheme = "";

  constructor(
    private audio: AudioEngine,
    private m: Model,
    api: Pick<typeof endpoints, "timeline" | "report">,
    private changed: () => void,
  ) {
    this.line = new Timeline(api);
    const room = $("#room");
    new ResizeObserver(() => this.fit()).observe(room);
    // A page out of sight draws nothing, yet the call goes on: a worker keeps its time.
    document.addEventListener("visibilitychange", () => this.wake());
    this.hands(room);
  }

  update() {
    const m = this.m,
      room = m.room;
    this.members = room ? m.participants(room.id) : [];
    this.listening = !!room && m.media !== "other";
    this.line.open(room?.id ?? "", m.settings.timeline_retention_hours ?? 0);
    this.recorded = new Set(room ? this.members.filter((p) => records(room, p.id)).map((p) => p.id) : []);
    this.line.only(this.recorded);
    for (const id of this.levels.keys()) if (!this.members.some((p) => p.id === id)) this.levels.delete(id);
    for (const id of this.caches.keys()) if (!this.members.some((p) => p.id === id)) this.caches.delete(id);
    this.hasRoom = !!room;
    if (room) {
      this.kick();
    } else {
      this.halt();
      this.live = true;
      this.lag = 0;
      this.caches.clear();
    }
    this.wake();
    this.bind();
  }

  private sampleRateMs = 0;

  private get viewingTracks() {
    return this.hasRoom && this.m.joined && !this.m.page && !this.m.home && this.width > 0;
  }

  private halt() {
    if (this.animation) {
      cancelAnimationFrame(this.animation);
      this.animation = 0;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = 0;
    }
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = 0;
      this.sampleRateMs = 0;
    }
  }

  private kick() {
    if (!this.hasRoom || document.hidden) return;
    const rate = this.viewingTracks ? 33 : 100;
    if (!this.sampleTimer || this.sampleRateMs !== rate) {
      if (this.sampleTimer) clearInterval(this.sampleTimer);
      this.sampleRateMs = rate;
      this.sample();
      this.syncLabels();
      this.sampleTimer = window.setInterval(() => {
        if (!this.hasRoom || document.hidden) return;
        this.sample();
        this.syncLabels();
      }, rate);
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = 0;
    }
    if (this.viewingTracks && !this.animation) this.animation = requestAnimationFrame(this.frame);
    else if (!this.viewingTracks && this.animation) {
      cancelAnimationFrame(this.animation);
      this.animation = 0;
    }
  }

  bind() {
    this.labels = all("#me .face,#tree .face,.tr .face,.card-f .face,.talk");
    this.canvases = all<HTMLCanvasElement>("canvas[data-cv]");
    const s = getComputedStyle(document.documentElement),
      color = (name: string) => s.getPropertyValue(name);
    this.colors = {
      run: color("--run"),
      ink: color("--ink-3"),
      dot: color("--ink-4"),
      edge: color("--edge"),
      text: color("--ink"),
      paper: color("--float"),
    };
    this.fit();
  }

  private fit() {
    const scale = $(".scale .ruler canvas") as HTMLCanvasElement | null;
    this.width = scale?.clientWidth ?? 0;
    if (!this.width || !scale) return;
    const { fontSize, fontFamily } = getComputedStyle(scale);
    this.font = `${fontSize} ${fontFamily}`;
    for (const c of [scale, ...this.canvases]) {
      const width = Math.round(c.clientWidth * devicePixelRatio),
        height = Math.round(c.clientHeight * devicePixelRatio);
      if (c.width !== width) c.width = width;
      if (c.height !== height) c.height = height;
    }
    this.dirty = true;
    this.fullRedraw = true;
    this.say();
    this.kick();
  }

  // What the keys over the tracks say.
  private say() {
    const name = spans.find(([ms]) => Math.abs(ms / this.goal - 1) < 0.01)?.[1],
      of = (unit: number) => String(+(this.goal / unit).toFixed(this.goal < 10 * unit ? 1 : 0));
    const text =
      name ?? (this.goal < minute ? of(second) + " 秒" : this.goal < hour ? of(minute) + " 分钟" : of(hour) + " 小时");
    const label = $(".scale .choose span");
    if (label && label.textContent !== text) label.textContent = text;
    const key = $(".scale .now");
    if (key) {
      key.inert = this.live;
      key.classList.toggle("on", !this.live);
    }
    const zOut = $(".scale [data-zoom=out]") as HTMLButtonElement | null;
    const zIn = $(".scale [data-zoom=in]") as HTMLButtonElement | null;
    if (zOut) zOut.disabled = this.goal >= longest * 0.99;
    if (zIn) zIn.disabled = this.goal <= shortest * 1.01;
    this.leftPill = all(".scale .pills-left .pill.on").reduce((sum, b) => sum + b.offsetWidth + 4, 0);
    this.pills = all(".scale .pills .pill.on").reduce((sum, b) => sum + b.offsetWidth + 4, 0);
  }

  private wake() {
    const need = document.hidden && this.listening;
    if (document.hidden) this.halt();
    else if (this.hasRoom) this.kick();
    if (need && !this.worker) {
      const url = URL.createObjectURL(new Blob(["setInterval(()=>postMessage(0),100)"]));
      this.worker = new Worker(url);
      URL.revokeObjectURL(url);
      this.worker.onmessage = () => this.sample();
    } else if (!need) {
      this.worker?.terminate();
      this.worker = undefined;
    }
  }

  private sample() {
    const now = moment();
    this.line.tick(now, this.listening);
    for (const p of this.members) {
      const raw = p.mic && p.snd && !p.gagged && !p.reconnecting ? this.audio.level(p.id) : 0;
      this.levels.set(p.id, p.mic && !p.reconnecting ? Math.max(raw, (this.levels.get(p.id) ?? 0) * 0.78) : 0);
      if (this.recorded.has(p.id)) this.line.hear(p.id, now, Math.round(raw * 255));
    }
    if (this.listening && this.recorded.has(this.m.user.id)) this.line.report(this.m.user.id, now);
  }

  private syncLabels() {
    const me = this.m.user?.id ?? "";
    for (const e of this.labels) {
      const id = e.dataset.face!,
        own = id === me || e.classList.contains("talk"),
        arc = own ? 1 : this.audio.get(id).hush ? 0 : Math.min(1, this.audio.factor(id), this.audio.loud(id) / 100),
        level = arc > 0.005 ? (this.levels.get(id) ?? 0) : 0,
        on = level > 0.06;
      e.classList.toggle("on", on);
      e.classList.toggle("arc", on && arc < 0.995);
      if (on) {
        // Quantize to 0.05 steps to avoid re-rasterizing conic/mask rings on every 1% wobble.
        const lv = (Math.round(level * 20) / 20).toFixed(2);
        if (e.style.getPropertyValue("--lv") !== lv) e.style.setProperty("--lv", lv);
        if (arc < 0.995) {
          const a = (Math.round(arc * 50) / 50).toFixed(2);
          if (e.style.getPropertyValue("--arc") !== a) e.style.setProperty("--arc", a);
        } else if (e.style.getPropertyValue("--arc")) e.style.removeProperty("--arc");
      }
    }
  }

  private scheduleNext(at: number) {
    if (!this.viewingTracks || document.hidden) return;
    // Stay vsync-locked while live or gliding so scrolling never stutters;
    // TrackCache skips every sub-pixel frame with zero canvas draw calls.
    if (this.live || this.gliding || this.dirty) {
      this.animation = requestAnimationFrame(this.frame);
      return;
    }
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = 0;
      if (this.hasRoom && !document.hidden && !this.animation) {
        this.animation = requestAnimationFrame(this.frame);
      }
    }, Math.max(50, 200 - (performance.now() - at)));
  }

  private frame = (at: number) => {
    this.animation = 0;
    if (!this.hasRoom || document.hidden) return;
    const passed = this.lastFrame ? at - this.lastFrame : 16;
    this.lastFrame = at;
    if (!this.width) {
      this.scheduleNext(at);
      return;
    }
    this.glide(Math.min(passed, 50));
    const level = this.level,
      bar = point * 2 ** level;
    if (this.dirty || this.live || this.gliding) {
      this.dirty = false;
      this.paint(level, bar);
      if (at - this.moved > 160 && at - this.lastNeed > 400) {
        this.lastNeed = at;
        this.line.need(Math.floor((this.end - this.span) / bar), Math.floor(this.end / bar), level, () => {
          this.dirty = true;
          this.fullRedraw = true;
          this.kick();
        });
      }
    }
    this.scheduleNext(at);
  };

  /** Bars twice as wide wherever they would stand too close. */
  private get level() {
    return Math.max(0, Math.ceil(Math.log2((2.6 * this.span) / this.width / point)));
  }
  private get gliding() {
    return this.span !== this.goal || this.lag > 0;
  }

  private glide(passed: number) {
    const now = moment(),
      k = reduced() ? 1 : 1 - Math.exp(-passed / 70);
    if (this.span !== this.goal) {
      this.span *= (this.goal / this.span) ** k;
      if (Math.abs(this.span / this.goal - 1) < 0.002) this.span = this.goal;
      if (this.held) this.end = this.held.t + (1 - this.held.x) * this.span;
      if (this.span === this.goal) {
        this.held = undefined;
        pref("span", String(Math.round(this.goal)));
      }
      this.dirty = true;
    }
    if (this.live) {
      this.lag *= 1 - k;
      if (this.lag < this.span / this.width) this.lag = 0;
      else this.dirty = true;
      this.end = now - this.lag;
    } else this.stay(now);
  }
  // Never past now, nor before the first there is.
  private stay(now: number) {
    this.end = Math.max(this.end, Math.min(now, this.line.first + this.span));
    if (this.end < now) return;
    this.end = now;
    this.live = true;
    this.lag = 0;
    this.held = undefined;
    this.dirty = true;
    this.fullRedraw = true;
    this.say();
    this.kick();
  }

  private touch() {
    this.dirty = true;
    this.moved = performance.now();
    this.kick();
  }
  private pan(px: number) {
    this.held = undefined;
    this.goal = this.span;
    this.live = false;
    this.lag = 0;
    this.end -= (px * this.span) / this.width;
    this.stay(moment());
    this.touch();
    this.say();
  }
  /** Zoom to this much time; x: where in the view it holds on, from 0 to 1. */
  private zoom(goal: number, x = 0.5) {
    this.goal = clip(goal, shortest, longest);
    if (!this.live) this.held = { x, t: this.end - (1 - x) * this.span };
    this.touch();
    this.say();
  }
  private now() {
    this.lag = Math.min(moment() - this.end, 2 * this.goal);
    this.live = true;
    this.held = undefined;
    this.touch();
    this.say();
  }

  private syncKnobs(activeId?: string) {
    const box = $("#tracks");
    if (!box) return;
    const uneven = this.audio.uneven;
    const even = $(".scale .even", box) as HTMLButtonElement | null;
    if (even) {
      even.classList.toggle("on", uneven);
      even.inert = !uneven;
    }
    const scale = $(".scale", box);
    if (scale?.classList.contains("bare")) scale.hidden = !uneven;
    for (const el of all<HTMLElement>("[data-duck]", box)) {
      const id = el.dataset.duck!,
        f = this.audio.factor(id),
        pct = Math.round(f * 100),
        dim = f < 0.995,
        row = el.closest(".tr");
      el.style.setProperty("--v", f.toFixed(3));
      el.classList.toggle("on", dim);
      el.classList.toggle("zero", !pct);
      el.setAttribute("aria-valuenow", String(pct));
      el.setAttribute("aria-valuetext", pct ? pct + "%" : "静音");
      row?.classList.toggle("under", dim);
      const badge = row?.querySelector<HTMLElement>(".f-pct");
      if (badge) {
        const text = pct ? pct + "%" : "静音";
        if (badge.textContent !== text) badge.textContent = text;
        badge.classList.toggle("active", dim);
        badge.classList.toggle("zero", !pct);
      } else if ((dim || id === activeId) && row && !this.audio.get(id).hush) {
        const s = $(".s", row);
        if (s) s.innerHTML = `<span class="num vol-pct">${pct ? pct + "%" : "静音"}</span>`;
      }
    }
    this.say();
    this.dirty = true;
    this.kick();
  }

  private hands(room: HTMLElement) {
    // Suppress trailing synthetic click after turning a rotary knob by drag.
    room.addEventListener(
      "click",
      (e) => {
        if (performance.now() - this.scrubbedAt < 400 && (e.target as Element).closest("[data-duck]")) {
          e.stopPropagation();
          e.preventDefault();
          this.scrubbedAt = 0;
        }
      },
      true,
    );

    // Suppress Safari/WKWebView text selection on the fader row and while dragging.
    room.addEventListener("mousedown", (e) => {
      if (!e.button && (e.target as Element).closest("[data-duck]")) e.preventDefault();
    });
    document.addEventListener("selectstart", (e) => {
      if (this.scrub || (e.target as Element | null)?.closest?.("[data-duck],.who-head,#tracks .scale"))
        e.preventDefault();
    });

    // Horizontal hairline fader: drag left lowers target; pulling past 100% fills a
    // clockwise charge ring around every other teammate's avatar. Once full, pulling
    // further right smoothly lowers them from 100% downward without any harsh snap.
    const rangePx = 92,
      snapPx = 44,
      unsnapPx = 30,
      pushRangePx = 96;
    const setOtherCharge = (targetId: string, charge: number, full: boolean) => {
      for (const el of all<HTMLElement>("#tracks [data-duck]")) {
        const row = el.closest<HTMLElement>(".tr");
        if (!row) continue;
        if (el.dataset.duck === targetId || (charge <= 0 && !full)) {
          row.classList.remove("charging", "charged");
          row.style.removeProperty("--charge");
        } else {
          row.style.setProperty("--charge", (full ? 1 : charge).toFixed(3));
          row.classList.toggle("charging", !full);
          row.classList.toggle("charged", full);
        }
      }
    };
    const clearCharge = () => {
      for (const row of all<HTMLElement>("#tracks .tr.charging, #tracks .tr.charged")) {
        row.classList.remove("charging", "charged");
        row.style.removeProperty("--charge");
      }
    };
    room.addEventListener("pointerdown", (e) => {
      const el = (e.target as Element).closest<HTMLElement>("[data-duck]");
      if (!el || e.button || !e.isPrimary) return;
      e.preventDefault();
      getSelection()?.removeAllRanges();
      const peers = all<HTMLElement>("#tracks [data-duck]").map((b) => b.dataset.duck!);
      try {
        el.setPointerCapture(e.pointerId);
      } catch {}
      this.scrub = {
        id: el.dataset.duck!,
        el,
        pointer: e.pointerId,
        startX: e.clientX,
        snap: this.audio.beginScrub(peers),
        moved: false,
        snapped: false,
      };
    });
    window.addEventListener("pointermove", (e) => {
      const s = this.scrub;
      if (!s || s.pointer !== e.pointerId) return;
      e.preventDefault();
      const dx = e.clientX - s.startX;
      if (!s.moved) {
        if (Math.abs(dx) < 3) return;
        s.moved = true;
        s.el.classList.add("dragging");
        $("#tracks")?.classList.add("scrubbing");
        document.documentElement.classList.add("scrubbing");
      }
      const s0 = s.snap.start.get(s.id) ?? 1,
        needPx = (1 - s0) * rangePx,
        overPx = dx - needPx,
        canFocus = s.snap.start.size > 1;
      if (overPx <= 0 || !canFocus) {
        s.snapped = false;
        s.el.style.setProperty("--pull", "0px");
        s.el.classList.remove("tension", "snapped");
        clearCharge();
        this.audio.scrub(s.snap, s.id, Math.min(1 - s0, dx / rangePx));
      } else {
        if (!s.snapped && overPx >= snapPx) {
          s.snapped = true;
          s.el.classList.remove("tension");
          s.el.classList.add("snapped");
          try {
            navigator.vibrate?.(8);
          } catch {}
        } else if (s.snapped && overPx < unsnapPx) {
          s.snapped = false;
          s.el.classList.remove("snapped");
        }
        if (s.snapped) {
          const push = Math.min(1, Math.max(0, overPx - snapPx) / pushRangePx);
          s.el.style.setProperty("--pull", "0px");
          setOtherCharge(s.id, 1, true);
          this.audio.scrub(s.snap, s.id, 1 - s0 + push);
        } else {
          const pull = Math.min(6, overPx * 0.14);
          const charge = Math.min(1, overPx / snapPx);
          s.el.style.setProperty("--pull", `${pull.toFixed(1)}px`);
          s.el.classList.add("tension");
          setOtherCharge(s.id, charge, false);
          this.audio.scrub(s.snap, s.id, 1 - s0);
        }
      }
      this.syncKnobs(s.id);
    });
    const finishScrub = (e?: PointerEvent) => {
      const s = this.scrub;
      if (!s || (e && s.pointer !== e.pointerId)) return;
      this.scrub = undefined;
      s.el.style.setProperty("--pull", "0px");
      s.el.classList.remove("dragging", "tension", "snapped");
      clearCharge();
      $("#tracks")?.classList.remove("scrubbing");
      document.documentElement.classList.remove("scrubbing");
      if (s.moved) {
        this.scrubbedAt = performance.now();
        this.changed();
      }
    };
    window.addEventListener("pointerup", finishScrub);
    window.addEventListener("pointercancel", finishScrub);
    window.addEventListener("blur", () => finishScrub());

    const on = (e: Event) => (e.target as Element).closest<HTMLElement>(".wave");
    const x = (e: MouseEvent) => {
      const r = $(".scale .ruler").getBoundingClientRect();
      return clip((e.clientX - r.left) / r.width, 0, 1);
    };
    room.addEventListener(
      "wheel",
      (e) => {
        const k = (e.target as Element).closest<HTMLElement>("[data-duck]");
        if (k) {
          e.preventDefault();
          const line = e.deltaMode ? 24 : 1,
            turn = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : -e.deltaY;
          this.audio.setFactor(k.dataset.duck!, clip(this.audio.factor(k.dataset.duck!) + turn * line * 0.0025, 0, 1));
          this.changed();
          return;
        }
        if (!on(e)) return;
        e.preventDefault();
        const line = e.deltaMode ? 24 : 1,
          side = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
        if (!e.ctrlKey && Math.abs(side) >= Math.abs(e.shiftKey ? 0 : e.deltaY)) return this.pan(-side * line);
        this.zoom(this.goal * Math.exp(clip(e.deltaY * line, -150, 150) * (e.ctrlKey ? 0.01 : 0.003)), x(e));
      },
      { passive: false },
    );
    // Two fingers are for the tracks, not the page.
    room.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches.length > 1 && on(e) && e.cancelable) e.preventDefault();
      },
      { passive: false },
    );

    const down = new Map<number, number>();
    let start = 0,
      pulled = false;
    const spread = () => {
      const [a, b] = [...down.values()];
      return Math.max(24, Math.abs(a - b));
    };
    room.addEventListener("pointerdown", (e) => {
      const el = on(e);
      if (!el || e.button || (e.target as Element).closest("button")) return;
      el.setPointerCapture(e.pointerId);
      if (!down.size) {
        start = e.clientX;
        pulled = false;
      } else pulled = true;
      down.set(e.pointerId, e.clientX);
    });
    room.addEventListener("pointermove", (e) => {
      const was = down.get(e.pointerId);
      if (was === undefined) {
        const next = e.pointerType !== "touch" && on(e) && !(e.target as Element).closest("button") ? x(e) : -1;
        if (next !== this.hover) {
          this.hover = next;
          this.dirty = true;
          this.kick();
        }
        return;
      }
      if (!pulled && Math.abs(e.clientX - start) < 5) return;
      if (!pulled) room.classList.add("pulling");
      pulled = true;
      this.hover = -1;
      const before = down.size > 1 ? spread() : 0;
      down.set(e.pointerId, e.clientX);
      if (before) {
        const r = $(".scale .ruler").getBoundingClientRect(),
          [a, b] = [...down.values()];
        this.pan((e.clientX - was) / 2);
        this.zoom((this.span * before) / spread(), clip(((a + b) / 2 - r.left) / r.width, 0, 1));
        this.span = this.goal;
        if (this.held) this.end = this.held.t + (1 - this.held.x) * this.span;
        this.held = undefined;
      } else this.pan(e.clientX - was);
    });
    const up = (e: PointerEvent) => {
      if (!down.delete(e.pointerId)) return;
      room.classList.remove("pulling");
    };
    room.addEventListener("pointerup", up);
    room.addEventListener("pointercancel", up);
    room.addEventListener("pointerleave", () => {
      if (this.hover !== -1) {
        this.hover = -1;
        this.dirty = true;
        this.kick();
      }
    });

    const stepZoom = (dir: "in" | "out") => {
      const anchor = this.live ? 1 : 0.5;
      const target =
        dir === "in"
          ? [...zoomStops].reverse().find((s) => s < this.goal * 0.95) ?? shortest
          : zoomStops.find((s) => s > this.goal * 1.05) ?? longest;
      const ctl = $(".scale .zoom-ctl");
      if (ctl && !reduced()) {
        ctl.classList.remove("boop");
        void ctl.offsetWidth;
        ctl.classList.add("boop");
      }
      this.zoom(target, anchor);
    };

    room.addEventListener("click", (e) => {
      const zbtn = (e.target as Element).closest<HTMLButtonElement>(".scale [data-zoom]");
      if (zbtn) return stepZoom(zbtn.dataset.zoom === "in" ? "in" : "out");
      const b = (e.target as Element).closest<HTMLElement>(".scale .now,.scale .choose");
      if (b?.matches(".now")) this.now();
      else if (b) {
        list(
          b,
          spans.map(([ms, label]) => ({ value: String(ms), label })),
          String(this.goal),
          (ms) => this.zoom(+ms, this.live ? 1 : 0.5),
        );
        // It stands at the left of the room: it opens to the right.
        const el = $("#list");
        if (!el) return;
        el.style.left = b.closest(".zoom-ctl")!.getBoundingClientRect().left + "px";
        el.style.transformOrigin = "top left";
      }
    });
    room.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const duckId = (e.target as HTMLElement).dataset?.duck;
      if (duckId) {
        const step = {
          ArrowLeft: -0.05,
          ArrowDown: -0.05,
          ArrowRight: 0.05,
          ArrowUp: 0.05,
          PageDown: -0.15,
          PageUp: 0.15,
          Home: -1,
          End: 1,
        }[e.key];
        if (!step) return;
        e.preventDefault();
        this.audio.setFactor(duckId, clip(this.audio.factor(duckId) + step, 0, 1));
        this.changed();
        return;
      }
      if (!(e.target as Element).matches(".ruler")) return;
      const part = this.width / 8;
      if (e.key === "ArrowLeft") this.pan(part);
      else if (e.key === "ArrowRight") this.pan(-part);
      else if (e.key === "+" || e.key === "=") this.zoom(this.goal / 1.6);
      else if (e.key === "-") this.zoom(this.goal * 1.6);
      else if (e.key === "End") this.now();
      else return;
      e.preventDefault();
    });
  }

  private paint(level: number, bar: number) {
    const r = devicePixelRatio,
      px = (this.width * r) / this.span,
      step = steps.find((s) => s * px >= 74 * r) ?? day,
      themeKey = `${this.colors.run}|${this.colors.ink}|${this.colors.dot}|${this.colors.edge}|${this.colors.text}|${this.colors.paper}|${r}`;
    const force = this.fullRedraw;
    this.fullRedraw = false;
    const from = this.end - this.span,
      zone = new Date(this.end).getTimezoneOffset() * minute,
      marks: number[] = [];
    for (let t = Math.ceil((from - zone) / step) * step + zone; t <= this.end; t += step) marks.push(t);
    const at = (t: number) => (t - from) * px;
    for (const c of this.canvases) this.track(c, c.dataset.cv!, level, bar, px, step, themeKey, force);
    const logCount = this.m.logs.length;
    const scaleMoved =
      force ||
      this.hover !== this.lastScaleHover ||
      this.width !== this.lastScaleWidth ||
      this.span !== this.lastScaleSpan ||
      this.live !== this.lastScaleLive ||
      this.leftPill !== this.lastScaleLeftPill ||
      this.pills !== this.lastScalePills ||
      logCount !== this.lastScaleLogs ||
      themeKey !== this.lastScaleTheme ||
      Math.abs((this.end - this.lastScaleEnd) * px) >= 1;
    if (scaleMoved) {
      this.lastScaleEnd = this.end;
      this.lastScaleSpan = this.span;
      this.lastScaleHover = this.hover;
      this.lastScaleWidth = this.width;
      this.lastScaleLogs = logCount;
      this.lastScaleLive = this.live;
      this.lastScaleLeftPill = this.leftPill;
      this.lastScalePills = this.pills;
      this.lastScaleTheme = themeKey;
      this.scale(at, marks, step);
    }
  }

  private drawStrip(
    g: CanvasRenderingContext2D,
    id: string,
    w: number,
    h: number,
    stripLeft: number,
    level: number,
    bar: number,
    px: number,
    end: number,
    step: number,
    lit: number,
    silent: boolean,
    mic: boolean,
  ) {
    const r = devicePixelRatio,
      hair = Math.max(1, Math.round(r / 2)),
      from = end - this.span,
      at = (t: number) => (t - from) * px,
      pitch = bar * px,
      thick = Math.min(4 * r, Math.max(1, pitch * 0.62)),
      zone = new Date(end).getTimezoneOffset() * minute;
    g.save();
    g.beginPath();
    g.rect(stripLeft, 0, w - stripLeft, h);
    g.clip();
    g.clearRect(stripLeft, 0, w - stripLeft, h);
    g.fillStyle = this.colors.edge;
    const markFrom = from + (stripLeft - hair) / px;
    for (let t = Math.ceil((markFrom - zone) / step) * step + zone; t <= end; t += step) {
      g.fillRect(Math.round(at(t)), 0, hair, h);
    }
    const barFrom = Math.max(from + (stripLeft - pitch) / px, this.line.first),
      first = Math.floor(barFrom / bar),
      last = Math.floor(end / bar);
    // Pre-render one round dot sprite per size/color to avoid Path2D roundRect tessellation while keeping true round dots.
    const dotSize = Math.max(1, Math.round(thick)),
      dotKey = `${dotSize}|${this.colors.dot}`;
    if (dotKey !== this.dotKey) {
      this.dotKey = dotKey;
      this.dotSprite.width = dotSize;
      this.dotSprite.height = dotSize;
      const dg = this.dotSprite.getContext("2d")!;
      dg.clearRect(0, 0, dotSize, dotSize);
      dg.fillStyle = this.colors.dot;
      dg.beginPath();
      dg.arc(dotSize / 2, dotSize / 2, dotSize / 2, 0, Math.PI * 2);
      dg.fill();
    }
    g.globalAlpha = mic ? 0.8 : 0.45;
    const dotY = Math.round(h - thick),
      dotOff = (pitch - thick) / 2;
    let said: Path2D | undefined;
    for (let i = first; i <= last; i++) {
      const v = this.line.at(id, i, level),
        x = at(i * bar) + dotOff;
      if (v < quiet) {
        g.drawImage(this.dotSprite, Math.round(x), dotY);
      } else {
        const tall = Math.max(thick * 1.5, (v / 255) * h);
        (said ??= new Path2D()).roundRect(x, h - tall, thick, tall, thick / 2);
      }
    }
    if (said) {
      // Held down, it stands lower too.
      g.setTransform(1, 0, 0, lit, 0, h * (1 - lit));
      g.globalAlpha = silent ? 0.42 : lit;
      g.fillStyle = silent ? this.colors.ink : this.colors.run;
      g.fill(said);
      g.setTransform(1, 0, 0, 1, 0, 0);
    }
    g.restore();
  }

  private track(
    c: HTMLCanvasElement,
    id: string,
    level: number,
    bar: number,
    px: number,
    step: number,
    themeKey: string,
    force: boolean,
  ) {
    const w = c.width,
      h = c.height;
    if (!w || !h) return;
    const r = devicePixelRatio,
      hair = Math.max(1, Math.round(r / 2)),
      hush = this.audio.get(id).hush,
      f = this.audio.factor(id),
      silent = hush || !f,
      mic = !!this.members.find((p) => p.id === id)?.mic,
      want = hush ? 1 : f < 1 ? 0.24 + 0.76 * f : 1,
      had = this.lit.get(id) ?? want,
      lit = reduced() || Math.abs(want - had) < 0.01 ? want : had + (want - had) * 0.28;
    this.lit.set(id, lit);
    if (lit !== want) this.dirty = true;

    let cache = this.caches.get(id);
    const clipped = this.line.first > this.end - this.span;
    const matches =
      !force &&
      cache &&
      cache.w === w &&
      cache.h === h &&
      cache.level === level &&
      cache.bar === bar &&
      cache.span === this.span &&
      cache.lit === lit &&
      cache.silent === silent &&
      cache.mic === mic &&
      cache.step === step &&
      cache.themeKey === themeKey &&
      !clipped &&
      !cache.clipped &&
      Math.abs(cache.px - px) < 1e-6;

    const lastBar = Math.floor(this.end / bar),
      lastVal = this.line.at(id, lastBar, level),
      ctx = c.getContext("2d")!;

    if (matches && cache) {
      const shiftPx = Math.floor((this.end - cache.end) * px);
      if (shiftPx === 0 && lastBar === cache.lastBar && lastVal === cache.lastVal && this.hover === cache.hover) {
        return;
      }
      if (shiftPx >= 0 && shiftPx < w) {
        const alignedEnd = cache.end + shiftPx / px;
        const alignedLast = Math.floor(alignedEnd / bar);
        const alignedVal = this.line.at(id, alignedLast, level);
        const pitch = bar * px;
        const prevBarX = (cache.lastBar * bar - (alignedEnd - this.span)) * px;
        const stripLeft = Math.max(0, Math.floor(Math.min(w - shiftPx, prevBarX) - Math.max(2, pitch * 0.5)));
        if (shiftPx > 0) {
          if (this.scratch.width !== w) this.scratch.width = w;
          if (this.scratch.height !== h) this.scratch.height = h;
          const sg = this.scratch.getContext("2d")!;
          sg.globalCompositeOperation = "copy";
          sg.drawImage(cache.canvas, shiftPx, 0, w - shiftPx, h, 0, 0, w - shiftPx, h);
          sg.globalCompositeOperation = "source-over";
          this.drawStrip(sg, id, w, h, stripLeft, level, bar, px, alignedEnd, step, lit, silent, mic);
          // Ping-pong swap avoids self-overlapping drawImage calls on WebKit.
          const old = cache.canvas;
          cache.canvas = this.scratch;
          this.scratch = old;
        } else if (alignedLast !== cache.lastBar || alignedVal !== cache.lastVal) {
          const cg = cache.canvas.getContext("2d")!;
          this.drawStrip(cg, id, w, h, stripLeft, level, bar, px, alignedEnd, step, lit, silent, mic);
        }
        cache.end = alignedEnd;
        cache.lastBar = alignedLast;
        cache.lastVal = alignedVal;
        cache.hover = this.hover;
        ctx.globalCompositeOperation = "copy";
        ctx.drawImage(cache.canvas, 0, 0);
        ctx.globalCompositeOperation = "source-over";
        if (this.hover >= 0) {
          ctx.fillStyle = this.colors.ink;
          ctx.fillRect(this.hover * w - hair / 2, 0, hair, h);
        }
        return;
      }
    }

    if (!cache) {
      cache = {
        canvas: document.createElement("canvas"),
        w: 0,
        h: 0,
        level: 0,
        bar: 0,
        end: 0,
        span: 0,
        lastBar: 0,
        lastVal: 0,
        lit: 1,
        silent: false,
        mic: false,
        themeKey: "",
        step: 0,
        hover: -1,
        px: 0,
        clipped: false,
      };
      this.caches.set(id, cache);
    }
    if (cache.canvas.width !== w) cache.canvas.width = w;
    if (cache.canvas.height !== h) cache.canvas.height = h;
    const cg = cache.canvas.getContext("2d")!;
    this.drawStrip(cg, id, w, h, 0, level, bar, px, this.end, step, lit, silent, mic);
    cache.w = w;
    cache.h = h;
    cache.level = level;
    cache.bar = bar;
    cache.end = this.end;
    cache.span = this.span;
    cache.lastBar = lastBar;
    cache.lastVal = lastVal;
    cache.lit = lit;
    cache.silent = silent;
    cache.mic = mic;
    cache.themeKey = themeKey;
    cache.step = step;
    cache.hover = this.hover;
    cache.px = px;
    cache.clipped = clipped;
    ctx.globalCompositeOperation = "copy";
    ctx.drawImage(cache.canvas, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    if (this.hover >= 0) {
      ctx.fillStyle = this.colors.ink;
      ctx.fillRect(this.hover * w - hair / 2, 0, hair, h);
    }
  }

  private time(t: number, step: number) {
    const d = new Date(t),
      date = `${d.getMonth() + 1}/${d.getDate()}`,
      clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
    if (step >= day || (step >= minute && !d.getHours() && !d.getMinutes())) return date;
    return step < minute ? `${clock}:${two(d.getSeconds())}` : clock;
  }

  private scale(at: (t: number) => number, marks: number[], step: number) {
    const c = $(".scale .ruler canvas") as HTMLCanvasElement | null;
    if (!c) return;
    const g = c.getContext("2d")!,
      r = devicePixelRatio,
      w = c.width / r,
      h = c.height / r;
    g.setTransform(r, 0, 0, r, 0, 0);
    g.clearRect(0, 0, w, h);
    g.font = this.font;
    g.textBaseline = "middle";
    g.textAlign = "center";
    const y = h / 2 - 2,
      left = this.leftPill ? this.leftPill + 6 : 0,
      right = w - Math.max(this.live ? 34 : 0, this.pills ? this.pills + 6 : 0);
    const t = this.hover < 0 ? this.end : this.end - (1 - this.hover) * this.span,
      date = new Date(t).toDateString() === new Date().toDateString() ? "" : this.time(t, day) + " ",
      text = date + this.time(t, this.span > 2 * hour ? minute : 1),
      wide = Math.ceil(g.measureText(text.replace(/\d/g, "8")).width) + 14,
      spot = clip(this.hover * w, wide / 2, w - wide / 2);
    c.parentElement!.setAttribute("aria-valuetext", this.live && this.hover < 0 ? "现在" : text);
    g.fillStyle = this.colors.dot;
    for (const t of marks) {
      const mark = this.time(t, step),
        half = g.measureText(mark).width / 2,
        x = at(t) / r;
      if (x - half < left || x + half > right) continue;
      if (this.hover < 0 || Math.abs(x - spot) > half + wide / 2 + 4) g.fillText(mark, x, y);
    }
    // Where something was written in the chat.
    g.fillStyle = this.colors.ink;
    for (const l of this.m.logs) {
      const x = at(l.created_at * second) / r;
      if (l.kind !== "chat" || x < 2 || x > w - 2) continue;
      g.beginPath();
      g.arc(x, h - 3, 1.5, 0, 7);
      g.fill();
    }
    if (this.live && (this.hover < 0 || spot + wide / 2 < w - 32)) {
      g.textAlign = "right";
      g.fillText("现在", w, y);
    }
    if (this.hover < 0) return;
    g.textAlign = "center";
    g.fillStyle = this.colors.text;
    g.beginPath();
    g.roundRect(spot - wide / 2, y - 9, wide, 18, 9);
    g.fill();
    g.fillStyle = this.colors.paper;
    g.fillText(text, spot, y);
  }
}
