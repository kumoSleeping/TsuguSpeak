import type { api as endpoints, Log } from "./api";
import type { Model } from "./model";
import { recent, save } from "./device/chats";
import { prune } from "./device/state";

type Request = { ready: boolean; loading?: Promise<void>; added: Map<number, Log>; removed: Set<number> };

export class History {
  private requests = new Map<string, Request>();
  private rooms = "";

  constructor(
    private m: Model,
    private api: typeof endpoints,
    private changed: () => void,
    private fail: (error: unknown) => void,
  ) {}

  reset(logs: Record<string, Log[]>) {
    this.requests.clear();
    this.m.born.clear();
    this.m.data.logs = logs;
    this.prune();
  }

  private readable(id: string) {
    const channel = this.m.data && this.m.channel(id);
    return !!channel && (!channel.locked || this.m.me.channel_id === id);
  }

  prune() {
    for (const id of new Set([...this.requests.keys(), ...Object.keys(this.m.data.logs)])) {
      if (this.readable(id)) continue;
      delete this.m.data.logs[id];
      this.requests.delete(id);
    }
    const visible = this.m.channels.filter((c) => c.type === 3 && !c.locked).map((c) => c.id);
    const key = JSON.stringify(visible);
    if (key !== this.rooms) {
      this.rooms = key;
      prune((e) => !!e.room && !visible.includes(e.room), "image");
    }
  }

  // A restored page is a preview. Authorize private media only after the
  // current server has confirmed the message is still present.
  async picture(path: string) {
    const room = path.split("/")[4];
    const pending = this.requests.get(room);
    if (!pending || !this.readable(room) || this.m.channel(room)?.locked) return;
    if (!pending.ready) await pending.loading;
    if (!pending.ready || this.requests.get(room) !== pending || !this.readable(room) || this.m.channel(room)?.locked) return;
    const src = path.replace(/\/thumb$/, "");
    const log = this.m.data.logs[room]?.find((item) => item.image_url === src);
    return log && { room, log: log.id };
  }

  private keep(id: string) {
    if (this.readable(id) && !this.m.channel(id)?.locked)
      void save(id, this.m.data.logs[id] ?? []).catch(() => {});
  }

  append(item: Log) {
    const id = item.channel_id, request = this.requests.get(id);
    if (!this.readable(id) || (!request && this.m.me.channel_id !== id)) return;
    if (request && !request.ready) request.added.set(item.id, item);
    const list = this.m.data.logs[id] ?? [];
    const fresh = !list.some((x) => x.id === item.id) && (!list.length || item.id > list[list.length - 1].id);
    this.m.append(item);
    if (fresh && request?.ready) this.keep(id);
    if (id === this.m.view) {
      if (fresh && !this.m.page) this.m.born.add(item.id);
      this.changed();
    }
  }

  remove(channel: string, id: number) {
    const request = this.requests.get(channel);
    if (request && !request.ready) request.removed.add(id);
    const logs = this.m.data.logs[channel];
    const at = logs?.findIndex((item) => item.id === id) ?? -1;
    prune((e) => e.room === channel && (e.log === id || e.cat === "chat"), "image");
    if (at < 0) return;
    logs.splice(at, 1);
    if (request?.ready) this.keep(channel);
    if (channel === this.m.view) this.changed();
  }

  load(id: string) {
    const m = this.m;
    if (!id || !this.readable(id) || this.requests.has(id)) return;
    const request: Request = { ready: false, added: new Map(), removed: new Set() };
    this.requests.set(id, request);
    const current = () => this.requests.get(id) === request && this.readable(id);
    // Only socket events received during this fetch can override its result.
    // A cached row absent from the server page may have been withdrawn.
    const show = (rows: Log[]) => {
      const byID = new Map(rows.map((item) => [item.id, item]));
      for (const [key, item] of request.added) byID.set(key, item);
      for (const key of request.removed) byID.delete(key);
      m.data.logs[id] = [...byID.values()].sort((a, b) => a.id - b.id).slice(-200);
      if (id === m.view) this.changed();
    };
    if (!m.channel(id)?.locked && !m.data.logs[id]?.length)
      void recent(id).then((rows) => {
        if (rows && !request.ready && current() && !m.channel(id)?.locked) show(rows);
      }).catch(() => {});
    request.loading = this.api.logs(id).then(({ channel_id, logs }) => {
      if (channel_id !== id || !current()) return;
      show(logs ?? []);
      request.ready = true;
      request.added.clear();
      request.removed.clear();
      const kept = new Set(m.data.logs[id].map((row) => row.id));
      prune((e) => e.room === id && e.cat === "image" && !kept.has(e.log!));
      this.keep(id);
    }).catch((err) => {
      if (!current()) return;
      this.requests.delete(id);
      if (id === m.view) this.fail(err);
    });
  }
}
