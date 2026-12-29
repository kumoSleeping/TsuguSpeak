import type { api as endpoints, Log } from "./api";
import type { Model } from "./model";

export class History {
  private requests = new Map<string, symbol>();

  constructor(
    private m: Model,
    private api: typeof endpoints,
    private changed: () => void,
    private fail: (error: unknown) => void,
  ) {}

  // Keep permitted rows visible while fetching any events missed during a restart.
  reset(logs: Record<string, Log[]>) {
    this.requests.clear();
    this.m.born.clear();
    this.m.data.logs = logs;
    this.prune();
  }

  private readable(id: string) {
    const channel = this.m.channel(id);
    return !!channel && (!channel.locked || this.m.me.channel_id === id);
  }

  prune() {
    for (const id of new Set([...this.requests.keys(), ...Object.keys(this.m.data.logs)])) {
      if (this.readable(id)) continue;
      delete this.m.data.logs[id];
      this.requests.delete(id);
    }
  }

  append(item: Log) {
    if (
      !this.readable(item.channel_id) ||
      (!this.requests.has(item.channel_id) && this.m.me.channel_id !== item.channel_id)
    )
      return;
    const list = this.m.data.logs[item.channel_id] ?? [];
    const fresh = !list.some((x) => x.id === item.id) && (!list.length || item.id > list[list.length - 1].id);
    this.m.append(item);
    if (item.channel_id === this.m.view) {
      if (fresh && !this.m.page) this.m.born.add(item.id);
      this.changed();
    }
  }

  remove(channel: string, id: number) {
    const logs = this.m.data.logs[channel];
    const at = logs?.findIndex((item) => item.id === id) ?? -1;
    if (at < 0) return;
    logs.splice(at, 1);
    if (channel === this.m.view) this.changed();
  }

  load(id: string) {
    const m = this.m;
    if (!id || !this.readable(id) || this.requests.has(id)) return;
    const request = Symbol();
    this.requests.set(id, request);
    void this.api
      .logs(id)
      .then(({ channel_id, logs }) => {
        if (channel_id !== id || this.requests.get(id) !== request || !this.readable(id)) return;
        // A message may arrive over the socket before the HTTP response.
        const live = m.data.logs[id] ?? [];
        const byID = new Map((logs ?? []).map((item) => [item.id, item]));
        for (const item of live) byID.set(item.id, item);
        const merged = [...byID.values()].sort((a, b) => a.id - b.id).slice(-200);
        m.data.logs[id] = merged;
        if (id === m.view) this.changed();
      })
      .catch((err) => {
        if (this.requests.get(id) !== request) return;
        this.requests.delete(id);
        if (id === m.view) this.fail(err);
      });
  }
}
