import { can, Fault, type api as endpoints, type Member, type Controls, type Ticket } from "./api";
import { AudioEngine } from "./audio";
import { dismiss, notice } from "./ui";
import type { Model } from "./model";

type Actions = {
  look: (id: string) => void;
  fail: (error: unknown) => void;
  update: () => void;
  password: (id: string, wrong: boolean) => void;
  close: () => void;
};

export class Voice {
  readonly audio: AudioEngine;
  private muteQueue = Promise.resolve();
  private change = 0;
  private current = "";
  private retry = 0;
  private retries = 0;
  private restore = false;
  private pending = false;
  private rate = 0;
  private previous?: Controls;

  constructor(
    private m: Model,
    private api: typeof endpoints,
    private actions: Actions,
  ) {
    this.audio = new AudioEngine(
      notice,
      () => this.set({ mic: false, temp: false }),
      () => this.recover(),
    );
  }

  private set(update: Partial<Controls>) {
    const m = this.m;
    const next = (m.controls = { ...m.controls, ...update });
    if (!can(m.me, "talk") || !next.snd) next.mic = next.temp = false;
    this.audio.controls(next);
    this.actions.update();
    if (!m.room) return;
    // Close locally on release even if the temporary unmute is still in flight.
    this.muteQueue = this.muteQueue.then(() => this.api.mute(next)).catch(this.actions.fail);
  }

  mic() {
    const m = this.m;
    if (!m.room || m.controls.temp) return;
    if (!can(m.me, "talk")) return notice("已禁言");
    this.set({ mic: !m.controls.mic, snd: true });
  }

  sound() {
    const m = this.m;
    if (!m.room || m.controls.temp) return;
    if (m.controls.snd) {
      this.restore = m.controls.mic;
      this.set({ snd: false, mic: false });
    } else this.set({ snd: true, mic: this.restore });
  }

  temporary(on: boolean) {
    const m = this.m;
    if (on) {
      if (!m.room || !can(m.me, "talk")) return;
      this.previous = m.controls;
      this.set({ temp: true, mic: true, snd: true });
    } else if (this.previous) {
      this.set({ ...this.previous, mic: false, temp: false });
      this.previous = undefined;
    }
  }

  ptt(enabled: boolean) {
    this.m.ptt = enabled;
    this.set({ mic: !enabled && this.m.controls.snd, temp: false });
  }

  stop() {
    clearTimeout(this.retry);
    this.current = "";
    this.audio.stop();
  }

  // Only the server can restore a slot after a reload or a media disconnect.
  sync(snapshot = false) {
    const m = this.m,
      me = m.member(m.user.id);
    if (!me) return;
    if (me.gagged && m.controls.mic) this.set({ mic: false, temp: false });
    if (this.current && me.channel_id !== this.current) this.stop();
    if (!me.channel_id || this.pending) return;
    if (!this.current && snapshot) {
      m.controls = { mic: me.mic && !me.temp && !m.ptt, snd: me.snd, temp: false };
      if (me.temp) this.set({ mic: false, temp: false });
      this.actions.look(me.channel_id);
      void this.refresh();
    } else if (m.room && this.current && m.bitrate(m.room) !== this.rate) {
      void this.refresh();
    }
  }

  private recover() {
    if (!this.current || this.retries >= 3) return;
    clearTimeout(this.retry);
    this.retry = window.setTimeout(() => void this.refresh(), 1000 * 2 ** this.retries++);
  }

  private async refresh() {
    if (this.pending || !this.m.room) return;
    const id = this.m.room.id,
      revision = ++this.change;
    this.pending = true;
    try {
      const ticket = await this.api.refresh();
      if (revision === this.change && this.m.room?.id === id && ticket.channel.id === id) this.start(ticket);
    } catch (e) {
      if (revision === this.change) {
        this.stop();
        this.actions.fail(e);
      }
    } finally {
      if (revision === this.change) this.pending = false;
    }
  }

  private start(ticket: Ticket) {
    clearTimeout(this.retry);
    this.current = ticket.channel.id;
    this.rate = ticket.effective_kbps;
    this.audio.controls(this.m.controls);
    void this.audio.connect(ticket, this.m.user.id);
  }

  async join(id: string, password = "", route = "", forced = false) {
    const m = this.m,
      c = m.channel(id);
    if (!c || !can(m.user, "see", id)) return;
    if (m.room?.id === id && !forced && !route && this.current === id) return this.actions.look(id);
    if (this.pending && !forced) return;
    const revision = ++this.change;
    this.pending = true;
    const line = route || m.routeFor(c)?.id || "";
    try {
      const ticket = await this.api.join(id, password, line);
      if (revision !== this.change) return;
      dismiss();
      this.stop();
      this.retries = 0;
      if (route) m.route = route;
      let member = m.member(m.user.id);
      if (!member) {
        member = m.me;
        m.members.push(member);
      }
      member.channel_id = id;
      member.route_id = line;
      if (m.controls.temp || m.ptt || c.afk || !can(m.me, "talk")) this.set({ mic: false, temp: false });
      this.previous = undefined;
      this.actions.look(id);
      this.start(ticket);
    } catch (e) {
      if (revision !== this.change) return;
      if (e instanceof Fault && e.code === "wrong_password") {
        if (m.view !== id) this.actions.look(id);
        this.actions.password(id, !!password);
        if (!password) return;
      }
      this.actions.fail(e);
    } finally {
      if (revision === this.change) this.pending = false;
    }
  }

  move(id: string, to: string) {
    const m = this.m,
      c = m.channel(to);
    if (!c || m.member(id)?.channel_id === to) return;
    if (id === m.user.id) return void this.join(to);
    if (!can(m.user, c.locked ? "admin" : "member")) return notice("无权移动到该频道");
    void this.api.move(id, to).catch(this.actions.fail);
  }

  leave(forced = false) {
    this.change++;
    this.pending = false;
    this.stop();
    const m = this.m,
      me: Member | undefined = m.member(m.user.id);
    if (me) me.channel_id = "";
    if (m.controls.temp) m.controls = { mic: false, snd: true, temp: false };
    this.previous = undefined;
    this.actions.close();
    if (!forced) void this.api.leave().catch(this.actions.fail);
  }
}
