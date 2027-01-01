import {
  can,
  type Snapshot,
  type Channel,
  type Member,
  type Log,
  type Controls,
  type UpdateState,
  type Account,
  type Requests,
  type SoundPack,
} from "./api";
import type { Network } from "./network";

const keptKey = "tsuguspeak.page";

export class Model {
  media: "idle" | "connecting" | "live" | "recovering" | "failed" | "disabled" | "other" = "idle";
  micStarting = false;
  network?: Network;
  blocked = false;
  data!: Snapshot;
  queue?: Requests;
  accounts: Account[] = [];
  directoryError = false;
  /** The login link last issued on the members page, under the row it was asked from. */
  link?: { at: string; url: string };
  bindings = new Map<string, string>();
  opened = new Set(["apply"]);
  initialBuild = "";
  update?: UpdateState;
  updatePending = false;
  updateError = "";
  packs: SoundPack[] = [];
  packing = false;

  get updateAction() {
    if (this.initialBuild && this.data?.build_id && this.data.build_id !== this.initialBuild) return "reload";
    if (this.update?.available && can(this.user, "admin")) return "updates";
    return "";
  }

  get updateBusy() {
    const phase = this.update?.phase;
    return this.updatePending || phase === "checking" || phase === "downloading" || phase === "restarting";
  }

  // What this tab showed when it was reloaded, drawn again in its first frame: who and where, never
  // more than the tab itself had. Gone with the tab.
  inside = false;
  save(inside: boolean) {
    const { data, view, home, page, route, ms, controls, queue, accounts, update } = this;
    if (!data) return;
    const kept = {
      data: { ...data, logs: { [view]: this.logs } },
      ...{ inside, view, home, page, route, ms, queue, accounts, update },
      controls: { ...controls, temp: false },
      folded: [...this.folded],
      opened: [...this.opened],
      drafts: [...this.drafts],
    };
    try {
      sessionStorage.setItem(keptKey, JSON.stringify(kept));
    } catch {}
  }
  restore() {
    try {
      const raw = sessionStorage.getItem(keptKey);
      sessionStorage.removeItem(keptKey);
      if (!raw) return false;
      const { folded, opened, drafts, ...rest } = JSON.parse(raw);
      Object.assign(this, rest, {
        folded: new Set(folded),
        opened: new Set(opened),
        drafts: new Map(drafts),
      });
      return true;
    } catch {
      return false;
    }
  }

  view = "";
  // Nothing open: the server itself.
  home = false;
  page = "";
  route = "";
  ms: number | null = null;
  wsLost = false;
  folded = new Set<string>();
  drafts = new Map<string, string>();
  born = new Set<number>();
  ptt = false;
  controls: Controls = { mic: true, snd: true, temp: false };

  get user() {
    return this.data.me;
  }
  get settings() {
    return this.data.settings;
  }
  get members() {
    return this.data.members;
  }
  member(id: string) {
    return this.members.find((m) => m.id === id);
  }
  get me(): Member {
    const server = this.member(this.user.id);
    const ownLost =
      Boolean(server?.channel_id) &&
      (this.wsLost || (this.media !== "other" && (this.media === "recovering" || this.media === "failed")));
    return {
      channel_id: "",
      away: false,
      route_id: "",
      ms: 0,
      mic: false,
      snd: false,
      temp: false,
      ...this.user,
      ...server,
      ...(this.media === "other" ? {} : this.controls),
      reconnecting: Boolean(server?.reconnecting || ownLost),
    };
  }
  get channels() {
    return this.data.channels.filter((c) => c.type === 3 && (can(this.user, "member") || can(this.user, "see", c.id)));
  }
  channel(id: string) {
    return this.channels.find((c) => c.id === id);
  }
  get room() {
    return this.channel(this.me.channel_id);
  }
  get selected() {
    return this.channel(this.view);
  }
  get joined() {
    return !!this.view && this.me.channel_id === this.view;
  }
  participants(id: string) {
    return this.members.filter((m) => m.channel_id === id).map((p) => (p.id === this.user.id ? this.me : p));
  }
  get logs() {
    return this.data.logs[this.view] ?? [];
  }
  /** Whether what was said names this one. */
  named(item: Log) {
    const { id, name } = this.user;
    if (item.kind !== "chat" || item.user_id === id) return false;
    // "@Rio" is no call to Ri: the first there that the words begin with is the one named, as drawn.
    const all = this.members.map((p) => p.name).sort((a, b) => b.length - a.length);
    return item.text
      .split("@")
      .slice(1)
      .some((said) => all.find((n) => said.startsWith(n)) === name);
  }
  append(item: Log) {
    const list = (this.data.logs[item.channel_id] ??= []);
    if (list.some((m) => m.id === item.id)) return;
    list.push(item);
    if (list.length > 200) list.shift();
  }
  routeFor(c: Channel) {
    const id = this.route || (c.id === this.me.channel_id && this.me.route_id) || c.route_id;
    return (
      this.settings.routes.find((r) => r.enabled && r.id === id) ??
      this.settings.routes.find((r) => r.enabled && r.id === this.settings.default_route_id)
    );
  }
  bitrate(c: Channel) {
    return Math.min(c.bitrate_kbps || 48, this.settings.bitrate_cap_kbps || 48);
  }
}
