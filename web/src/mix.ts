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
