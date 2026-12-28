import { records, type Member, type Channel } from "./api";
import type { AudioEngine } from "./audio";
import { $, all } from "./ui";

type Trail = { samples: number[]; peak: number };
const step = 500;

export class Tracks {
  private channel = "";
  private trails = new Map<string, Trail>();
  private members: Member[] = [];
  private previous = 0;
  private lastFrame = 0;
  private animation = 0;
  private labels: HTMLElement[] = [];
  private canvases: HTMLCanvasElement[] = [];
  private levels = new Map<string, number>();
  private colors = { run: "", ink: "", dot: "" };

  constructor(private audio: AudioEngine) {
    new ResizeObserver(() => this.fit()).observe($("#room"));
  }

  update(room: Channel | undefined, members: Member[]) {
    if (this.channel !== room?.id) {
      this.trails.clear();
      this.levels.clear();
    }
    this.channel = room?.id ?? "";
    this.members = members;
    const tracked = new Map<string, Trail>();
    for (const p of members) {
      if (room && records(room, p.id)) tracked.set(p.id, this.trails.get(p.id) ?? { samples: [], peak: 0 });
    }
    this.trails = tracked;
    for (const id of this.levels.keys()) if (!members.some((p) => p.id === id)) this.levels.delete(id);
    if (room && !this.animation) this.animation = requestAnimationFrame(this.frame);
    if (!room) {
      cancelAnimationFrame(this.animation);
      this.animation = 0;
    }
    this.bind();
  }

  bind() {
    this.labels = all("#me .face,#tree .face,.tr .face,.live .face,.card-f .face,.talk");
    this.canvases = all<HTMLCanvasElement>("[data-cv]");
    const s = getComputedStyle(document.documentElement);
    this.colors = {
      run: s.getPropertyValue("--run"),
      ink: s.getPropertyValue("--ink-3"),
      dot: s.getPropertyValue("--ink-4"),
    };
    this.fit();
  }

  private span = 30;
  private fit() {
    const w = this.canvases[0]?.clientWidth;
    if (!w) return;
    this.span = w > 1000 ? 90 : w > 640 ? 60 : w > 300 ? 30 : 20;
    $("#ago").textContent = this.span + " 秒前";
    for (const c of this.canvases) {
      const width = Math.round(c.clientWidth * devicePixelRatio),
        height = Math.round(c.clientHeight * devicePixelRatio);
      if (c.width !== width) c.width = width;
      if (c.height !== height) c.height = height;
    }
  }

  private frame = (now: number) => {
    this.animation = requestAnimationFrame(this.frame);
    if (now - this.lastFrame < 33) return;
    this.lastFrame = now;
    const cell = Math.floor(now / step),
      gap = Math.min(181, cell - this.previous);
    this.previous = cell;
    for (const m of this.members) {
      const raw = m.mic && m.snd && !m.gagged ? this.audio.level(m.id) : 0;
      const level = m.mic ? Math.max(raw, (this.levels.get(m.id) ?? 0) * 0.78) : 0;
      this.levels.set(m.id, level);
      const t = this.trails.get(m.id);
      if (!t) continue;
      if (gap > 0) {
        t.samples.push(t.peak);
        for (let i = 1; i < gap; i++) t.samples.push(0);
        if (t.samples.length > 181) t.samples.splice(0, t.samples.length - 181);
        t.peak = 0;
      }
      t.peak = Math.max(t.peak, raw);
    }
    for (const e of this.labels) {
      const level = this.levels.get(e.dataset.face!) ?? 0;
      e.classList.toggle("on", level > 0.06);
      if (level > 0.06) e.style.setProperty("--lv", level.toFixed(2));
    }
    for (const c of this.canvases) {
      const id = c.dataset.cv!,
        trail = this.trails.get(id);
      if (trail && c.clientWidth) this.paint(c, id, trail, (now % step) / step);
    }
    const meter = $("#meter");
    if (meter) {
      const v = this.audio.meter();
      meter.style.setProperty("--m", v.toFixed(3));
      meter.style.setProperty("--c", v * 100 > this.audio.threshold ? "var(--run)" : "var(--ink-4)");
    }
  };

  private paint(c: HTMLCanvasElement, id: string, t: Trail, frac: number) {
    const g = c.getContext("2d")!,
      r = devicePixelRatio,
      n = (this.span * 1000) / step;
    const s = c.width / n,
      w = Math.max(2 * r, s * 0.6),
      d = 2.5 * r,
      hush = this.audio.get(id).hush;
    g.clearRect(0, 0, c.width, c.height);
    const dotOpacity = this.members.find((p) => p.id === id)?.mic ? 0.5 : 0.25;
    let live = true;
    for (let i = 0; i <= n + 1; i++) {
      const v = i ? (t.samples[t.samples.length - i] ?? 0) : t.peak,
        x = c.width - (i + frac) * s + (s - w) / 2;
      if (x > c.width) continue;
      if (v < 0.06) {
        live = false;
        g.fillStyle = this.colors.dot;
        g.globalAlpha = dotOpacity;
        g.beginPath();
        g.roundRect(x + (w - d) / 2, (c.height - d) / 2, d, d, d / 2);
      } else {
        const height = Math.max(w, v * c.height * 0.92);
        g.fillStyle = live && !hush ? this.colors.run : this.colors.ink;
        g.globalAlpha = hush ? 0.3 : live ? 1 : 0.62;
        g.beginPath();
        g.roundRect(x, (c.height - height) / 2, w, height, Math.min(w / 2, 3 * r));
      }
      g.fill();
    }
  }
}
