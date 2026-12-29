type Mix = { volume: number; hush: boolean };
// Same-origin storage isolates servers. Keep only the latest local overrides.
const key = "tsuguspeak.mix";
const limit = 128;

export class MemberMix {
  private entries = new Map<string, Mix>();

  constructor() {
    try {
      const entries: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (Array.isArray(entries)) {
        for (const row of entries.slice(-limit)) {
          if (!Array.isArray(row)) continue;
          const [id, volume, hush] = row;
          if (typeof id === "string" && Number.isFinite(volume) && typeof hush === "boolean")
            this.put(id, volume, hush);
        }
      }
    } catch {
      // Storage is optional in private browsing.
    }
  }

  get(id: string): Mix {
    return this.entries.get(id) ?? { volume: 100, hush: false };
  }

  private put(id: string, volume: number, hush: boolean) {
    this.entries.delete(id);
    volume = Math.max(0, Math.min(200, volume));
    if (volume !== 100 || hush) this.entries.set(id, { volume, hush });
    if (this.entries.size > limit) this.entries.delete(this.entries.keys().next().value!);
  }

  set(id: string, change: Partial<Mix>) {
    const { volume, hush } = { ...this.get(id), ...change };
    this.put(id, volume, hush);
    try {
      if (!this.entries.size) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(Array.from(this.entries, ([id, m]) => [id, m.volume, m.hush])));
    } catch {
      // Keep the in-memory mix if the quota was reached.
    }
  }
}

export const duckLevel = 0.15;
const clampFactor = (v: number) => (v < 0.025 ? 0 : v > 0.975 ? 1 : v);

export type ScrubSnapshot = {
  start: Map<string, number>;
  focus: Set<string>;
  floor: number;
};

/** Temporary in-call attenuation (0–100% only): never boosts above fixed volume or overwrites storage. */
export class Stands {
  private own = new Map<string, number>();
  private focus = new Set<string>();
  private floor = 1;
  /** Other participants currently in the call: when a focused speaker leaves, others recover. */
  private here = new Set<string>();

  get any() {
    for (const id of this.here) if (this.factor(id) < 1) return true;
    for (const v of this.own.values()) if (v < 1) return true;
    return false;
  }

  /** True when effective temporary factors changed because the call roster changed. */
  meet(ids: string[]) {
    const before = [...ids].map((id) => this.factor(id));
    this.here = new Set(ids);
    if (!ids.length) {
      const had = this.own.size > 0 || this.focus.size > 0 || this.floor < 1;
      this.clear();
      return had;
    }
    for (const id of [...this.own.keys()]) if (!this.here.has(id)) this.own.delete(id);
    this.tidy();
    return ids.some((id, i) => this.factor(id) !== before[i]);
  }

  clear() {
    this.own.clear();
    this.focus.clear();
    this.floor = 1;
  }

  over(id: string, volume: number) {
    return volume * this.factor(id);
  }

  factor(id: string) {
    if (this.own.has(id)) return this.own.get(id)!;
    if (this.focus.size > 0 && this.floor < 1 && !this.focus.has(id)) return this.floor;
    return 1;
  }

  /** Single-click toggle between 15% and 100% for one teammate. */
  toggleOne(id: string) {
    if (this.factor(id) < 1) {
      if (this.focus.size > 0 && this.floor < 1) {
        this.own.delete(id);
        this.focus.add(id);
      } else this.own.delete(id);
    } else {
      if (this.focus.has(id)) {
        this.focus.delete(id);
        if (!this.focus.size && this.floor < 1) {
          for (const p of this.here) if (p !== id && !this.own.has(p)) this.own.set(p, this.floor);
          this.floor = 1;
        }
      }
      this.own.set(id, duckLevel);
    }
    this.tidy();
  }

  /** Right-click / long-press: keep this teammate (and any already focused) at 100%, duck others to 15%. */
  toggleFocus(id: string) {
    if (this.focus.has(id) && this.floor < 1) {
      this.focus.delete(id);
      if (!this.focus.size) this.floor = 1;
    } else if (this.focus.size > 0 && this.floor < 1) {
      this.own.delete(id);
      this.focus.add(id);
    } else {
      for (const [p, v] of [...this.own]) if (p !== id && v > duckLevel) this.own.delete(p);
      this.own.delete(id);
      this.focus.clear();
      this.focus.add(id);
      this.floor = duckLevel;
    }
    this.tidy();
  }

  setOne(id: string, value: number) {
    const f = clampFactor(value);
    if (f >= 1) {
      if (this.focus.size > 0 && this.floor < 1) {
        this.own.delete(id);
        this.focus.add(id);
      } else this.own.delete(id);
    } else {
      if (this.focus.has(id)) {
        this.focus.delete(id);
        if (!this.focus.size && this.floor < 1) {
          for (const p of this.here) if (p !== id && !this.own.has(p)) this.own.set(p, this.floor);
          this.floor = 1;
        }
      }
      this.own.set(id, f);
    }
    this.tidy();
  }

  snapshot(ids?: string[]): ScrubSnapshot {
    const list = ids?.length ? ids : [...this.here];
    for (const id of list) this.here.add(id);
    return {
      start: new Map(list.map((id) => [id, this.factor(id)])),
      focus: new Set(this.focus),
      floor: this.floor,
    };
  }

  /** Left drag lowers only targetId; right drag raises targetId to 100%, then pushes everyone else down. */
  scrub(snap: ScrubSnapshot, targetId: string, delta: number) {
    const s0 = snap.start.get(targetId) ?? 1;
    this.own.clear();
    this.focus = new Set(snap.focus);
    this.floor = snap.floor;
    for (const [id, v] of snap.start) {
      const base = this.focus.size > 0 && this.floor < 1 && !this.focus.has(id) ? this.floor : 1;
      if (v !== base) this.own.set(id, v);
    }
    if (delta <= 0) {
      this.setOne(targetId, s0 + delta);
      return;
    }
    const need = 1 - s0;
    if (delta <= need) {
      this.setOne(targetId, s0 + delta);
      return;
    }
    const push = delta - need;
    this.own.delete(targetId);
    this.focus.clear();
    this.focus.add(targetId);
    this.floor = clampFactor(1 - push);
    for (const [id, v] of snap.start) {
      if (id === targetId) continue;
      const next = clampFactor(v - push);
      if (next !== this.floor) this.own.set(id, next);
      else this.own.delete(id);
    }
    this.tidy();
  }

  private tidy() {
    for (const id of [...this.focus]) if (!this.here.has(id)) this.focus.delete(id);
    if (!this.focus.size) this.floor = 1;
    if (this.floor >= 1) {
      this.floor = 1;
      this.focus.clear();
      for (const [id, v] of [...this.own]) if (v >= 1) this.own.delete(id);
    }
    if (this.here.size > 0 && [...this.here].every((id) => this.factor(id) >= 1)) {
      this.clear();
    }
  }
}
