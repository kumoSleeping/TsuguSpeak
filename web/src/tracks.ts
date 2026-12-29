import { records, type api as endpoints, type Member } from "./api";
import type { AudioEngine } from "./audio";
import { jump } from "./chat";
import { across, Fader, place } from "./fader";
import { icon } from "./icon";
import type { Stand } from "./mix";
import type { Model } from "./model";
import { moment, point, quiet, Timeline } from "./timeline";
import { $, all, chooser, list, notice, pref, reduced } from "./ui";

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
const two = (n: number) => String(n).padStart(2, "0");
const clip = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));

/** What stands over the tracks: how much time they show, that time, and the way back to now. */
export const ruler = (shown: boolean, mix: boolean, uneven: boolean) =>
  `<div class="scale${shown ? "" : " bare"}"${shown || mix ? "" : " hidden"}>${chooser("span", "时间范围")}<div class="ruler wave" role="slider" tabindex="0" aria-label="时间轴" aria-valuemin="0" aria-valuemax="100"><canvas></canvas><span class="pills"><button class="pill even${uneven ? " on" : ""}" type="button" data-do="even"${uneven ? "" : " inert"}>恢复</button><button class="pill now" type="button" inert><i></i>实时</button></span></div>${mix ? `<button class="key" type="button" data-do="mix" aria-label="混音" title="混音">${icon("sliders", 16)}</button>` : ""}</div>${mix ? '<canvas class="rope" aria-hidden="true"></canvas>' : ""}`;
export const track = (id: string, recorded: boolean, name = "") =>
  `<div class="lane">${recorded ? `<canvas class="wave" data-cv="${id}"></canvas>` : '<span class="norec xs">未记录</span>'}${name && `<i class="bead" role="slider" tabindex="0" aria-label="${name}的音量" aria-valuemin="0" aria-valuemax="200" data-fade="${id}" data-face="${id}"><b class="num"></b></i>`}</div>`;
/** The big key turns one down, or with the other button turns all the others down; the small one mutes. */
export const duo = (id: string, name: string, stand: Stand | undefined, hush: boolean) =>
  `<span class="duo"><button type="button" data-dim="${id}" aria-pressed="${!hush && (stand === "low" || stand === "solo")}" aria-label="压低${name}" title="${stand === "solo" ? "取消聚焦" : stand === "low" ? "恢复" : "压低，右键聚焦"}">${icon(stand === "solo" ? "ear" : "volume-1", 16)}</button><button type="button" data-hush="${id}" aria-pressed="${hush}" aria-label="屏蔽${name}" title="${hush ? "取消屏蔽" : "屏蔽"}">${icon("volume-x", 13)}</button></span>`;

export class Tracks {
  fader: Fader;
  private line: Timeline;
  /** How far each track is lit: one held down fades and sinks. */
  private lit = new Map<string, number>();
  private members: Member[] = [];
  private recorded = new Set<string>();
  private listening = false;
  private lastFrame = 0;
  private lastPaint = 0;
  private lastNeed = 0;
  private animation = 0;
  private labels: HTMLElement[] = [];
  private canvases: HTMLCanvasElement[] = [];
  private levels = new Map<string, number>();
  private colors = { run: "", ink: "", dot: "", edge: "", text: "", paper: "" };
  private font = "";
  private worker?: Worker;

  // The time in view: how much, up to when. Live, its end is now, or on its way there.
  private span = clip(Number(pref("span")) || minute, shortest, longest);
  private goal = this.span;
  private end = 0;
  private live = true;
  private lag = 0;
  /** While it zooms, the moment that stays where it is. */
  private held?: { x: number; t: number };
  private width = 0;
  /** What the keys over its right end take. */
  private pills = 0;
  private moved = 0;
  private hover = -1;
  private dirty = true;

  constructor(
    private audio: AudioEngine,
    private m: Model,
    api: Pick<typeof endpoints, "timeline" | "report">,
    changed: () => void,
  ) {
    this.fader = new Fader(audio, changed);
    this.line = new Timeline(api);
    const room = $("#room");
    new ResizeObserver(() => {
      this.fit();
      this.fader.bind();
    }).observe(room);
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
    if (room && !this.animation) this.animation = requestAnimationFrame(this.frame);
    if (!room) {
      cancelAnimationFrame(this.animation);
      this.animation = 0;
      this.live = true;
      this.lag = 0;
    }
    this.wake();
    this.bind();
  }

  bind() {
    this.labels = all("#me .face,#tree .face,.tr .face,.bead,.card-f .face,.talk");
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
    this.fader.bind();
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
    this.say();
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
    this.pills = all(".scale .pill.on").reduce((sum, b) => sum + b.offsetWidth + 4, 0);
  }

  private wake() {
    const need = document.hidden && this.listening;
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
      const raw = p.mic && p.snd && !p.gagged ? this.audio.level(p.id) : 0;
      this.levels.set(p.id, p.mic ? Math.max(raw, (this.levels.get(p.id) ?? 0) * 0.78) : 0);
      if (this.recorded.has(p.id)) this.line.hear(p.id, now, Math.round(raw * 255));
    }
    if (this.listening && this.recorded.has(this.m.user.id)) this.line.report(this.m.user.id, now);
  }

  private frame = (at: number) => {
    this.animation = requestAnimationFrame(this.frame);
    const passed = at - this.lastFrame;
    if (passed < 33 && !this.gliding) return;
    if (passed >= 33) {
      this.sample();
      for (const e of this.labels) {
        const level = this.levels.get(e.dataset.face!) ?? 0;
        e.classList.toggle("on", level > 0.06);
        if (level > 0.06) e.style.setProperty("--lv", level.toFixed(2));
      }
    }
    this.lastFrame = at;
    if (!this.width) return;
    this.glide(Math.min(passed, 50));
    const level = this.level,
      bar = point * 2 ** level;
    // A day hardly moves: it is drawn as often as it shows.
    if (!this.dirty && !(this.live && at - this.lastPaint > clip(bar / 8, 30, 500))) return;
    this.dirty = false;
    this.lastPaint = at;
    this.paint(level, bar);
    if (at - this.moved > 160 && at - this.lastNeed > 400) {
      this.lastNeed = at;
      this.line.need(Math.floor((this.end - this.span) / bar), Math.floor(this.end / bar), level, () => (this.dirty = true));
    }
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
    this.say();
  }

  private touch() {
    this.dirty = true;
    this.moved = performance.now();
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
  /** The volumes are set by what is said now. */
  mix() {
    this.fader.toggle();
    if (this.fader.open && !this.live) this.now();
  }
  private now() {
    this.lag = Math.min(moment() - this.end, 2 * this.goal);
    this.live = true;
    this.held = undefined;
    this.touch();
    this.say();
  }
  /** The chat goes to what was said there by then. */
  private find(x: number) {
    const t = this.end - (1 - x) * this.span,
      far = (at: number) => Math.abs(at * second - t);
    const said = this.m.logs.filter((l) => l.kind === "chat").sort((a, b) => far(a.created_at) - far(b.created_at))[0];
    if (said && far(said.created_at) <= Math.max(2 * minute, this.span / 20)) jump(String(said.id));
    else notice("附近没有消息");
  }

  private hands(room: HTMLElement) {
    const on = (e: Event) => (e.target as Element).closest<HTMLElement>(".wave");
    const x = (e: MouseEvent) => {
      const r = $(".scale .ruler").getBoundingClientRect();
      return clip((e.clientX - r.left) / r.width, 0, 1);
    };
    room.addEventListener(
      "wheel",
      (e) => {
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
        if (next !== this.hover) this.dirty = true;
        this.hover = next;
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
      if (e.type === "pointerup" && !pulled) this.find(x(e));
    };
    room.addEventListener("pointerup", up);
    room.addEventListener("pointercancel", up);
    room.addEventListener("pointerleave", () => {
      this.hover = -1;
      this.dirty = true;
    });

    room.addEventListener("click", (e) => {
      const b = (e.target as Element).closest<HTMLElement>(".scale .now,.scale .choose");
      if (b?.matches(".now")) this.now();
      else if (b) {
        list(
          b,
          spans.map(([ms, label]) => ({ value: String(ms), label })),
          String(this.goal),
          (ms) => this.zoom(+ms),
        );
        // It stands at the left of the room: it opens to the right.
        const el = $("#list");
        if (!el) return;
        el.style.left = b.getBoundingClientRect().left + "px";
        el.style.transformOrigin = "top left";
      }
    });
    room.addEventListener("keydown", (e) => {
      if (!(e.target as Element).matches(".ruler") || e.ctrlKey || e.metaKey || e.altKey) return;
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
    const from = this.end - this.span,
      r = devicePixelRatio,
      px = (this.width * r) / this.span;
    const at = (t: number) => (t - from) * px;
    // Marks stand on whole minutes and hours of the clock on the wall.
    const zone = new Date(this.end).getTimezoneOffset() * minute,
      step = steps.find((s) => s * px >= 74 * r) ?? day,
      marks: number[] = [];
    for (let t = Math.ceil((from - zone) / step) * step + zone; t <= this.end; t += step) marks.push(t);
    for (const c of this.canvases) this.track(c, c.dataset.cv!, level, bar, at, marks);
    this.scale(at, marks, step);
  }

  private track(
    c: HTMLCanvasElement,
    id: string,
    level: number,
    bar: number,
    at: (t: number) => number,
    marks: number[],
  ) {
    const g = c.getContext("2d")!,
      r = devicePixelRatio,
      h = c.height,
      hair = Math.max(1, Math.round(r / 2));
    const pitch = at(bar) - at(0),
      thick = Math.min(4 * r, Math.max(1, pitch * 0.62)),
      first = Math.floor(Math.max(this.end - this.span, this.line.first) / bar),
      last = Math.floor(this.end / bar);
    const said = new Path2D(),
      rest = new Path2D();
    for (let i = first; i <= last; i++) {
      const v = this.line.at(id, i, level),
        x = at(i * bar) + (pitch - thick) / 2,
        tall = v < quiet ? thick : Math.max(thick * 1.5, (v / 255) * h);
      (v < quiet ? rest : said).roundRect(x, h - tall, thick, tall, thick / 2);
    }
    const hush = this.audio.get(id).hush,
      want = this.audio.lowered(id) && !hush ? 0.42 : 1,
      had = this.lit.get(id) ?? want,
      lit = reduced() || Math.abs(want - had) < 0.01 ? want : had + (want - had) * 0.28;
    this.lit.set(id, lit);
    if (lit !== want) this.dirty = true;
    g.clearRect(0, 0, c.width, h);
    g.fillStyle = this.colors.edge;
    for (const t of marks) g.fillRect(Math.round(at(t)), 0, hair, h);
    g.fillStyle = this.colors.dot;
    g.globalAlpha = this.members.find((p) => p.id === id)?.mic ? 0.8 : 0.45;
    g.fill(rest);
    // Held down, it stands lower too.
    g.setTransform(1, 0, 0, lit, 0, h * (1 - lit));
    g.globalAlpha = hush ? 0.5 : lit;
    g.fillStyle = hush ? this.colors.ink : this.colors.run;
    g.fill(said);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    if (this.hover >= 0) {
      g.fillStyle = this.colors.ink;
      g.fillRect(Math.round(this.hover * c.width), 0, hair, h);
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
      right = w - Math.max(this.live ? 34 : 0, this.pills ? this.pills + 6 : 0);
    // Over the string it is the volume that is ruled.
    if (this.fader.open) {
      g.fillStyle = this.colors.dot;
      const wide = this.fader.width;
      for (const v of wide > 300 ? [0, 25, 50, 100, 150, 200] : wide > 130 ? [0, 50, 100, 200] : [0, 100, 200]) {
        const x = across(place(v), wide);
        if (!this.audio.uneven || x + 12 < right) g.fillText(String(v), x, y);
      }
      // What is said now goes on beside it.
      if (w - wide > 40 && !this.audio.uneven) {
        g.fillStyle = this.colors.ink;
        g.textAlign = "right";
        g.fillText("现在", w, y);
      }
      return;
    }
    const t = this.hover < 0 ? this.end : this.end - (1 - this.hover) * this.span,
      date = new Date(t).toDateString() === new Date().toDateString() ? "" : this.time(t, day) + " ",
      text = date + this.time(t, this.span > 2 * hour ? minute : 1),
      wide = g.measureText(text).width + 14,
      spot = clip(this.hover * w, wide / 2, w - wide / 2);
    c.parentElement!.setAttribute("aria-valuetext", this.live && this.hover < 0 ? "现在" : text);
    g.fillStyle = this.colors.dot;
    for (const t of marks) {
      const mark = this.time(t, step),
        half = g.measureText(mark).width / 2,
        x = at(t) / r;
      if (x - half < 0 || x + half > right) continue;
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
