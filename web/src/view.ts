import { can, records, type api as endpoints, type Channel, type Member } from "./api";
import { conversation } from "./chat";
import { composer, type Compose } from "./compose";
import { icon, type Icon } from "./icon";
import { pipSupported } from "./pip";
import { $, all, app, brand, callStatus, card, draw as html, esc, face, line, phone, pushIn, reduced, tile, toggle } from "./ui";
import { setSplit } from "./gestures";
import { allowedPage, networkDetails, settings } from "./settings";
import { fader, ruler, track, Tracks } from "./tracks";
import type { AudioEngine } from "./audio";
import type { Model } from "./model";

// What sets a channel apart, at its face's corner.
const channelTile = (c: Channel) => {
  const mark: Icon | "" = c.locked ? "lock" : c.afk ? "moon" : "";
  return tile(c, mark && `<span class="mark">${icon(mark, 9)}</span>`);
};
const bad = (text: string) => `<span class="bad">${text}</span>`;
const avatar = (p: Member, mark = false) => {
  const muted = mark && (!p.mic || !p.snd || p.gagged);
  return face(p, muted ? `<span class="bdg">${icon(p.snd ? "mic-off" : "headphone-off", 11)}</span>` : "");
};
const key = (action: string, text: string, i: Icon, off = false, extra = "") =>
  `<button class="key${extra ? " " + extra : ""}" data-do="${action}" aria-label="${text}" aria-pressed="${off}"${extra === "starting" ? ' aria-busy="true"' : ""} title="${text}">${icon(i, 17)}</button>`;

const callAction = (action: string, i: Icon, label: string, hint: string) =>
  `<button class="call-action" data-do="${action}" title="${hint}" aria-label="${label}，${hint}">${icon(i, 14)}<span>${label}</span></button>`;

export class View {
  tracks: Tracks;
  private layout = "";
  private lastLog = "";
  private lastRoom = "";
  private lastTree = "";
  private wasView = "";
  private wasJoined = false;
  private low = true;
  private glideRaf = 0;
  private gliding = false;
  private resized = new ResizeObserver(([{ target }]) => {
    if (this.low) {
      this.stopGlide();
      target.scrollTop = target.scrollHeight;
    }
  });
  private circle: { room: string; ids: string[] } = { room: "", ids: [] };
  constructor(
    private m: Model,
    private audio: AudioEngine,
    private compose: Compose,
    api: Pick<typeof endpoints, "timeline" | "report">,
  ) {
    this.tracks = new Tracks(audio, m, api, () => this.draw());
    // The newest stays in sight while the box or the keyboard takes room.
    const room = $("#room");
    room.addEventListener(
      "scroll",
      (e) => {
        const log = e.target as HTMLElement;
        if (log.id === "log" && !this.gliding) this.low = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
      },
      true,
    );
    for (const evt of ["wheel", "touchstart", "pointerdown"] as const)
      room.addEventListener(
        evt,
        (e) => {
          if ((e.target as Element).closest?.("#log")) this.stopGlide();
        },
        { capture: true, passive: true },
      );
    $("#add").innerHTML = icon("plus", 18);
  }

  private stopGlide() {
    if (this.glideRaf) cancelAnimationFrame(this.glideRaf);
    this.glideRaf = 0;
    this.gliding = false;
  }

  stickBottom() {
    this.low = true;
  }

  private follow(log: HTMLElement, instant: boolean) {
    if (instant || reduced()) {
      this.stopGlide();
      log.scrollTop = log.scrollHeight;
      return;
    }
    const max = Math.max(0, log.scrollHeight - log.clientHeight);
    if (max - log.scrollTop <= 1) {
      log.scrollTop = max;
      return;
    }
    // Far up when sending: jump within 96px of bottom first, then ease out (Ir stick.tsx).
    if (max - log.scrollTop > Math.max(96, log.clientHeight * 0.6)) log.scrollTop = Math.max(0, max - 96);
    if (this.gliding) return;
    this.gliding = true;
    let pos = log.scrollTop;
    let last = performance.now();
    const step = (now: number) => {
      if (!log.isConnected) return this.stopGlide();
      const dt = Math.min(32, Math.max(1, now - last));
      last = now;
      const target = Math.max(0, log.scrollHeight - log.clientHeight);
      const rem = target - pos;
      if (rem <= 0.5) {
        log.scrollTop = target;
        this.stopGlide();
        return;
      }
      pos += rem * (1 - Math.exp(-dt / 73));
      log.scrollTop = pos;
      this.glideRaf = requestAnimationFrame(step);
    };
    this.glideRaf = requestAnimationFrame(step);
  }

  draw() {
    const m = this.m;
    if (m.home) m.view = "";
    else if (!m.selected) {
      m.view = m.room?.id ?? m.channels.find((c) => c.type === 3)?.id ?? "";
      m.phoneMode = m.joined ? "voice" : "chat";
    }
    const nowJoined = m.joined;
    if (m.view !== this.wasView) {
      this.wasView = m.view;
      this.wasJoined = nowJoined;
    } else if (nowJoined !== this.wasJoined) {
      this.wasJoined = nowJoined;
      m.phoneMode = nowJoined ? "voice" : "chat";
    }
    if (m.page && !allowedPage(m, m.page)) m.page = "";
    $("#add").hidden = !!m.page || !can(m.user, "member");
    this.head();
    this.self();
    this.audio.sounds = m.settings.sounds;
    this.audio.meet(m.room ? m.participants(m.room.id).map((p) => p.id) : []);
    this.heed();
    if (m.page) {
      this.layout = this.lastTree = this.lastRoom = "";
      delete $("#room").dataset.phoneMode;
      delete $("#room").dataset.joined;
      this.stopGlide();
      m.born.clear();
      settings(m, this.audio);
    } else {
      this.tree();
      this.room();
    }
    this.signal();
    this.media();
    this.network();
    this.tracks.update();
    if ($("#pop .recs") && m.selected && !m.page) this.facts($("#pop"));
  }

  private head() {
    const { face, server_name } = this.m.settings,
      name = server_name || app;
    html($("#brand"), brand(face, 20));
    $("#server").textContent = document.title = name;
  }

  // Someone coming into the call or going from it is heard.
  private heed() {
    const m = this.m,
      was = this.circle;
    const room = m.media === "other" ? "" : (m.room?.id ?? "");
    const ids = room ? m.participants(room).map((p) => p.id) : [];
    this.circle = { room, ids };
    if (room !== was.room) this.audio.cue(room ? "self_join" : "self_leave");
    else if (ids.some((id) => !was.ids.includes(id))) this.audio.cue("peer_join");
    else if (was.ids.some((id) => !ids.includes(id))) this.audio.cue("peer_leave");
  }

  directory() {
    this.self();
    if (this.m.page && can(this.m.user, "admin")) settings(this.m, this.audio);
  }

  network() {
    for (const el of all(".media-network")) html(el, networkDetails(this.m) + (el.closest("#pop") ? this.heard() : ""));
  }

  // How each one's voice came through in the last minute.
  private heard() {
    const m = this.m;
    if (m.media !== "live") return "";
    const share = (value: number | null) =>
      `<span${(value ?? 0) >= 2 ? ' class="bad"' : ""}>${value === null ? "—" : value.toFixed(1) + "%"}</span>`;
    const rows = this.audio.diagnostics().flatMap(({ id, loss, jitter, concealed }) => {
      const p = m.member(id);
      if (!p) return [];
      return `<span class="cut">${esc(p.name)}</span>${share(loss)}<span>${jitter === null ? "—" : Math.round(jitter) + " ms"}</span>${share(concealed)}`;
    });
    if (!rows.length) return "";
    return `<div class="heard num"><b>最近 60 秒</b><b>丢包</b><b>抖动</b><b>补偿</b>${rows.join("")}</div>`;
  }

  private callHint() {
    const m = this.m;
    if (!m.room) return "";
    if (m.media === "failed") return callAction("reconnect", "rotate-ccw", "重连", "语音已断开");
    if (m.media === "recovering") return "重连中";
    return m.blocked && m.me.snd ? callAction("resume", "play", "播放声音", "浏览器已暂停播放") : "";
  }

  private pipActive = false;
  setPipActive(active: boolean) {
    if (this.pipActive === active) return;
    this.pipActive = active;
    this.media();
  }

  private media() {
    const status = $("#call-status");
    if (!status) return;
    const content = this.callHint();
    status.hidden = !content;
    html(status, content);
    const pip = document.querySelector<HTMLButtonElement>(".bar-pip");
    if (pip) {
      pip.hidden = !this.m.room || !pipSupported();
      pip.setAttribute("aria-pressed", String(this.pipActive));
      const label = this.pipActive ? "关闭画中画" : "画中画小窗";
      pip.setAttribute("aria-label", label);
      if (pip.dataset.tip) pip.dataset.tip = label;
      else pip.title = label;
    }
    const passive = this.m.media === "other";
    // The microphone's key is the way to bring the call here.
    for (const b of all<HTMLButtonElement>("[data-do=snd],[data-do=leave]")) b.disabled = passive;
  }

  updates() {
    if (this.m.page) settings(this.m, this.audio);
    this.signal();
  }

  signal() {
    const ms = this.m.ms,
      action = this.m.updateAction;
    const label = action === "reload" ? "刷新" : action === "updates" ? "更新" : "";
    const sig = $("#sig");
    sig.dataset.do = action;
    sig.setAttribute("aria-label", label || "线路");
    html(sig, label || '<span class="dot"></span><span class="latency"></span><small>ms</small>');
    if (!label) {
      const live = !!this.m.data;
      $(".latency", sig).textContent = String(ms ?? "—");
      $(".dot", sig).dataset.q = ms === null ? (live ? "bad" : "") : ms < 500 ? "ok" : ms <= 2000 ? "slow" : "bad";
    }
    if (this.m.data) this.latencies();
    const bar = $("#room .bar");
    const phoneKey = $(".bar .update-key");
    if (!label || !phone.matches || this.m.page) phoneKey?.remove();
    else if (bar) {
      const button = phoneKey ?? document.createElement("button");
      button.className = "sig update-key";
      button.dataset.do = action;
      button.textContent = label;
      if (!phoneKey) bar.append(button);
    }
  }

  // Ir's foot: one's own key at the left, then the call's, and at the right end the way into the
  // settings, which there is the way back.
  private self() {
    const m = this.m,
      p = m.me;
    const waiting = m.queue?.open ? m.queue.requests.length : 0;
    html(
      $("#me"),
      `<button class="self" id="self" data-do="${m.page ? "set" : "audio"}" aria-label="${m.page ? "返回" : esc(p.name)}">
      ${avatar(p)}<span class="t"><span class="cut">${esc(p.name)}</span>${m.room ? `<span class="xs cut">${esc(m.room.name)}</span>` : ""}</span></button>` +
        (m.room && m.media !== "other"
          ? key(
              "mic",
              m.micStarting ? "麦克风启动中" : p.mic ? "静音" : "开麦",
              p.mic ? "mic" : "mic-off",
              !p.mic,
              m.micStarting ? "starting" : "",
            ) + this.held(p)
          : "") +
        `<button class="key" id="gear" data-do="set" aria-label="${m.page ? "返回" : "设置"}" title="${m.page ? "返回" : "设置"}">${icon(m.page ? "chevron-left" : "settings", 17)}${waiting && !m.page && can(m.user, "admin") ? `<span id="request-count" class="num">${waiting}</span>` : ""}</button>`,
    );
  }

  tree() {
    if ($("#naming") || $(".lift")) return;
    const m = this.m,
      box = $("#tree");
    let s = "";
    for (const c of m.channels.filter((x) => x.type === 3)) {
      const ps = m.participants(c.id),
        ch = esc(c.id),
        n = ps.length;
      const route = m.settings.routes.find((r) => r.id === c.route_id && r.id !== m.settings.default_route_id);
      s += `<div class="group" data-drop="${ch}"><button class="ch${m.me.channel_id === c.id ? " mine" : ""}" data-k="h:${ch}" data-ch="${ch}" role="treeitem">
        ${channelTile(c)}<span class="cut">${esc(c.name)}</span>${route ? `<span class="tag cut">${esc(route.name)}</span>` : ""}
        ${n >= c.max_users ? '<span class="cnt">已满</span>' : ""}</button>`;
      for (const p of ps) {
        const marks =
          (this.audio.get(p.id).hush ? icon("volume-x", 14) : "") +
          (p.mic && !p.gagged ? "" : bad(icon("mic-off", 14))) +
          (p.snd ? "" : bad(icon("headphone-off", 14)));
        s += `<button class="who${p.id === m.user.id ? " me" : ""}${p.away ? " off" : ""}" data-k="p:${esc(p.id)}" data-who="${esc(p.id)}" role="treeitem">
          ${avatar(p)}<span class="cut">${esc(p.name)}</span><span class="st">${marks}</span></button>`;
      }
      s += "</div>";
    }
    if (this.lastTree !== s) {
      const was = new Map(all("[data-k]", box).map((el) => [el.dataset.k, el.getBoundingClientRect().top]));
      const focus = (document.activeElement as HTMLElement)?.dataset.k;
      this.lastTree = s;
      // The settings' list stood here: it is to be drawn again when it comes back.
      html(box, "");
      box.innerHTML = s;
      for (const row of all("[data-k]", box)) {
        if (row.dataset.k === focus) row.focus({ preventScroll: true });
        const top = was.get(row.dataset.k);
        if (top === undefined || matchMedia("(prefers-reduced-motion: reduce)").matches) continue;
        const dy = top - row.getBoundingClientRect().top;
        if (Math.abs(dy) > 1)
          row.animate(
            [
              { transform: `translateY(${dy}px)`, pointerEvents: "none" },
              { transform: "none", pointerEvents: "none" },
            ],
            { duration: 220, easing: "cubic-bezier(.25,.85,.35,1)" },
          );
      }
    }
    for (const row of all("[data-ch]", box)) {
      const active = row.dataset.ch === m.view;
      row.classList.toggle("sel", active);
      row.setAttribute("aria-selected", String(active));
    }
  }

  private latencies() {
    for (const el of all("#tracks .rtt")) {
      const id = el.dataset.rtt!;
      const ms = id === this.m.user.id ? this.m.ms : this.m.member(id)?.ms;
      const next = `${ms ?? "—"} ms`;
      if (el.textContent !== next) el.textContent = next;
    }
  }

  private status(p: Member, showDuck = true) {
    const { volume, hush } = this.audio.get(p.id),
      other = p.id !== this.m.user.id;
    if (hush) return icon("volume-x", 12) + "已屏蔽";
    if (showDuck && other && this.audio.lowered(p.id)) {
      const pct = Math.round(this.audio.factor(p.id) * 100);
      return `<span class="num vol-pct">${pct ? pct + "%" : "静音"}</span>`;
    }
    if (p.gagged) return bad("已禁言");
    if (!p.snd) return bad("已关声音");
    if (!p.mic) return bad("已静音");
    return (
      `<span class="num rtt" data-rtt="${esc(p.id)}"></span>` +
      (volume === 100 ? "" : `<span class="num vol" title="长期增益 ${volume}%">增益 ${volume}%</span>`)
    );
  }

  private rows(c: Channel, ps: Member[], plain = false) {
    return ps
      .map((p) => {
        const id = esc(p.id),
          name = esc(p.name),
          off = p.away ? " off" : "",
          other = p.id !== this.m.user.id;
        const who = `${avatar(p, plain)}<span class="t"><span class="n cut">${name}</span>
      <span class="s xs">${plain && (!p.snd || !p.mic) ? this.status(p) : ""}</span></span>`;
        if (plain) return `<button class="tr plain${off}" data-who="${id}">${who}</button>`;
        if (!other)
          return `<div class="tr${off}"><div class="who-head"><button class="by-whom" type="button" data-who="${id}">${who}</button></div>${track(id, records(c, p.id))}</div>`;
        const f = this.audio.factor(p.id),
          pct = Math.round(f * 100),
          dim = f < 0.995;
        return `<div class="tr${off}${dim ? " under" : ""}"><div class="who-head has-fader"><button class="av-btn" type="button" data-who="${id}" aria-label="${name}">${avatar(p)}</button><div class="who-meta"><div class="nm-line"><button class="by-whom-nm" type="button" data-who="${id}"><span class="n cut">${name}</span></button><span class="f-pct num${dim ? " active" : ""}${!pct ? " zero" : ""}">${pct ? pct + "%" : "静音"}</span></div>${fader(id, name, f)}<span class="s xs"></span></div></div>${track(id, records(c, p.id))}</div>`;
      })
      .join("");
  }

  private info(c: Channel, ps: Member[]) {
    const m = this.m;
    const facts = [
      ["成员", ps.length + " / " + c.max_users],
      ["码率", `${m.bitrate(c)} kbps`],
      ["线路", m.routeFor(c)?.name ?? "—"],
    ];
    return `<dl class="info sm">${facts.map(([k, v]) => `<dt>${k}</dt><dd class="num">${esc(v)}</dd>`).join("")}</dl>`;
  }

  /** The channel's own card, from its name in the bar. */
  facts(el: HTMLElement) {
    const m = this.m,
      c = m.selected!,
      ps = m.participants(c.id),
      member = can(m.user, "member"),
      change = member && m.joined;
    html(
      el,
      card(
        c,
        `<span class="cut">${esc(c.name)}</span>`,
        esc(c.desc),
        `${this.info(c, ps)}
      <div class="recs">${line("记录声轨", change ? toggle("trail", c.voice_trail.on, "记录声轨") : c.voice_trail.on ? "开" : "关")}
      ${ps
        .filter((p) => m.joined && (member || p.id === m.user.id))
        .map(
          (
            p,
          ) => `<button class="item" role="menuitemcheckbox" aria-checked="${records(c, p.id)}" data-rec="${esc(p.id)}">
        ${avatar(p)}<span class="cut">${esc(p.name)}</span><span class="tick">${records(c, p.id) ? icon("check", 15) : ""}</span></button>`,
        )
        .join("")}</div>`,
        member,
        channelTile(c),
      ),
    );
  }

  private room() {
    const m = this.m,
      c = m.selected,
      room = $("#room");
    if (!c) {
      delete room.dataset.phoneMode;
      delete room.dataset.joined;
      if (this.layout !== "home") {
        this.layout = "home";
        room.innerHTML = `<div class="bar" data-app-drag><button class="key back" data-do="back" aria-label="返回">${icon("chevron-left", 20)}</button>${callStatus}<button class="key bar-pip" type="button" data-do="pip" aria-label="画中画小窗" aria-pressed="false" title="画中画小窗" hidden>${icon("picture-in-picture", 17)}</button><button class="key bar-audio only-phone" type="button" data-do="audio" aria-label="声音设置" title="声音设置">${icon("sliders", 17)}</button></div><div class="home"></div>`;
      }
      // Who is here, those in a call first.
      const here = [...m.members].sort((a, b) => Number(!!b.channel_id) - Number(!!a.channel_id));
      html(
        $(".home"),
        `${brand(m.settings.face, 72)}<b class="cut">${esc(m.settings.server_name || app)}</b>
        <div class="here">${here.map((p) => `<button data-who="${esc(p.id)}" title="${esc(p.name)}" aria-label="${esc(p.name)}">${avatar(p)}</button>`).join("")}</div>`,
      );
      return;
    }
    const ps = m.participants(c.id),
      shut = c.locked && !m.joined;
    const mode = shut ? "chat" : m.phoneMode;
    if (!phone.matches || mode === "chat") m.unreadChat.delete(c.id);
    room.dataset.phoneMode = mode;
    room.dataset.joined = String(m.joined);
    const layout = c.id + (m.joined ? ":in" : shut ? ":shut" : ":out"),
      changed = this.layout !== layout;
    if (changed) {
      this.layout = layout;
      this.lastLog = "";
      room.innerHTML =
        `<div class="bar" data-app-drag><button class="key back" data-do="back" aria-label="返回">${icon("chevron-left", 20)}</button>
        <button class="title" id="facts" aria-label="频道信息"></button>${callStatus}<button class="key bar-pip" type="button" data-do="pip" aria-label="画中画小窗" aria-pressed="false" title="画中画小窗" hidden>${icon("picture-in-picture", 17)}</button><button class="key bar-audio only-phone" type="button" data-do="audio" aria-label="声音设置" title="声音设置">${icon("sliders", 17)}</button>${m.joined ? '<span class="held only-phone"></span>' : ""}</div>
        <div id="phone-call-bar" class="phone-call-bar only-phone" hidden></div>
        <div id="tracks" class="nobar"><div class="col"></div></div>
        <div id="split" role="separator" aria-orientation="horizontal" aria-label="声轨与聊天的分界" tabindex="0"></div>
        <div id="log" class="nobar"><div class="col">${shut ? `<span class="shut">${icon("lock", 22)}</span>` : ""}</div></div>` +
        (shut
          ? '<form id="enter" class="compose col row"></form>'
          : `<div class="compose col row"><button id="mode-toggle" class="mode-key only-phone" data-do="phone-mode" type="button"></button>${composer}<button id="voice-dock" class="voice-dock only-phone" data-do="audio" type="button" aria-label="声音设置">${icon("sliders", 16)}<span>声音设置</span></button>${m.joined ? '<button id="talk" class="talk" type="button"></button>' : '<button id="join-here" class="join-key" data-do="join-here" type="button"></button>'}</div>`);
    }
    html($("#facts"), `${channelTile(c)}<b class="cut">${esc(c.name)}</b>`);
    this.phoneCallBar();
    if (!shut) this.phoneModeKey(ps.length > 0);
    if (!m.joined) {
      // Looked at from a call elsewhere, or not let in yet: who is there, what is said, and the right-side join button.
      const full = ps.length >= c.max_users;
      const emptyVoice = phone.matches && !shut && m.phoneMode === "voice" && !ps.length;
      html($("#tracks .col"), emptyVoice ? '<div class="tracks-empty">暂无成员在语音中</div>' : this.rows(c, ps, true));
      $("#tracks").hidden = !ps.length && !emptyVoice;
      $("#split").hidden = !ps.length;
      if (shut) {
        html(
          $("#enter"),
          `<button class="join-key" type="submit" aria-label="${full ? "已满" : "输入密码加入"}" title="${full ? "已满" : "输入密码加入"}"${full ? " disabled" : ""}>${full ? '<span class="join-full">已满</span>' : icon("lock", 19)}</button>`,
        );
      } else {
        const joinBtn = $<HTMLButtonElement>("#join-here");
        const label = full ? "已满" : m.room && m.media !== "other" ? "移到这里" : "加入";
        joinBtn.disabled = full;
        joinBtn.setAttribute("aria-label", label);
        joinBtn.title = label;
        html(joinBtn, full ? '<span class="join-full">已满</span>' : icon("headphones", 21));
        $<HTMLTextAreaElement>("#txt").placeholder = "发到 " + c.name;
      }
      if (changed) {
        setSplit();
        if (!shut) this.compose.bind();
        this.resized.disconnect();
        this.resized.observe($("#log"));
      }
      if (!shut) this.compose.draw();
      this.messages(changed);
      return;
    }
    $("#tracks").hidden = $("#split").hidden = false;
    html(
      $("#tracks .col"),
      ruler(
        ps.some((p) => records(c, p.id)),
        this.audio.uneven,
      ) + this.rows(c, ps),
    );
    for (const [i, row] of all("#tracks .tr").entries()) {
      const p = ps[i];
      const said = row.querySelector<HTMLElement>(".s");
      if (said) html(said, this.status(p, !row.querySelector(".has-fader")));
      const el = $(".face", row);
      let badge = $(".bdg", el);
      if (p.snd && p.mic && !p.gagged) badge?.remove();
      else {
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "bdg";
          el.append(badge);
        }
        html(badge, icon(p.snd ? "mic-off" : "headphone-off", 11));
      }
    }
    $<HTMLTextAreaElement>("#txt").placeholder = "发到 " + c.name;
    if (changed) {
      setSplit();
      this.compose.bind();
      this.resized.disconnect();
      this.resized.observe($("#log"));
    }
    this.controls();
    this.messages(changed);
  }

  refreshModeKey() {
    const c = this.m.selected;
    if (!c || (c.locked && !this.m.joined)) return;
    this.phoneModeKey(this.m.participants(c.id).length > 0);
  }

  private phoneModeKey(live: boolean) {
    const btn = document.querySelector<HTMLButtonElement>("#mode-toggle");
    if (!btn) return;
    const voice = this.m.phoneMode === "voice";
    const unread = voice && this.m.unreadChat.has(this.m.view);
    const dot = voice ? unread : live;
    const label = voice ? (unread ? "切换到打字，有新消息" : "切换到打字") : "切换到语音";
    btn.setAttribute("aria-label", label);
    btn.title = label;
    btn.classList.toggle("live", !voice && live);
    btn.classList.toggle("unread", unread);
    html(btn, icon(voice ? "message-square" : "audio-lines", 19) + (dot ? '<i class="mode-dot"></i>' : ""));
  }

  private phoneCallBar() {
    const bar = document.querySelector<HTMLElement>("#phone-call-bar");
    if (!bar) return;
    const m = this.m,
      room = m.room;
    const show = Boolean(room && !m.joined);
    bar.hidden = !show;
    if (!show || !room) return;
    if (m.media === "other") {
      html(
        bar,
        `<button class="pcb-jump" type="button" data-jump-call="${esc(room.id)}" aria-label="${esc(room.name)}"><span class="pcb-dot other"></span><span class="pcb-title cut">${esc(room.name)}</span></button><div class="pcb-keys">${key("mic", "接管", "mic-off", true)}</div>`,
      );
      return;
    }
    const p = m.me;
    html(
      bar,
      `<button class="pcb-jump" type="button" data-jump-call="${esc(room.id)}" aria-label="通话中 ${esc(room.name)}"><span class="pcb-dot"></span><span class="pcb-title cut">通话中 <b>${esc(room.name)}</b></span></button><div class="pcb-keys">${key(
        "mic",
        m.micStarting ? "麦克风启动中" : p.mic ? "静音" : "开麦",
        p.mic ? "mic" : "mic-off",
        !p.mic,
        m.micStarting ? "starting" : "",
      )}${key("snd", p.snd ? "关闭声音" : "打开声音", p.snd ? "headphones" : "headphone-off", !p.snd)}${!m.joined ? key("leave", "离开", "log-out") : ""}</div>`,
    );
  }

  private controls() {
    // What another device's microphone does is not this key's to show.
    const passive = this.m.media === "other",
      p = passive ? { ...this.m.me, mic: false, temp: false } : this.m.me,
      starting = !passive && this.m.micStarting;
    const el = $("#talk");
    el.dataset.face = p.id;
    el.classList.toggle("temp", p.temp);
    el.classList.toggle("mute", !p.mic);
    el.classList.toggle("starting", starting);
    el.setAttribute("aria-pressed", String(p.mic));
    el.setAttribute("aria-busy", String(starting));
    const label = starting ? "开麦中" : p.temp ? "松开" : p.mic ? "静音" : "开麦";
    el.setAttribute("aria-label", label);
    el.title = starting
      ? "麦克风启动中，就绪后会提示"
      : p.temp
        ? "松开静音"
        : p.mic
          ? "静音"
          : passive
            ? "通话在其他设备，点击转到这里并开麦"
            : "点击开麦，按住临时说话";
    html(el, icon(p.mic ? "mic" : "mic-off", 19));
    html($(".held"), this.held(p));
  }

  // The rest of the call's keys: at the list's foot, and on a phone in the room's own bar.
  private held(p: Member) {
    return (
      key("snd", p.snd ? "关闭声音" : "打开声音", p.snd ? "headphones" : "headphone-off", !p.snd) +
      key("leave", "离开", "log-out")
    );
  }

  messages(bottom = false) {
    const m = this.m;
    const log = $("#log");
    if (m.page || !log || (m.selected?.locked && !m.joined)) return;
    const switched = this.lastRoom !== m.view;
    this.lastRoom = m.view;
    if (switched) {
      this.stopGlide();
      m.born.clear();
    }
    // A name or a face changed is changed in what was said too.
    const next = [m.view, m.logs.length, m.logs[0]?.id, m.logs.at(-1)?.id, ...m.members.map((p) => p.name + p.avatar)].join("\n");
    let liveBorn = false;
    if (this.lastLog !== next) {
      bottom ||= this.low;
      this.lastLog = next;
      html($(".col", log), conversation(m));
      for (const img of all<HTMLImageElement>(".pic img", log)) {
        if (!img.complete) {
          img.classList.add("loading");
          const done = () => img.classList.remove("loading");
          img.addEventListener("load", done, { once: true });
          img.addEventListener("error", done, { once: true });
        }
      }
      if (!switched && m.born.size) {
        for (const id of m.born) {
          const item = m.logs.find((x) => x.id === id);
          if (!item) continue;
          liveBorn = true;
          if (item.kind === "chat") {
            const el = log.querySelector<HTMLElement>(`[data-log="${id}"]`);
            if (!el) continue;
            const run = el.closest<HTMLElement>(".run");
            const target = run && all(".m", run).length === 1 ? run : el;
            pushIn(target, item.user_id === m.user.id ? "right" : "left");
          } else {
            const ev = all<HTMLElement>(".ev", log).at(-1);
            if (ev && !reduced())
              ev.animate([{ opacity: 0 }, { opacity: 1 }], {
                duration: 150,
                easing: "cubic-bezier(0.25, 0.85, 0.35, 1)",
              });
          }
        }
      }
      m.born.clear();
      if (m.joined) this.compose.draw();
    }
    if (bottom) {
      this.low = true;
      this.follow(log, switched || !liveBorn);
    }
  }
}
