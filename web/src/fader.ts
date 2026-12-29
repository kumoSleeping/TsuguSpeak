import type { AudioEngine } from "./audio";
import { $, all, reduced } from "./ui";

// Everyone's volume as one line through the rows: a string held in the middle at both ends, drawn
// aside at each one. To the right is louder, to the left quieter; the middle is as it comes.
const rim = 11,
  curl = 1.6;
/** Where a volume stands along the row, from 0 to 1: even steps are heard as even steps. */
export const place = (volume: number) =>
  volume <= 100 ? 0.5 * (volume / 100) ** (1 / curl) : 0.5 + 0.5 * Math.log2(Math.min(2, volume / 100));
const volumeAt = (t: number) => Math.round(t <= 0.5 ? 100 * (2 * t) ** curl : 100 * 2 ** (2 * t - 1));
export const across = (t: number, width: number) => rim + t * (width - 2 * rim);

type Bead = { el: HTMLElement; y: number; x: number; v: number; goal: number };

export class Fader {
  open = false;
  private beads = new Map<string, Bead>();
  // The string between two beads has a weight of its own, and swings after them.
  private slack: { x: number; v: number }[] = [];
  private rope?: HTMLCanvasElement;
  /** How wide the string swings: the row, or on a phone the part of it already played. */
  width = 0;
  private height = 0;
  private raf = 0;
  private last = 0;
  private held?: { id: string; pointer: number; from: number; x: number; was: number; moved: boolean };

  constructor(
    private audio: AudioEngine,
    private changed: () => void,
  ) {
    this.hands($("#room"));
  }

  toggle() {
    this.open = !this.open;
    // It opens as a straight string and is drawn to where each one stands.
    this.beads.clear();
    this.slack = [];
    this.changed();
  }

  /** What is drawn anew is found again; everything keeps its place and its motion. */
  bind() {
    const box = $("#tracks");
    if (!box) return;
    // Another channel is only looked at, or no one else is here: it waits.
    const key = $("[data-do=mix]", box);
    box.classList.toggle("mixing", this.open && !!key);
    key?.setAttribute("aria-pressed", String(this.open));
    if (!this.open || !key) return;
    this.rope = $<HTMLCanvasElement>(".rope", box);
    const top = this.rope.getBoundingClientRect(),
      next = new Map<string, Bead>();
    this.width = top.width;
    this.height = top.height;
    for (const el of all("[data-fade]", box)) {
      const id = el.dataset.fade!,
        was = this.beads.get(id),
        r = el.parentElement!.getBoundingClientRect();
      next.set(id, {
        x: 0.5,
        v: 0,
        ...was,
        el,
        y: r.top + r.height / 2 - top.top,
        goal: this.held?.id === id && was ? was.goal : place(this.audio.loud(id)),
      });
      this.say(id, el);
    }
    this.beads = next;
    if (this.held && !next.has(this.held.id)) this.held = undefined;
    const r = devicePixelRatio,
      w = Math.round(this.width * r),
      h = Math.round(this.height * r);
    if (this.rope.width !== w || this.rope.height !== h) [this.rope.width, this.rope.height] = [w, h];
    if (!this.raf) {
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.frame);
    }
  }

  private say(id: string, el: HTMLElement) {
    const now = Math.round(this.audio.loud(id)),
      text = now ? String(now) : "静音";
    const label = $("b", el);
    if (label.textContent !== text) label.textContent = text;
    el.setAttribute("aria-valuenow", String(now));
    el.setAttribute("aria-valuetext", now ? now + "%" : text);
  }

  private set(id: string, t: number) {
    const bead = this.beads.get(id)!;
    // The middle holds lightly.
    bead.goal = Math.abs(t - 0.5) < 0.022 ? 0.5 : t;
    this.audio.pull(id, volumeAt(bead.goal));
    this.say(id, bead.el);
    this.bind();
  }

  private hands(room: HTMLElement) {
    const lane = (e: Event) => {
      const el = this.open && (e.target as Element).closest<HTMLElement>(".lane");
      return el ? $("[data-fade]", el) : null;
    };
    room.addEventListener("pointerdown", (e) => {
      const el = lane(e);
      if (!el || e.button || !e.isPrimary) return;
      const id = el.dataset.fade!,
        bead = this.beads.get(id);
      if (!bead) return;
      el.setPointerCapture(e.pointerId);
      this.held = { id, pointer: e.pointerId, from: bead.goal, x: e.clientX, was: this.audio.get(id).volume, moved: false };
      this.bind();
    });
    room.addEventListener("pointermove", (e) => {
      const h = this.held;
      if (!h || h.pointer !== e.pointerId) return;
      const dx = e.clientX - h.x;
      if (!h.moved) {
        if (Math.abs(dx) < 3) return;
        h.moved = true;
      }
      const first = this.audio.stand(h.id);
      this.set(h.id, Math.max(0, Math.min(1, h.from + dx / (this.width - 2 * rim))));
      // Its row is itself again.
      if (typeof first !== typeof this.audio.stand(h.id)) this.changed();
    });
    const up = (e: PointerEvent) => {
      const h = this.held;
      if (!h || h.pointer !== e.pointerId) return;
      this.held = undefined;
      this.bind();
      if (!h.moved) return;
      // Drawn all the way down is muted: what it was comes back when it is undone.
      if (!this.audio.loud(h.id)) {
        this.audio.mark(h.id);
        this.audio.set(h.id, { volume: h.was || 100, hush: true });
      }
      this.changed();
    };
    room.addEventListener("pointerup", up);
    room.addEventListener("pointercancel", up);
    const middle = (id: string, volume: number) => {
      this.audio.pull(id, volume);
      this.changed();
    };
    room.addEventListener("dblclick", (e) => {
      const el = lane(e);
      if (el) middle(el.dataset.fade!, 100);
    });
    room.addEventListener("keydown", (e) => {
      const id = (e.target as HTMLElement).dataset.fade;
      if (!id || e.ctrlKey || e.metaKey || e.altKey) return;
      const step = { ArrowLeft: -5, ArrowRight: 5, PageDown: -25, PageUp: 25, Home: -200, End: 200 }[e.key];
      if (!step) return;
      e.preventDefault();
      middle(id, Math.max(0, Math.min(200, Math.round(this.audio.loud(id)) + step)));
    });
  }

  private frame = (now: number) => {
    this.raf = 0;
    if (!this.open || !this.rope?.isConnected) return;
    const dt = Math.min(0.032, (now - this.last) / 1000),
      still = reduced();
    this.last = now;
    let moving = false;
    const pull = (o: { x: number; v: number }, goal: number, k: number, c: number) => {
      if (still || (Math.abs(goal - o.x) < 0.0004 && Math.abs(o.v) < 0.004)) {
        o.x = goal;
        o.v = 0;
        return;
      }
      moving = true;
      // Small steps, or a slow frame would throw it.
      for (let i = 0; i < 4; i++) {
        o.v += ((goal - o.x) * k - o.v * c) * (dt / 4);
        o.x += o.v * (dt / 4);
      }
    };
    const beads = [...this.beads.values()];
    for (const [id, b] of this.beads) {
      if (this.held?.id === id && this.held.moved) {
        // Under the hand there is no lag; let go, it has the hand's speed no more.
        b.x = b.goal;
        b.v = 0;
      } else pull(b, b.goal, 320, 25);
      const x = Math.max(0, Math.min(1, b.x));
      b.el.style.transform = `translateX(${across(x, this.width) - rim}px)`;
      // Its number stands outside the string, where there is room for it.
      const px = across(b.goal, this.width);
      b.el.classList.toggle("far", b.goal < 0.5 ? px > 40 : px > this.width - 40);
      b.el.classList.toggle("held", this.held?.id === id);
    }
    const ends = [0.5, ...beads.map((b) => b.x), 0.5];
    this.slack.length = Math.min(this.slack.length, ends.length - 1);
    for (let i = 0; i < ends.length - 1; i++) {
      const middle = (ends[i] + ends[i + 1]) / 2;
      pull((this.slack[i] ??= { x: middle, v: 0 }), middle, 420, 15);
    }
    this.paint(beads, ends);
    if (moving || this.held) this.raf = requestAnimationFrame(this.frame);
  };

  private paint(beads: Bead[], ends: number[]) {
    const c = this.rope!,
      g = c.getContext("2d")!,
      r = devicePixelRatio,
      s = getComputedStyle(c),
      color = (name: string) => s.getPropertyValue(name),
      at = (t: number) => across(t, this.width);
    const ys = [0, ...beads.map((b) => b.y), this.height],
      mid = at(0.5);
    g.setTransform(r, 0, 0, r, 0, 0);
    g.clearRect(0, 0, this.width, this.height);
    const line = new Path2D();
    line.moveTo(at(ends[0]), 0);
    for (let i = 0; i < ends.length - 1; i++) {
      const [x0, x1, y0, y1] = [at(ends[i]), at(ends[i + 1]), ys[i], ys[i + 1]],
        h = (y1 - y0) / 2,
        m = at(this.slack[i].x),
        // Upright at each bead, as steep as it needs to be between them.
        lean = ((x1 - x0) * 1.5) / (y1 - y0 || 1);
      line.bezierCurveTo(x0, y0 + h / 3, m - (lean * h) / 3, y0 + (h * 2) / 3, m, y0 + h);
      line.bezierCurveTo(m + (lean * h) / 3, y0 + h + h / 3, x1, y1 - h / 3, x1, y1);
    }
    const body = new Path2D(line);
    body.lineTo(mid, this.height);
    body.lineTo(mid, 0);
    g.fillStyle = color("--ink");
    g.globalAlpha = 0.06;
    g.fill(body);
    g.globalAlpha = 1;
    g.strokeStyle = color("--ink-4");
    g.lineWidth = 1;
    g.setLineDash([2, 4]);
    g.beginPath();
    g.moveTo(mid, 0);
    g.lineTo(mid, this.height);
    g.stroke();
    g.setLineDash([]);
    g.strokeStyle = color("--ink-2");
    g.lineWidth = 2;
    g.lineJoin = "round";
    g.stroke(line);
    // It passes behind the beads.
    g.globalCompositeOperation = "destination-out";
    g.globalAlpha = 1;
    g.beginPath();
    for (const b of beads) {
      g.moveTo(at(b.x) + rim, b.y);
      g.arc(at(b.x), b.y, rim, 0, 7);
    }
    g.fill();
    g.globalCompositeOperation = "source-over";
  }
}
