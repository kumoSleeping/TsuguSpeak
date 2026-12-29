import { clock, type api as endpoints } from "./api";

// How loud each one was, a point every tenth of a second, and the same in bars twice as wide on
// every level above: a day and a quarter of a minute are read alike. Peaks only, never a sound.
export const point = 100;
/** Under this nothing was said. */
export const quiet = 15;
const levels = 16,
  wide = 256,
  most = 7000,
  every = 3000,
  // By then what the others said has come to the server.
  late = 6000;

export const moment = () => Date.now() + clock.ahead;
const key = (tile: number, level: number) => tile * 32 + level;

class Peaks {
  private tiles = new Map<number, Uint8Array>();

  raise(cell: number, v: number) {
    for (let level = 0; level < levels; level++) {
      const bar = Math.floor(cell / 2 ** level),
        at = key(Math.floor(bar / wide), level);
      let tile = this.tiles.get(at);
      if (!tile) this.put(at, (tile = new Uint8Array(wide)));
      if (tile[bar % wide] < v) tile[bar % wide] = v;
    }
  }
  put(at: number, tile: Uint8Array) {
    this.tiles.set(at, tile);
    if (this.tiles.size > most) this.tiles.delete(this.tiles.keys().next().value!);
  }
  at(bar: number, level: number) {
    return this.tiles.get(key(Math.floor(bar / wide), level))?.[bar % wide] ?? 0;
  }
}

/** A channel's voices over time: heard by this page, and before that as the server kept them. */
export class Timeline {
  private channel = "";
  private hours = 0;
  private heard = new Map<string, Peaks>();
  private kept = new Map<string, Peaks>();
  private asked = new Map<number, { at: number; state: "busy" | "good" | "bad" }>();
  private sent = 0;
  private last = 0;
  /** This page came to the call. */
  private began = 0;
  /** It has heard every moment from here on. */
  private since = Infinity;

  constructor(private api: Pick<typeof endpoints, "timeline" | "report">) {}

  open(channel: string, hours: number) {
    if (channel !== this.channel) {
      this.heard.clear();
      this.began = moment();
      this.since = Infinity;
      this.sent = 0;
    } else if (hours === this.hours) return;
    this.channel = channel;
    this.hours = hours;
    this.kept.clear();
    this.asked = new Map();
  }

  /** One no longer recorded leaves nothing behind. */
  only(ids: Set<string>) {
    for (const map of [this.heard, this.kept]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
    // Whoever is recorded again is asked for again.
    const next = [...ids].sort().join();
    if (next !== this.ids) this.asked = new Map();
    this.ids = next;
  }
  private ids = "";

  /** The first moment there can be anything to see. */
  get first() {
    return this.hours ? moment() - this.hours * 3_600_000 : this.began;
  }

  /** Called at every sampling, before what is heard in it. */
  tick(now: number, listening: boolean) {
    if (!listening) this.since = Infinity;
    else if (this.since === Infinity || Math.abs(now - this.last) > 1500) this.since = now;
    this.last = now;
  }

  hear(id: string, now: number, v: number) {
    if (v < 4) return;
    let peaks = this.heard.get(id);
    if (!peaks) this.heard.set(id, (peaks = new Peaks()));
    peaks.raise(Math.floor(now / point), Math.min(255, v));
  }

  /** One's own voice goes to the server every few seconds, unless nothing was said. */
  report(id: string, now: number) {
    const end = Math.floor(now / point);
    if (!this.hours || !this.sent || end - this.sent > 50 || end < this.sent) {
      this.sent = end;
      return;
    }
    if ((end - this.sent) * point < every) return;
    const from = this.sent,
      peaks = this.heard.get(id);
    this.sent = end;
    let out = "",
      run = 0,
      said = false;
    for (let cell = from; cell <= end; cell++) {
      const v = cell < end ? (peaks?.at(cell, 0) ?? 0) : quiet;
      if (v < quiet) {
        run++;
        continue;
      }
      if (run) out += "\0" + String.fromCharCode(run);
      run = 0;
      if (cell === end) break;
      out += String.fromCharCode(v);
      said = true;
    }
    // A packet lost on the way leaves three seconds empty, no more.
    if (said) this.api.report(this.channel, from * point, btoa(out)).catch(() => {});
  }

  /** Ask for what of these bars is not known yet; again once what was still to come is there. */
  need(from: number, to: number, level: number, changed: () => void) {
    if (!this.hours) return;
    const now = moment(),
      long = wide * point * 2 ** level,
      asked = this.asked;
    for (let tile = Math.floor(from / wide); tile <= Math.floor(to / wide); tile++) {
      if (tile * long > now || (tile + 1) * long < this.first) continue;
      const at = key(tile, level),
        had = asked.get(at);
      if (had?.state === "busy") continue;
      if (had?.state === "bad" && now - had.at < 15_000) continue;
      if (had?.state === "good") {
        if (had.at - late >= Math.min((tile + 1) * long, this.since) || now - had.at < late) continue;
      }
      const mark = { at: now, state: "busy" as "busy" | "good" | "bad" };
      if (!had && asked.size > 400) asked.delete(asked.keys().next().value!);
      asked.set(at, mark);
      void this.fetch(tile * long, (tile + 1) * long, at, asked)
        .then(
          () => (mark.state = "good"),
          () => (mark.state = "bad"),
        )
        .then(changed);
    }
  }
  private async fetch(from: number, to: number, at: number, asked: object) {
    let next = "";
    do {
      const page = await this.api.timeline(this.channel, from, to, wide, next);
      // Another channel by now, or another retention.
      if (asked !== this.asked) return;
      for (const [id, text] of Object.entries(page.tracks ?? {})) {
        let peaks = this.kept.get(id);
        if (!peaks) this.kept.set(id, (peaks = new Peaks()));
        peaks.put(
          at,
          Uint8Array.from(atob(text), (c) => c.charCodeAt(0)),
        );
      }
      next = page.next ?? "";
    } while (next);
  }

  at(id: string, bar: number, level: number) {
    const here = this.heard.get(id)?.at(bar, level) ?? 0,
      kept = this.kept.get(id);
    if (!kept) return here;
    // Until this level is there, a wider one stands in for it.
    for (let up = 0; up < 6 && level + up < levels; up++) {
      const b = Math.floor(bar / 2 ** up);
      if (this.asked.get(key(Math.floor(b / wide), level + up))?.at === undefined) continue;
      const v = kept.at(b, level + up);
      if (v || this.asked.get(key(Math.floor(b / wide), level + up))!.state === "good") return Math.max(here, v);
    }
    return here;
  }
}
