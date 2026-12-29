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

/** For the moment, over what each one is set to: turned down, listened to, or drawn by hand. */
export type Stand = "low" | "solo" | number;
const low = 0.25,
  // Under the one listened to the rest stay audible.
  under = 0.2,
  // +2 dB; above 100 the limiter is in the way of anything too loud.
  over = 10 ** (2 / 20);

export class Stands {
  private marks = new Map<string, Stand>();
  /** Who is in the call: one listened to who left holds no one down. */
  private here = new Set<string>();

  get any() {
    return this.marks.size > 0;
  }
  of(id: string) {
    return this.marks.get(id);
  }
  /** True when the call is not the same as before. */
  meet(ids: string[]) {
    const same = ids.length === this.here.size && ids.every((id) => this.here.has(id));
    this.here = new Set(ids);
    if (!ids.length) this.marks.clear();
    return !same;
  }
  mark(id: string, stand?: Stand) {
    if (stand === undefined) this.marks.delete(id);
    else this.marks.set(id, stand);
  }
  clear() {
    this.marks.clear();
  }
  /** What one set to this is played at. */
  over(id: string, volume: number) {
    const stand = this.marks.get(id);
    return typeof stand === "number" ? stand : volume * this.factor(id);
  }
  factor(id: string) {
    const stand = this.marks.get(id);
    if (stand === "low") return low;
    if (stand === "solo") return over;
    if (stand !== undefined) return 1;
    for (const [who, s] of this.marks) if (s === "solo" && this.here.has(who)) return under;
    return 1;
  }
}
