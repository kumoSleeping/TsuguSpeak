import { can, Fault, type api as endpoints, type Controls, type Ticket } from "./api";
import { AudioEngine } from "./audio";
import { CallLease } from "./lease";
import { dismiss, notice, pref } from "./ui";
import type { Model } from "./model";

type Actions = {
  look: (id: string) => void;
  fail: (error: unknown) => void;
  update: () => void;
  network: () => void;
  devices: (list: MediaDeviceInfo[]) => void;
  password: (id: string, wrong: boolean) => void;
  close: () => void;
};

const resumeKey = "tsuguspeak.voice.resume";

export class Voice {
  readonly audio: AudioEngine;
  private lease!: CallLease;
  private muteQueue = Promise.resolve();
  private revision = 0;
  private slot = "";
  private restoredSlot = "";
  private retry = 0;
  private retries = 0;
  private restore = false;
  // Switches the event stream has not caught up with, oldest first.
  private moving: string[] = [];
  private joining = false;
  private queued?: [string, string, string, boolean];
  private claiming = false;
  private opened = false;
  private takingOver = false;
  private hadLive = false;
  private lostCued = false;
  private previous?: Controls;

  constructor(
    private m: Model,
    private api: typeof endpoints,
    private actions: Actions,
  ) {
    // The saved view includes calls held on other devices. Only the tab
    // that actually held the call may reclaim it after a reload.
    try {
      const owner = sessionStorage.getItem(resumeKey);
      sessionStorage.removeItem(resumeKey);
      if (m.data && owner === m.user.id) this.restoredSlot = m.me.channel_id;
    } catch {
      // Without session storage the user can still take the call explicitly.
    }
    window.addEventListener("pagehide", () => {
      if (!this.slot || !this.lease?.held || !m.data || m.me.channel_id !== this.slot) return;
      try {
        sessionStorage.setItem(resumeKey, m.user.id);
      } catch {
        // Storage can be disabled in embedded browsers.
      }
    }, { capture: true });
    window.addEventListener("online", () => {
      if (this.slot && this.lease?.held && (m.media === "recovering" || m.media === "failed")) this.reconnect();
    });
    this.audio = new AudioEngine(notice, () => this.set({ mic: false, temp: false }), {
      connected: () => {
        this.takingOver = false;
        clearTimeout(this.retry);
        this.retries = 0;
        const recovered = this.lostCued;
        this.hadLive = true;
        this.lostCued = false;
        if (m.room) this.audio.setBitrate(m.bitrate(m.room));
        this.status("live");
        if (recovered) this.audio.cue("conn_back");
      },
      reconnecting: () => {
        this.markLost();
        this.status("recovering");
      },
      disconnected: (duplicate) => {
        // Two devices can reach the SFU during the same initial handshake.
        // Only an explicit takeover may retry a duplicate, and only once.
        const retry = !duplicate || this.takingOver;
        this.takingOver = false;
        if (retry) {
          this.markLost();
          this.recover();
        } else this.passive();
      },
      network: (stats) => {
        m.network = stats;
        this.actions.network();
      },
      playback: (blocked) => {
        m.blocked = blocked;
        this.actions.update();
      },
      devices: (list) => actions.devices(list),
      micState: (starting) => {
        m.micStarting = starting;
        this.actions.update();
      },
      isolate: () => {
        if (this.joining || this.claiming || (m.room && !this.lease?.held)) return false;
        if (m.room) {
          this.restore = false;
          this.previous = undefined;
          this.set({ mic: false, temp: false });
        }
        return true;
      },
    });
  }

  // The microphone as last left by hand on this device; open until it is first closed.
  private get micWanted() {
    return pref("mic") !== "off";
  }

  private markLost() {
    if (!this.hadLive || this.lostCued) return;
    this.lostCued = true;
    this.audio.cue("conn_lost");
  }

  private status(state: Model["media"]) {
    this.m.media = state;
    this.actions.update();
  }

  private set(update: Partial<Controls>, gesture = false) {
    const m = this.m;
    if (m.room && !this.lease.held) return;
    const next = (m.controls = { ...m.controls, ...update });
    if (this.audio.testing || !can(m.me, "talk") || !next.snd) next.mic = next.temp = false;
    if (gesture && next.snd && m.blocked) void this.audio.resume();
    this.audio.controls(next, gesture && (m.media === "connecting" || m.media === "live"));
    this.actions.update();
    if (!m.room) return;
    // Close locally on release even if the temporary unmute is still in flight.
    this.muteQueue = this.muteQueue
      .then(() => {
        if (this.lease.held && m.room && m.controls === next) return this.api.mute(next);
      })
      .catch(this.actions.fail);
  }

  mic() {
    const m = this.m;
    if (!m.room || m.controls.temp || this.audio.testing) return;
    // On another device: this one press brings the call here, with the microphone open.
    if (m.media === "other") return void this.adopt({ take: true, open: true });
    if (!can(m.me, "talk")) return notice("已禁言");
    const opening = !m.controls.mic;
    const instant = this.audio.hasLiveMic;
    pref("mic", opening ? "on" : "off");
    this.set({ mic: opening, snd: true }, true);
    // Cold captures play mic_on from openMic() the exact instant the track goes live.
    if (!opening) this.audio.cue("mic_off");
    else if (instant) this.audio.cue("mic_on");
  }

  sound() {
    const m = this.m;
    if (!m.room || m.controls.temp || this.audio.testing) return;
    if (m.controls.snd) {
      this.restore = m.controls.mic;
      this.set({ snd: false, mic: false });
    } else this.set({ snd: true, mic: this.restore }, true);
    this.audio.cue(m.controls.snd ? "snd_on" : "snd_off");
  }

  temporary(on: boolean) {
    const m = this.m;
    if (on) {
      if (this.audio.testing || !m.room || !this.lease.held || !can(m.me, "talk")) return;
      this.previous = m.controls;
      this.set({ temp: true, mic: true, snd: true }, true);
      this.audio.cue("ptt_on");
    } else if (this.previous) {
      this.set({ ...this.previous, mic: false, temp: false });
      this.previous = undefined;
      this.audio.cue("ptt_off");
    }
  }

  ptt(enabled: boolean) {
    this.m.ptt = enabled;
    this.set({ mic: !enabled && this.m.controls.snd, temp: false });
  }

  private resetMedia(keepMic = false) {
    this.revision++;
    this.joining = false;
    this.claiming = this.takingOver = false;
    this.hadLive = this.lostCued = false;
    clearTimeout(this.retry);
    this.audio.stop(keepMic);
    if (this.m.controls.temp) this.m.controls = { mic: false, snd: this.previous?.snd ?? true, temp: false };
    this.previous = undefined;
    this.retries = 0;
  }

  stop() {
    this.queued = undefined;
    this.moving = [];
    this.resetMedia();
    this.slot = "";
    this.lease?.release();
    this.m.media = "idle";
  }

  private passive() {
    this.queued = undefined;
    this.resetMedia();
    this.lease.release();
    this.status(this.m.room ? "other" : "idle");
  }

  /**
   * Where the server says this member is. Events come in order, but apart from the replies to
   * requests: whatever precedes the word on a switch was sent before it, and is out of date.
   */
  settle(at: string) {
    if (at === this.moving[0]) this.moving.shift();
    return this.moving.at(-1) ?? at;
  }

  // A membership update does not imply this tab has a media connection.
  sync(snapshot = false) {
    const m = this.m,
      me = m.member(m.user.id);
    if (snapshot) this.moving = [];
    const restoring = snapshot && !!this.restoredSlot && this.restoredSlot === me?.channel_id;
    // Just opened, and the call is on no other device: it goes on here. Later snapshots only follow a
    // lost connection, when the device that has the call may be on its way back too.
    const free = snapshot && !this.opened && !!m.data.call_free;
    if (snapshot) {
      this.restoredSlot = "";
      this.opened = true;
      window.setTimeout(() => this.audio.preload(), 60);
    }
    this.lease ??= new CallLease(m.user.id, () => this.passive());
    if (this.joining) return;
    if (!me?.channel_id) {
      if (this.slot) this.stop();
      return;
    }
    if (this.slot !== me.channel_id) {
      if (this.slot) this.resetMedia(true);
      this.slot = me.channel_id;
      // Presence is account-wide, but Web Locks only coordinate pages in
      // the same browser profile. An idle page must not issue a second ticket.
      const follow = this.lease.held || restoring || free;
      if (!follow) m.media = "other";
      this.actions.look(this.slot);
      if (follow) void this.adopt({ restoring, fresh: free && !restoring });
      return;
    }
    if (!this.lease.held) return;
    if (me.gagged && m.controls.mic) this.set({ mic: false, temp: false });
    else if (snapshot && (me.mic !== m.controls.mic || me.snd !== m.controls.snd || me.temp !== m.controls.temp)) {
      // The local mute key still works while the signaling server is restarting.
      this.set({});
    }
    if (m.room) this.audio.setBitrate(m.bitrate(m.room));
    if (snapshot && (m.media === "recovering" || m.media === "failed")) this.reconnect();
  }

  /** take: from wherever it is; open: with the microphone on; fresh: as it was last left, as when joining. */
  async adopt({ take = false, restoring = false, open = false, fresh = false }) {
    const m = this.m;
    if (!m.room || this.joining || this.claiming) return;
    this.claiming = true;
    const revision = ++this.revision;
    const automatic = !take && !this.lease.held;
    const held = await this.lease.claim(take, restoring);
    if (revision !== this.revision) return;
    if (!held) return this.passive();
    const me = m.member(m.user.id)!;
    const before = m.controls;
    if (open) pref("mic", "on");
    let mic = open || ((fresh ? this.micWanted : me.mic && !me.temp) && me.snd && !m.ptt && !m.room.afk);
    mic &&= can(me, "talk");
    if (mic && automatic) {
      mic = await this.audio.canRestoreMic();
      if (revision !== this.revision) return;
    }
    this.claiming = false;
    this.takingOver = take;
    // Asked for by hand, the microphone may still need its permission: it is waited for.
    if (open) m.media = "connecting";
    if (before === m.controls) this.set({ mic, snd: open || me.snd, temp: false }, open);
    if (open && mic && this.audio.hasLiveMic) this.audio.cue("mic_on");
    this.drainJoin();
    if (!this.joining) this.reconnect();
  }

  private drainJoin() {
    if (!this.queued || this.joining || this.claiming) return;
    const target = this.queued;
    this.queued = undefined;
    void this.join(...target);
  }

  reconnect() {
    if (!this.lease.held || !this.m.room || this.joining) return;
    this.retries = 0;
    clearTimeout(this.retry);
    void this.refresh();
  }

  private recover() {
    if (!this.slot || !this.lease.held) return;
    clearTimeout(this.retry);
    // Keep retrying with capped exponential backoff so brief outages and sleep
    // recover automatically without leaving the call stuck until a manual click.
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(this.retries++, 4));
    this.status("recovering");
    this.retry = window.setTimeout(() => void this.refresh(), delay);
  }

  private async refresh() {
    if (!this.lease.held || !this.slot || this.joining) return;
    const revision = ++this.revision;
    const quiet = this.retries > 0 || this.lostCued;
    this.audio.markConnection("重连");
    this.status(quiet ? "recovering" : "connecting");
    try {
      const ticket = await this.api.refresh(this.slot);
      if (revision !== this.revision) return;
      if (ticket.channel.id !== this.slot) return this.recover();
      this.start(ticket, quiet);
    } catch (e) {
      if (revision !== this.revision) return;
      this.audio.markConnection("连接失败");
      if (e instanceof Fault && e.code === "unauthorized") return this.actions.fail(e);
      if (e instanceof Fault && e.code === "not_joined") return this.leave(true);
      this.recover();
    }
  }

  private start(ticket: Ticket, quiet = false) {
    clearTimeout(this.retry);
    if (!ticket.livekit_url || !ticket.token) {
      this.status("disabled");
      notice("语音服务未开启");
      return;
    }
    this.status(quiet ? "recovering" : "connecting");
    this.audio.controls(this.m.controls);
    void this.audio.connect(ticket, this.m.user.id, quiet);
  }

  async join(id: string, password = "", route = "", forced = false) {
    const m = this.m,
      c = m.channel(id);
    if (!c || !can(m.user, "see", id)) return;
    if (this.joining || this.claiming) {
      this.queued = [id, password, route, forced];
      return;
    }
    if (m.media === "other") {
      if (m.room?.id === id) this.actions.look(id);
      else if (!forced) notice("通话在其他设备，先点麦克风转到这里");
      return;
    }
    if (this.slot === id && !route) {
      this.actions.look(id);
      if (!forced && (m.media === "failed" || m.media === "recovering" || m.media === "disabled")) this.reconnect();
      return;
    }
    // One comes in with the microphone as it was last left. Someone else's move never opens it.
    if (!m.room) m.controls = { ...m.controls, mic: this.micWanted && !forced, temp: false };
    this.joining = true;
    const revision = ++this.revision;
    const line = route || m.routeFor(c)?.id || "";
    const from = this.slot;
    const place = (at: string) => {
      const me = m.member(m.user.id);
      if (me) me.channel_id = at;
      this.actions.look(at);
    };
    let closed = false;
    try {
      const held = await this.lease.claim();
      if (revision !== this.revision) return;
      if (!held) return this.passive();
      // Transfer revokes the old media grant. Leave it first, and show the new
      // place at once, unless admission still needs a password or it appears
      // full. Neither the request nor the next call waits for the old one to close.
      if (
        this.slot &&
        (this.slot === id || ((!c.locked || can(m.user, "admin")) && (!c.max_users || m.participants(id).length < c.max_users)))
      ) {
        clearTimeout(this.retry);
        closed = true;
        void this.audio.stop(true);
        this.status("connecting");
        if (from !== id) this.moving.push(id);
        place(id);
      }
      const ticket = await this.api.join(id, password, line);
      if (revision !== this.revision) return;
      dismiss();
      this.resetMedia(true);
      if (m.me.channel_id !== id) this.moving.push(id);
      this.slot = id;
      if (route) m.route = route;
      let member = m.member(m.user.id);
      if (!member) {
        member = m.me;
        m.members.push(member);
      }
      member.channel_id = id;
      member.route_id = line;
      this.set({ mic: m.controls.mic && !m.ptt && !c.afk, temp: false });
      if (!closed) this.actions.look(id);
      this.start(ticket);
    } catch (e) {
      if (revision !== this.revision) return;
      if (closed) {
        this.moving = this.moving.filter((at) => at !== id);
        if (m.me.channel_id === id) place(from);
      }
      if (!this.slot) this.lease.release();
      else if (!closed && (m.media === "recovering" || m.media === "connecting")) this.recover();
      if (e instanceof Fault && e.code === "wrong_password") {
        if (m.view !== id) this.actions.look(id);
        this.actions.password(id, !!password);
        if (!password) return;
      }
      this.actions.fail(e);
    } finally {
      if (revision === this.revision) {
        this.joining = false;
        if (closed) this.reconnect();
      }
      this.drainJoin();
    }
  }

  move(id: string, to: string) {
    const m = this.m,
      c = m.channel(to);
    if (!c || m.member(id)?.channel_id === to) return;
    if (id === m.user.id) return void this.join(to);
    if (!can(m.user, c.locked ? "admin" : "member")) return notice("没有权限");
    void this.api.move(id, to).catch(this.actions.fail);
  }

  leave(forced = false) {
    if (!forced && !this.lease.held) return;
    this.stop();
    const me = this.m.member(this.m.user.id);
    if (me) me.channel_id = "";
    this.actions.close();
    if (!forced) void this.api.leave().catch(this.actions.fail);
  }
}
