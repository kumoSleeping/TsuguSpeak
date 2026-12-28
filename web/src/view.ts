import { can, records, type Channel, type Log, type Member } from "./api";
import { icon, type Icon } from "./icon";
import { $, all, draw as html, esc, face, line, phone, toggle } from "./ui";
import { setSplit } from "./gestures";
import { networkDetails, settings } from "./settings";
import { Tracks } from "./tracks";
import type { AudioEngine } from "./audio";
import type { Model } from "./model";

const channelIcon = (c: Channel): Icon => (c.locked ? "lock" : c.afk ? "moon" : "volume-2");
const bad = (text: string) => `<span class="bad">${text}</span>`;
const avatar = (p: Member, mark = false) => {
  const muted = mark && (!p.mic || !p.snd || p.gagged);
  return face(p.id, p.seed, muted ? `<span class="bdg">${icon(p.snd ? "mic-off" : "headphone-off", 11)}</span>` : "");
};
const key = (action: string, text: string, i: Icon, off = false, shortcut = "") =>
  `<button class="key" data-do="${action}" aria-label="${text}" aria-pressed="${off}" title="${text}${shortcut}">${icon(i, 17)}</button>`;

// A log line as it is said: 进入, 离开, 从 X 移入, 移至 X, 被 X 移出.
function passing({ kind, text }: Log) {
  if (kind === "join") return text.startsWith("来自 ") ? `从 ${text.slice(3)} 移入` : "进入";
  return text === "离开了频道" ? "离开" : text.replace(/ 移出频道$/, " 移出");
}

export class View {
  tracks: Tracks;
  private layout = "";
  private lastLog = "";
  private lastTree = "";
  constructor(
    private m: Model,
    private audio: AudioEngine,
  ) {
    this.tracks = new Tracks(audio);
    $("#add").innerHTML = icon("plus", 18);
  }

  draw() {
    const m = this.m;
    if (!m.selected) m.view = m.room?.id ?? m.channels.find((c) => c.type === 3)?.id ?? "";
    if (!can(m.user, "admin")) m.page = "";
    $("#add").hidden = !!m.page || !can(m.user, "member");
    this.self();
    if (m.page) {
      this.layout = this.lastTree = "";
      settings(m);
    } else {
      this.tree();
      this.room();
    }
    this.signal();
    this.media();
    this.network();
    this.tracks.update(m.room, m.room ? m.participants(m.room.id) : []);
    if ($("#pop .recs") && m.joined) this.facts($("#pop"));
  }

  directory() {
    this.self();
    if (this.m.page === "members" && can(this.m.user, "admin")) settings(this.m);
  }

  network() {
    for (const el of all(".media-network")) html(el, networkDetails(this.m));
  }

  private media() {
    const m = this.m;
    const passive = m.media === "other";
    const bar = $("#room .bar");
    if (!bar) return;
    // It floats under the bar: coming and going, it moves nothing.
    if (!$("#call-status")) bar.insertAdjacentHTML("afterend", '<div id="call-status" role="status"></div>');
    const status = $("#call-status");
    const alert = passive
      ? ["通话在其他标签页", "take", "移到这里"]
      : m.media === "failed"
        ? ["语音已断开", "reconnect", "重连"]
        : m.blocked
          ? ["浏览器未允许播放声音", "resume", "播放"]
          : m.media === "recovering"
            ? ["重连中"]
            : undefined;
    status.hidden = !m.room || !alert;
    if (alert) html(status, `<span>${alert[0]}</span>` + (alert[1] ? `<button data-do="${alert[1]}">${alert[2]}</button>` : ""));
    for (const b of all<HTMLButtonElement>(".talk,[data-do=mic],[data-do=snd],[data-do=leave]")) b.disabled = passive;
  }

  updates() {
    if (this.m.page === "update") settings(this.m);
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
    if (!label || !phone.matches) phoneKey?.remove();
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
        (m.room
          ? m.media === "other"
            ? key("take", "移到这里", "log-in")
            : key("mic", p.mic ? "静音" : "取消静音", p.mic ? "mic" : "mic-off", !p.mic, " M") +
              key("snd", p.snd ? "关闭声音" : "打开声音", p.snd ? "headphones" : "headphone-off", !p.snd, " D") +
              key("leave", "离开", "log-out")
          : "") +
        (can(m.user, "admin")
          ? `<button class="key" id="gear" data-do="set" aria-label="${m.page ? "返回" : "设置"}" title="${m.page ? "返回" : "设置"}">${icon(m.page ? "chevron-left" : "settings", 17)}${waiting && !m.page ? `<span id="request-count" class="num">${waiting}</span>` : ""}</button>`
          : ""),
    );
  }

  tree() {
    if ($("#naming") || $(".lift")) return;
    const m = this.m,
      box = $("#tree");
    let s = "";
    const channels = m.channels;
    for (const cat of [undefined, ...channels.filter((c) => c.type === 2)]) {
      const id = cat?.id ?? "",
        folded = m.folded.has(id);
      const list = channels.filter((c) => c.type === 3 && c.parent_id === id);
      if (cat) {
        const stack = folded ? list.flatMap((c) => m.participants(c.id)).slice(0, 5) : [];
        s += `<button class="cat" data-k="c:${esc(id)}" data-cat="${esc(id)}" role="treeitem" aria-expanded="${!folded}">
        <span class="chev">${icon("chevron-right", 14)}</span><span class="cut">${esc(cat.name)}</span>
        ${stack.length ? `<span class="stack">${stack.map((p) => avatar(p)).join("")}</span>` : ""}</button>`;
      }
      if (folded) continue;
      for (const c of list) {
        const ps = m.participants(c.id),
          ch = esc(c.id),
          n = ps.length;
        const route = m.settings.routes.find((r) => r.id === c.route_id && r.id !== m.settings.default_route_id);
        s += `<div class="group" data-drop="${ch}"><button class="ch${m.me.channel_id === c.id ? " mine" : ""}" data-k="h:${ch}" data-ch="${ch}" role="treeitem">
          ${icon(channelIcon(c))}<span class="cut">${esc(c.name)}</span>${route ? `<span class="tag cut">${esc(route.name)}</span>` : ""}
          <span class="cnt num${n >= c.max_users ? " full" : ""}">${n ? n + "/" + c.max_users : ""}</span></button>`;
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
    }
    if (this.lastTree !== s) {
      const was = new Map(all("[data-k]", box).map((el) => [el.dataset.k, el.getBoundingClientRect().top]));
      const focus = (document.activeElement as HTMLElement)?.dataset.k;
      this.lastTree = s;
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

  private status(p: Member) {
    const { volume, hush } = this.audio.get(p.id);
    if (p.gagged) return bad("已禁言");
    if (!p.snd) return bad("已关声音");
    if (!p.mic) return bad("已静音");
    if (hush) return icon("volume-x", 12) + "已屏蔽";
    return (
      `<span class="num rtt" data-rtt="${esc(p.id)}"></span>` +
      (volume === 100 ? "" : `<span class="num" title="音量 ${volume}%">${icon("volume-2", 12)}${volume}</span>`)
    );
  }

  private rows(c: Channel, ps: Member[], plain = false) {
    return ps
      .map(
        (p) => `<button class="tr${p.away ? " off" : ""}${plain ? " plain" : ""}" data-who="${esc(p.id)}">
      ${avatar(p, plain)}<span class="t"><span class="n cut">${esc(p.name)}</span>
      <span class="s xs">${plain && (!p.snd || !p.mic) ? this.status(p) : ""}</span></span>
      ${plain ? "" : records(c, p.id) ? `<canvas data-cv="${esc(p.id)}"></canvas>` : '<span class="norec xs">未记录</span>'}</button>`,
      )
      .join("");
  }

  private info(c: Channel, ps: Member[], preview = false) {
    const m = this.m;
    const facts = [
      ["成员", ps.length + " / " + c.max_users],
      ["码率", `${m.bitrate(c)} kbps`],
      ["线路", m.routeFor(c)?.name ?? "—"],
    ];
    if (c.desc) facts.push(["说明", c.desc]);
    if (preview) {
      const n = ps.filter((p) => !records(c, p.id)).length;
      facts.push(["声轨", !c.voice_trail.on ? "关" : n ? `开，${n} 名成员除外` : "开"]);
    }
    return `<dl class="info sm">${facts.map(([k, v]) => `<dt>${k}</dt><dd class="num">${esc(v)}</dd>`).join("")}</dl>`;
  }

  facts(el: HTMLElement) {
    const m = this.m,
      c = m.selected!,
      ps = m.participants(c.id),
      member = can(m.user, "member");
    html(
      el,
      `<div class="pop-t cut">${esc(c.name)}</div>${this.info(c, ps)}
      <div class="recs">${line("记录声轨", member ? toggle("trail", c.voice_trail.on, "记录声轨") : c.voice_trail.on ? "开" : "关")}
      ${ps
        .filter((p) => member || p.id === m.user.id)
        .map(
          (
            p,
          ) => `<button class="item" role="menuitemcheckbox" aria-checked="${records(c, p.id)}" data-rec="${esc(p.id)}">
        ${avatar(p)}<span class="cut">${esc(p.name)}</span><span class="tick">${records(c, p.id) ? icon("check", 15) : ""}</span></button>`,
        )
        .join("")}</div>`,
    );
  }

  private room() {
    const m = this.m,
      c = m.selected,
      room = $("#room");
    if (!c) {
      this.layout = "";
      room.innerHTML = "";
      return;
    }
    const ps = m.participants(c.id);
    const layout = c.id + (m.joined ? ":in" : ":preview"),
      changed = this.layout !== layout;
    if (changed) {
      this.layout = layout;
      this.lastLog = "";
      room.innerHTML =
        `<div class="bar"><button class="key back" data-do="back" aria-label="返回">${icon("chevron-left", 20)}</button>
        <span class="chi" style="color:var(--ink-2)"></span><b class="cut"></b>
        <button class="facts num" id="facts" aria-label="频道信息" hidden></button><span class="sp only-phone"></span>
        <button class="live only-phone" data-do="call" aria-label="回到通话" hidden></button></div>` +
        (m.joined
          ? `<div id="tracks" class="nobar"><div class="col"></div></div>
        <div id="split" role="separator" aria-orientation="horizontal" aria-label="声轨与聊天的分界" tabindex="0"></div>
        <div id="log" class="nobar"><div class="col"></div></div>
        <div class="compose col row"><form class="box" id="say"><input id="txt" aria-label="消息" autocomplete="off"><button class="send" aria-label="发送" disabled>${icon("arrow-up", 18)}</button></form><button id="talk" class="talk" type="button"></button></div>
        <div class="calls only-phone"><div id="unread"></div><div class="cr">
          <button class="ck" data-do="chat"><span class="cd">${icon("message-circle", 24)}<u class="num" hidden></u></span>聊天</button>
          <button class="ck" data-do="snd"></button><div class="ck"><button class="talk" id="talk2" type="button"></button><span>麦克风</span></div>
          <button class="ck" data-do="leave"><span class="cd red">${icon("phone-off", 24)}</span>离开</button>
        </div></div>`
          : `<div id="log" class="nobar"><div class="col preview"></div></div>`);
    }
    html($(".chi"), icon(channelIcon(c), 18));
    $(".bar b").textContent = c.name;
    if (!m.joined) {
      delete room.dataset.pane;
      const full = ps.length >= c.max_users;
      html(
        $(".preview"),
        this.rows(c, ps, true) +
          this.info(c, ps, true) +
          `<form id="enter"><button class="solid" ${full ? "disabled" : ""}>${full ? "已满" : "加入"}</button></form>`,
      );
      return;
    }
    room.dataset.pane = m.pane;
    $("#facts").hidden = false;
    html(
      $("#facts"),
      `<span class="cut">${esc(m.routeFor(c)?.name ?? "—")}</span><span>${m.bitrate(c)} kbps</span><span>${ps.length}/${c.max_users}</span>`,
    );
    $(".live").hidden = m.pane !== "chat";
    html(
      $(".live"),
      ps
        .slice(0, 5)
        .map((p) => avatar(p))
        .join(""),
    );
    const log = $("#log"),
      low = log.scrollHeight - log.scrollTop - log.clientHeight < 4;
    html(
      $("#tracks .col"),
      `<div class="scale num" ${ps.some((p) => records(c, p.id)) ? "" : "hidden"}><span id="ago"></span><span>现在</span></div>` +
        this.rows(c, ps),
    );
    for (const [i, row] of all("#tracks .tr").entries()) {
      const p = ps[i];
      html($(".s", row), this.status(p));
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
    const txt = $<HTMLInputElement>("#txt");
    txt.placeholder = "发到 " + c.name;
    if (changed) {
      setSplit();
      txt.value = m.drafts.get(c.id) ?? "";
      $<HTMLButtonElement>(".send").disabled = !txt.value.trim();
    }
    this.controls();
    this.messages(changed || low);
  }

  private controls() {
    const p = this.m.me;
    for (const el of all(".talk")) {
      el.dataset.face = p.id;
      el.classList.toggle("temp", p.temp);
      el.classList.toggle("mute", !p.mic);
      el.setAttribute("aria-pressed", String(p.mic));
      el.setAttribute("aria-label", p.mic ? "静音" : "取消静音");
      el.title = p.mic ? "静音 M" : "取消静音 M，按住临时说话";
      html(el, icon(p.mic ? "mic" : "mic-off", 21));
    }
    const snd = $(".calls [data-do=snd]");
    snd.setAttribute("aria-pressed", String(!p.snd));
    html(
      snd,
      `<span class="cd${p.snd ? "" : " red"}">${icon(p.snd ? "headphones" : "headphone-off", 24)}</span>声音`,
    );
  }

  messages(bottom = false) {
    const m = this.m;
    if (m.page || !m.joined) return;
    const log = $("#log"),
      last = `${m.logs[0]?.id}:${m.logs.at(-1)?.id}:${m.logs.length}`;
    if (this.lastLog !== last) {
      bottom ||= log.scrollHeight - log.scrollTop - log.clientHeight < 4;
      this.lastLog = last;
      $("#log .col").innerHTML = this.lines(m.logs);
    }
    if (bottom) log.scrollTop = log.scrollHeight;
    if (!phone.matches || m.pane === "chat") m.read();
    const unread = m.unread,
      z = unread.at(-1),
      badge = $(".calls u");
    badge.hidden = !z;
    badge.textContent = String(unread.length);
    html(
      $("#unread"),
      z
        ? `<button class="peek" data-do="chat">${face(z.user_id, m.member(z.user_id)?.seed)}<b>${esc(z.user_name)}</b><span class="cut">${esc(z.text)}</span></button>`
        : "",
    );
  }

  // Comings and goings in a row are one line: where each one ended, those alike together.
  private lines(logs: Log[]) {
    let out = "",
      run: Log[] = [];
    const flush = () => {
      const last = new Map(run.map((item) => [item.user_id, item]));
      const said = new Map<string, string[]>();
      for (const item of last.values()) {
        const text = passing(item);
        said.set(text, [...(said.get(text) ?? []), esc(item.user_name)]);
      }
      for (const [text, names] of said) out += `<div class="ev"><em>${names.join("、")}</em> ${esc(text)}</div>`;
      run = [];
    };
    let prev: Log | undefined;
    for (const item of logs) {
      if (item.kind === "join" || item.kind === "leave" || item.kind === "move") run.push(item);
      else {
        flush();
        out += this.message(item, prev);
      }
      prev = item;
    }
    flush();
    return out;
  }

  private message(item: Log, prev?: Log) {
    const name = esc(item.user_name),
      text = esc(item.text),
      id = item.user_id;
    if (item.kind !== "chat") return `<div class="ev"><em>${name}</em> ${text}</div>`;
    if (id === this.m.user.id) return `<div class="own"><p>${text}</p></div>`;
    if (prev?.kind === "chat" && prev.user_id === id)
      return `<div class="msg" style="margin-top:0"><span></span><p>${text}</p></div>`;
    return `<div class="msg">${face(id, this.m.member(id)?.seed)}<span class="n">${name}</span><p>${text}</p></div>`;
  }
}
