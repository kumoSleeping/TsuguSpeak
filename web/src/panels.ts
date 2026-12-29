import { can, Fault, type api as endpoints, type Member, type Channel, type User } from "./api";
import { copy } from "./chat";
import { crop, pick } from "./picture";
import type { AudioEngine, MicTestMode, MicTestState } from "./audio";
import type { Model } from "./model";
import type { View } from "./view";
import { bitrates } from "./settings";
import { appDownload, isDesktopApp, RELEASES_URL } from "./download";
import { githubMark, icon, type Icon } from "./icon";
import { bindScope, scope } from "./scope";
import {
  $,
  all,
  card,
  choose,
  chooser,
  dismiss,
  draw,
  esc,
  issued,
  line,
  list,
  loginUrl,
  notice,
  phone,
  pop,
  pref,
  reduced,
  segments,
  setTheme,
  slider,
  sure,
  theme,
  themes,
  toggle,
  type Option,
} from "./ui";

const row = (id: string, i: Icon, name: string) =>
  `<button class="item" data-a="${id}">${icon(i)}<span data-label>${name}</span></button>`;
const submit = (text: string) => `<div class="keys"><button class="solid">${text}</button></div>`;
const field = (id: string, label: string, value: string | number = "", more = "") =>
  `<input class="field" id="${id}" aria-label="${label}" value="${esc(String(value))}" autocomplete="off" ${more}>`;
const cardKey = (id: string, i: Icon, name: string) =>
  `<button id="${id}">${icon(i, 15)}<span class="cut" data-label>${name}</span></button>`;
const rule = '<hr class="rule">';
const target = (e: MouseEvent) => (e.target as HTMLElement).closest("button");

type Actions = {
  join: (id: string, password?: string, route?: string) => void;
  move: (id: string, to: string) => void;
  leave: () => void;
  look: (id: string) => void;
  openPage: (page: string) => void;
  checkUpdate: () => void;
  fail: (err: unknown) => void;
  ptt: (enabled: boolean) => void;
  logout: () => void;
  quote: (id: number) => void;
};

// What is kept on this device of the sound settings.
const kept = ["device", "output", "ns", "echo", "cues", "cueVolume"] as const;

type MobileAudio = AudioEngine & {
  mobileSpeakerMode?: "media" | "call";
  mobileMediaSpeaker?: boolean;
  setMobileSpeakerMode?: (mode: "media" | "call") => void;
};

type AndroidBridge = {
  getAudioRouteJson?: () => string;
  setAudioRoute?: (mode: string) => void;
};

const androidBridge = () => (window as Window & { TsuguAndroid?: AndroidBridge }).TsuguAndroid;

export class Panels {
  private redraw: (() => void)[] = [];
  private inputs: MediaDeviceInfo[] = [];
  private mobileSpeakerMode: "media" | "call" = "media";

  constructor(
    private m: Model,
    private view: View,
    private audio: AudioEngine,
    private api: typeof endpoints,
    private actions: Actions,
  ) {
    try {
      const saved = JSON.parse(pref("audio") ?? "{}");
      for (const key of kept) if (typeof saved[key] === typeof audio[key]) Object.assign(audio, { [key]: saved[key] });
      // Two kinds of noise suppression were kept apart once: either of them on is this one on.
      if (saved.rnnoise) audio.ns = true;
      m.ptt = saved.ptt === true;
      this.mobileSpeakerMode = saved.mobileSpeakerMode === "call" ? "call" : "media";
      const ma = audio as MobileAudio;
      ma.mobileSpeakerMode = this.mobileSpeakerMode;
      ma.mobileMediaSpeaker = this.mobileSpeakerMode === "media";
      if (saved.mobileSpeakerMode === "media" || saved.mobileSpeakerMode === "call") {
        ma.setMobileSpeakerMode?.(this.mobileSpeakerMode);
      }
      const { enabled, auto, thresholdDb } = saved.expander ?? {};
      if (typeof enabled === "boolean" && typeof auto === "boolean" && Number.isFinite(thresholdDb))
        audio.setExpander({ enabled, auto, thresholdDb: Math.max(-60, Math.min(-12, thresholdDb)) });
      const { auto: gainAuto, manualDb } = saved.micGain ?? {};
      if (typeof gainAuto === "boolean" || Number.isFinite(manualDb))
        audio.setMicGain({ auto: gainAuto, manualDb });
      // One-time bump of the legacy default (50 -> 65); custom values and future manual changes to 50 stay untouched.
      if (!saved.cueVolV2 && saved.cueVolume === 50) {
        audio.cueVolume = 65;
        this.keep();
      }
    } catch {}
  }

  private setSpeakerMode(next: "media" | "call") {
    this.mobileSpeakerMode = next;
    const ma = this.audio as MobileAudio;
    ma.mobileSpeakerMode = next;
    ma.mobileMediaSpeaker = next === "media";
    ma.setMobileSpeakerMode?.(next);
    this.keep();
  }

  private keep() {
    const { m, audio } = this;
    const values = {
      ...Object.fromEntries(kept.map((key) => [key, audio[key]])),
      // The one chosen, though another stands in while it is unplugged.
      device: audio.preferredDevice,
      output: audio.preferredOutput,
    };
    pref(
      "audio",
      JSON.stringify({
        ...values,
        expander: audio.expander,
        micGain: audio.micGain,
        ptt: m.ptt,
        mobileSpeakerMode: this.mobileSpeakerMode,
        cueVolV2: true,
      }),
    );
  }

  toggleCues() {
    this.audio.cues = !this.audio.cues;
    if (this.audio.cues) this.audio.cue("mic_on");
    this.keep();
    this.view.draw();
  }

  password(c: Channel, wrong: boolean) {
    const at = $("#enter button, #join-here");
    if (!at) return;
    if (!$("#pw")) {
      dismiss();
      const d = pop(
        at,
        `<form id="unlock" class="ask"><input id="pw" type="password" placeholder="密码" aria-label="密码" autocomplete="off" required>
        <button>加入</button></form>`,
        "pad",
      )!;
      $("form", d).onsubmit = (e) => {
        e.preventDefault();
        this.actions.join(c.id, $<HTMLInputElement>("#pw").value);
      };
    }
    const input = $<HTMLInputElement>("#pw");
    input.setAttribute("aria-invalid", String(wrong));
    if (wrong) {
      input.value = "";
      input.placeholder = "密码错误";
    }
    input.focus();
  }

  menu(at: HTMLElement, c: Channel, click: MouseEvent) {
    const m = this.m,
      here = m.me.channel_id === c.id,
      voice = c.type === 3;
    const admin = can(m.user, "admin"),
      member = can(m.user, "member");
    let menu =
      voice && m.media !== "other" ? (here ? row("leave", "log-out", "离开") : row("join", "log-in", "加入")) : "";
    if (member) {
      menu += row("name", "pencil", "改名") + row("face", "image-plus", "换头像") + row("create", "message-square-plus", "新建频道");
      if (voice) menu += row("edit", "settings", "频道设置");
    }
    if (admin) {
      if (voice) {
        menu += row("password", "lock", c.locked ? "更换密码" : "设置密码");
        if (c.locked) menu += row("clear", "lock", "清除密码");
      }
      if (!voice || m.channels.filter((x) => x.type === 3).length > 1) {
        menu += row("delete", "trash", "删除");
      }
    }
    if (!menu) return;
    const el = pop(at, menu, "menu", click)!;
    el.onclick = (e) => {
      const b = target(e);
      if (!b) return;
      const a = b.dataset.a;
      if ((a === "delete" || a === "clear") && !sure(b, a === "delete" ? "确认删除" : "确认清除")) return;
      dismiss();
      switch (a) {
        case "join":
          this.actions.join(c.id);
          break;
        case "leave":
          this.actions.leave();
          break;
        case "name":
          this.rename(at, c);
          break;
        case "face":
          this.tile(at, at, c);
          break;
        case "create":
          this.editor(at, 3, "");
          break;
        case "edit":
          this.editor(at, 3, c.parent_id || "", c);
          break;
        case "password":
          this.updatePassword(at, c);
          break;
        case "clear":
          void this.api.update(c.id, { clear_password: true }).catch(this.actions.fail);
          break;
        case "delete":
          void this.api.delete(c.id).catch(this.actions.fail);
          break;
      }
    };
  }

  // A name edited where it stands: Enter or leaving it saves, Escape gives it up.
  private naming(label: HTMLElement, name: string, words: string, save: (name: string) => void, done?: () => void) {
    const input = document.createElement("input");
    input.id = "naming";
    input.className = "field";
    input.value = name;
    input.maxLength = 64;
    input.setAttribute("aria-label", words);
    label.replaceWith(input);
    input.focus();
    input.select();
    input.onclick = (e) => e.stopPropagation();
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === "Enter" || e.key === "Escape") {
        e.preventDefault();
        if (e.key === "Escape") input.value = name;
        input.blur();
      }
    };
    input.onblur = () => {
      const next = input.value.trim();
      input.replaceWith(label);
      done?.();
      if (next && next !== name) save(next);
    };
  }

  private rename(at: HTMLElement, c: Channel) {
    this.naming(
      $(".cut", at),
      c.name,
      c.type === 3 ? "频道名" : "群组名",
      (name) => void this.api.update(c.id, { name }).catch(this.actions.fail),
      () => this.view.tree(),
    );
  }

  private updatePassword(at: HTMLElement, c: Channel) {
    const el = pop(
      at,
      `<form id="setpw" class="ask"><input type="password" placeholder="新密码" aria-label="新密码" autocomplete="new-password" maxlength="64" required><button>保存</button></form>`,
      "pad",
    )!;
    const input = $<HTMLInputElement>("input", el);
    input.focus();
    $("form", el).onsubmit = (e) => {
      e.preventDefault();
      void this.api.update(c.id, { password: input.value }).catch(this.actions.fail);
      input.value = "";
      dismiss();
    };
  }

  add(at: HTMLElement) {
    this.editor(at, 3, "");
  }

  private editor(at: HTMLElement, type: 2 | 3, parent: string, c?: Channel) {
    const m = this.m,
      voice = type === 3,
      admin = can(m.user, "admin");
    let kbps = c?.bitrate_kbps ?? 48;
    const name = voice ? "频道名" : "群组名";
    let fields = line("名字", field("title", name, c?.name, 'maxlength="64" required'));
    if (voice) {
      fields += line("说明", field("desc", "说明", c?.desc, 'maxlength="256"'));
      if (admin)
        fields +=
          line("上限", field("max", "上限", c?.max_users ?? 12, 'type="number" min="1" required')) +
          line("码率", segments("bitrate", "码率", bitrates.indexOf(kbps), bitrates.map(String)));
    }
    const el = pop(at, `<form>${fields}${submit(c ? "保存" : "新建")}</form>`, "pad wide")!;
    if (voice) {
      const rate = $("[data-seg=bitrate]", el);
      if (rate) this.segment(rate, (i) => (kbps = bitrates[i]));
    }
    $("#title", el).focus();
    $("form", el).onsubmit = (e) => {
      e.preventDefault();
      const value = (id: string) => $<HTMLInputElement>("#" + id, el).value.trim();
      const data = {
        name: value("title"),
        ...(voice
          ? {
              parent_id: c ? parent : "",
              desc: value("desc"),
              ...(admin ? { max_users: +value("max"), bitrate_kbps: kbps } : {}),
            }
          : {}),
      };
      const result = c
        ? this.api.update(c.id, data)
        : this.api.create(m.selected?.guild_id ?? "default", { ...data, type });
      const button = $<HTMLButtonElement>(".solid", el);
      button.disabled = true;
      void result
        .then((next) => {
          if (!el.isConnected) return;
          dismiss();
          if (!m.channel(next.id)) m.data.channels.push(next);
          if (voice) this.actions.look(next.id);
          else this.view.draw();
        })
        .catch(this.actions.fail)
        .finally(() => (button.disabled = false));
    };
  }

  private segment(group: HTMLElement, pick: (index: number) => void) {
    group.onclick = (e) => {
      const b = target(e);
      if (!b || b.ariaChecked === "true") return;
      for (const x of all("button", group)) x.setAttribute("aria-checked", String(b === x));
      pick(+b.dataset.index!);
    };
  }

  routes(at: HTMLElement) {
    const m = this.m,
      current = m.route || (m.room ? m.me.route_id : m.settings.default_route_id),
      netMode = (window as Window & { _wails?: { netMode?: string } })._wails?.netMode || "";
    const d = pop(
      at,
      m.settings.routes
        .filter((r) => r.enabled)
        .map(
          (r) =>
            `<button class="item" data-line="${esc(r.id)}"><span class="cut">${esc(r.name)}</span><span class="hint num">${r.id === current ? (m.ms ?? "—") + " ms" : ""}</span>
      <span class="tick">${r.id === current ? icon("check", 14) : ""}</span></button>`,
        )
        .join("") +
        (netMode
          ? `<div class="net-mode" data-net-mode><span class="net-mode-k">本机连接</span><span class="net-mode-v">${esc(netMode)}</span></div>`
          : "") +
        `<div class="media-network"></div>` +
        (m.media === "live" ? row("noise", "activity", "刚才有杂音") : ""),
      "menu network-panel",
    );
    if (d) {
      this.view.network();
      d.onclick = (e) => {
        if (target(e)?.dataset.a === "noise") {
          dismiss();
          return void copy(this.audio.diagnosticText(), () => notice("最近 60 秒诊断已复制"));
        }
        const route = target(e)?.dataset.line;
        if (!route) return;
        dismiss();
        if (m.room) this.actions.join(m.room.id, "", route);
        else m.route = route;
        this.view.draw();
      };
    }
  }

  facts(at: HTMLElement) {
    const d = pop(at, "", "card");
    if (!d) return;
    this.view.facts(d);
    const c = this.m.view;
    d.onclick = (e) => {
      const b = target(e);
      if (b?.id === "face") return this.tile(at, b, this.m.channel(c)!);
      if (!b || this.m.me.channel_id !== c) return;
      const id = b.dataset.rec;
      if (!id && !b.dataset.sw) return;
      const change = id ? { toggle_user_id: id } : { on: b.getAttribute("aria-checked") !== "true" };
      void this.api.trail(c, change).catch(this.actions.fail);
    };
  }

  member(at: HTMLElement, p: Member) {
    const m = this.m;
    if (p.id === m.user.id) return this.devices(at);
    const { volume, hush } = this.audio.get(p.id),
      to = m.room,
      admin = can(m.user, "admin");
    const pull = to && p.channel_id !== to.id && can(m.user, "member") && (!to.locked || admin);
    const sub = `<span class="cut">${esc(m.channel(p.channel_id)?.name ?? "")}</span><span>${p.ms} ms</span>`;
    const d = pop(
      at,
      card(
        p,
        `<span class="cut">${esc(p.name)}</span>`,
        sub,
        `${line("增益", `${slider("vol", "增益", volume, 200)}<span class="val num">${volume}%</span>`)}
      <div class="keys">${cardKey("hush", hush ? "volume-2" : "volume-x", hush ? "取消屏蔽" : "屏蔽")}
      ${pull ? cardKey("pull", "log-in", "移入") : ""}
      ${admin && !p.master ? cardKey("gag", p.gagged ? "mic" : "mic-off", p.gagged ? "解禁" : "禁言") + cardKey("kick", "user-x", "移出") : ""}</div>`,
      ),
      "card",
    );
    if (!d) return;
    this.view.tracks.bind();
    const vol = $<HTMLInputElement>("#vol", d);
    vol.oninput = () => {
      const volume = vol.valueAsNumber;
      vol.style.setProperty("--p", volume / 2 + "%");
      $(".val", d).textContent = volume + "%";
      this.audio.set(p.id, { volume });
      this.view.draw();
    };
    d.onclick = (e) => {
      const b = target(e);
      if (!b || (b.id === "kick" && !sure(b, "确认"))) return;
      dismiss();
      if (b.id === "hush") this.audio.set(p.id, { hush: !hush });
      if (b.id === "pull" && to) this.actions.move(p.id, to.id);
      if (b.id === "kick") void this.api.kick(p.id).catch(this.actions.fail);
      if (b.id === "gag") void this.api.gag(p.id, !p.gagged).catch(this.actions.fail);
      this.view.draw();
    };
  }

  private own(user: User) {
    const m = this.m,
      p = m.member(user.id);
    Object.assign(m.data.me, user);
    if (p) Object.assign(p, user);
    this.view.draw();
  }

  // Pressed, a face asks for a picture and has it cropped; one that has a picture may lose it.
  private picture(
    at: HTMLElement,
    key: HTMLElement,
    now: string | undefined,
    square: boolean,
    save: (image?: Blob) => Promise<unknown>,
  ) {
    const send = (image?: Blob) =>
      save(image).catch((e) => {
        this.actions.fail(e);
        throw e;
      });
    const choose = () => pick(([file]) => crop(at, file, send, square));
    if (!now) return choose();
    const options = [
      { value: "pick", label: "选择图片" },
      { value: "", label: "移除" },
    ];
    list(key, options, "-", (value) => {
      if (value) return choose();
      dismiss();
      void send().catch(() => {});
    });
  }

  server(at: HTMLElement) {
    const { settings } = this.m;
    this.picture(at, at, settings.face, true, (image) =>
      this.api.face(image).then(({ face }) => {
        this.m.settings.face = face;
        this.view.draw();
      }),
    );
  }

  private tile(at: HTMLElement, key: HTMLElement, c: Channel) {
    this.picture(at, key, c.avatar, true, (image) =>
      this.api.channelFace(c.id, image).then((next) => {
        const now = this.m.channel(c.id);
        if (now) Object.assign(now, { avatar: undefined }, next);
        this.view.draw();
      }),
    );
  }

  /** A message's menu, as Ir's: 引用, 复制, and 撤回 for one's own or an admin. */
  message(at: HTMLElement, xy: MouseEvent) {
    const m = this.m,
      id = +at.dataset.log!,
      item = m.logs.find((x) => x.id === id);
    if (!item) return;
    const mine = item.user_id === m.user.id || can(m.user, "admin");
    const menu = pop(
      at,
      (!m.selected?.locked || m.joined ? row("quote", "reply", "引用") : "") +
        (item.text ? row("copy", "copy", "复制") : "") +
        (mine ? row("withdraw", "undo-2", "撤回") : ""),
      "menu",
      xy,
    )!;
    menu.onclick = (e) => {
      const b = target(e),
        a = b?.dataset.a;
      if (!b || (a === "withdraw" && !sure(b, "确认撤回"))) return;
      dismiss();
      if (a === "quote") this.actions.quote(id);
      if (a === "copy") void copy(item.text);
      if (a === "withdraw") void this.api.withdraw(item.channel_id, id).catch(this.actions.fail);
    };
  }

  private versionHtml() {
    const m = this.m,
      admin = can(m.user, "admin"),
      u = m.update;
    const raw = u?.current || (m.data.build_id ? "b." + m.data.build_id.slice(0, 7) : "");
    if (!raw && !admin) return "";
    const newer = Boolean(u?.available || u?.phase === "restarting");
    const spin = m.updatePending || u?.phase === "checking" || u?.phase === "downloading" || u?.phase === "restarting";
    if (newer && admin) {
      const pct = u?.phase === "downloading" && u.size ? Math.min(99, Math.floor(((u.got ?? 0) * 100) / u.size)) : null;
      const state = pct !== null ? `${pct}%` : u?.phase === "restarting" ? "重启中" : "";
      return `<button class="ln ln-ver-btn" type="button" data-open-page="update"><span class="mk">${icon("circle-arrow-up")}</span><span class="nm ver-nm"><span class="dot" data-q="bad"></span><span>版本</span></span>${state ? `<span class="ver-txt num">${state}</span>` : ""}<span class="ver-new num">${esc(u?.latest ?? "新版本")}</span>${icon("chevron-right", 14)}</button>`;
    }
    const failed = Boolean(m.updateError || (u?.phase === "failed" && u.error));
    const status = u?.phase === "checking" || m.updatePending ? "检查中" : failed ? "检查失败" : raw || "—";
    const canCheck = admin && (!u || Boolean(u.source));
    return `<div class="ln"><span class="mk">${icon("circle-arrow-up")}</span><span class="nm">${admin ? `<button class="ln-go" type="button" data-open-page="update"><span>版本</span></button>` : "版本"}</span><span class="ver-actions"><span class="ver-txt num${failed ? " err" : ""}"${failed && (m.updateError || u?.error) ? ` title="${esc(m.updateError || u?.error || "")}"` : ""}>${esc(status)}</span>${canCheck ? `<button class="key ver-key" type="button" data-ver-check aria-label="检查更新" title="检查更新"${spin ? " disabled" : ""}><span class="ic${spin ? " spin" : ""}">${icon("refresh", 14)}</span></button>` : ""}</span></div>`;
  }

  private downloadHtml() {
    if (isDesktopApp()) return "";
    const direct = appDownload();
    return `<div class="ln"><span class="mk">${icon("monitor-smartphone")}</span><span class="nm"><button class="ln-go" type="button" data-open-page="app"><span>下载应用</span>${icon("chevron-right", 14)}</button></span><span class="dl-actions"><a class="dl-gh" href="${RELEASES_URL}" target="_blank" rel="noreferrer" title="GitHub Releases">${githubMark(13)}<span>GitHub</span></a>${direct ? `<a class="dl-get" href="${esc(direct.url)}" title="下载 ${esc(direct.os)} 客户端">${icon("download", 13)}<span>下载</span></a>` : ""}</span></div>`;
  }

  refreshVersion() {
    const slot = document.querySelector<HTMLElement>("#pop [data-ver-slot]");
    if (slot) draw(slot, this.versionHtml());
  }

  /** One's own card: the name changed in place, then what is set in place. */
  devices(at: HTMLElement) {
    const a = this.audio,
      m = this.m;
    const looks = [icon("sun", 15), icon("moon", 15), icon("monitor", 15)];
    const hasAndroid = Boolean(androidBridge()?.getAudioRouteJson || androidBridge()?.setAudioRoute);
    const d = pop(
      at,
      `<div class="sheet-grip only-phone" data-sheet-grip aria-hidden="true"><span></span></div>` +
        card(
          m.user,
          `<button class="rename" id="rename" type="button" aria-label="改名"><span class="cut">${esc(m.user.name)}</span>${icon("pencil-line", 13)}</button><button class="key sheet-close only-phone" type="button" data-sheet-close aria-label="关闭" title="关闭">${icon("x", 18)}</button>`,
          "",
          `<div class="route-wrap${hasAndroid ? "" : " only-phone"}">${rule}${line("外放模式", '<div id="route-slot"></div>', "volume-2")}</div>` +
            (window.AudioWorkletNode
              ? rule +
                `<div class="ln meter-head"><span class="mk">${icon("mic")}</span><span class="nm">电平</span><span class="test" id="test"></span></div>` +
                '<i class="played" id="played"></i>' +
                scope(a)
              : "") +
            rule +
            line("麦克风", chooser("input", "麦克风"), "mic") +
            `<div class="not-phone">${line("扬声器", chooser("output", "扬声器"), "speaker")}</div>` +
            line("回声消除", toggle("echo", a.echo, "回声消除"), "ear") +
            line("降噪", toggle("ns", a.ns, "降噪"), "audio-lines") +
            line("提示音", slider("cue-volume", "提示音音量", a.cueVolume, 100) + toggle("cues", a.cues, "提示音"), "bell") +
            `<div class="not-phone">${line("说话", segments("ptt", "说话", Number(m.ptt), ["常开", "按住空格"]), "keyboard")}</div>` +
            rule +
            line(
              "主题",
              segments("theme", "主题", themes.indexOf(theme()), looks, ["浅色", "深色", "跟随系统"]),
              "sun-moon",
            ) +
            line("密码", '<span class="pw-keys"></span>', "lock") +
            line("登录链接", '<button class="act" type="button" id="issue">签发</button>', "link") +
            '<div id="issued"></div>' +
            rule +
            `<div data-ver-slot>${this.versionHtml()}</div>` +
            this.downloadHtml() +
            `<button class="out" id="out" type="button">${icon("log-out", 14)}<span data-label>退出登录</span></button>`,
          true,
        ),
      "card wide sound-sheet",
    );
    if (!d) return;
    if (phone.matches) this.bindSheet(d);
    this.bindOutputMode(d);
    this.view.tracks.bind();
    d.addEventListener("click", (e) => {
      const b = target(e);
      if (!b) return;
      if ("sheetClose" in b.dataset) {
        dismiss();
        return;
      }
      if (b.dataset.openPage) {
        this.actions.openPage(b.dataset.openPage);
        return;
      }
      if ("verCheck" in b.dataset) {
        this.actions.checkUpdate();
      }
    });
    if ($("#scope", d)) {
      bindScope(d, a, () => this.keep());
      this.test(d);
    }
    this.account(d, m.user.id);
    const out = $("#out", d);
    out.onclick = () => {
      if (sure(out, "再次点击以退出")) this.actions.logout();
    };
    $("#face", d).onclick = () =>
      this.picture(at, $("#face", d), m.user.avatar, false, (image) =>
        this.api.avatar(image).then(({ user }) => this.own(user)),
      );
    const rename = $("#rename", d);
    rename.onclick = () =>
      this.naming(rename, m.user.name, "名字", (name) => {
        void this.api
          .rename(name)
          .then(({ user }) => {
            this.own(user);
            $("span", rename).textContent = user.name;
          })
          .catch(this.actions.fail);
      });
    for (const key of ["echo", "ns"] as const) {
      const b = $(`[data-sw=${key}]`, d);
      b.onclick = () => {
        a[key] = !a[key];
        void a.replaceMic();
        b.setAttribute("aria-checked", String(a[key]));
        this.keep();
      };
    }
    const cues = $("[data-sw=cues]", d);
    cues.onclick = () => {
      a.cues = !a.cues;
      cues.setAttribute("aria-checked", String(a.cues));
      volume.disabled = !a.cues;
      a.cue("mic_on");
      this.keep();
    };
    const volume = $<HTMLInputElement>("#cue-volume", d);
    volume.disabled = !a.cues;
    volume.oninput = () => {
      a.cueVolume = volume.valueAsNumber;
      volume.style.setProperty("--p", a.cueVolume + "%");
    };
    // Let go of, it is heard as it now is.
    volume.onchange = () => {
      this.keep();
      void a.tryCue("mic_on").catch(() => {});
    };
    this.segment($("[data-seg=ptt]", d), (i) => {
      this.actions.ptt(i === 1);
      this.keep();
    });
    this.segment($("[data-seg=theme]", d), (i) => {
      setTheme(themes[i]);
      this.view.tracks.bind();
    });
    const options = (kind: MediaDeviceKind): Option[] => {
      const list = this.inputs.filter((i) => i.kind === kind && i.deviceId && i.deviceId !== "default");
      return [
        { value: "", label: "系统默认" },
        ...list.map((i, n) => ({ value: i.deviceId, label: i.label || `设备 ${n + 1}` })),
      ];
    };
    const output = $<HTMLButtonElement>("[data-choose=output]", d);
    this.redraw = [
      choose(
        $("[data-choose=input]", d),
        () => options("audioinput"),
        () => a.device,
        (id) => {
          a.device = id;
          this.keep();
          void a.replaceMic();
        },
      ),
      choose(
        output,
        () => options("audiooutput"),
        () => a.output,
        (id) =>
          void a
            .setOutput(id)
            .then(() => this.keep())
            .catch(this.actions.fail)
            .finally(() => this.redraw.forEach((draw) => draw())),
      ),
    ];
    output.disabled = !("setSinkId" in HTMLMediaElement.prototype);
    void navigator.mediaDevices
      ?.enumerateDevices()
      .then((list) => this.devicesList(list))
      .catch(() => {});
  }

  private bindOutputMode(d: HTMLElement) {
    const slot = d.querySelector<HTMLElement>("#route-slot");
    if (!slot) return;
    const render = () => {
      const bridge = androidBridge();
      if (bridge?.getAudioRouteJson || bridge?.setAudioRoute) {
        let route: { mode?: string; earpiece?: boolean; headset?: boolean } = {};
        try {
          route = JSON.parse(bridge.getAudioRouteJson?.() || "{}");
        } catch {}
        const items: { mode: string; label: string }[] = [
          { mode: "media", label: "扬声器" },
          { mode: "call_speaker", label: "电话外放" },
        ];
        if (route.earpiece !== false) items.push({ mode: "call_earpiece", label: "听筒" });
        if (route.headset || route.mode === "call_headset") items.push({ mode: "call_headset", label: "耳机" });
        const current =
          route.mode === "call_auto"
            ? route.headset
              ? "call_headset"
              : "call_speaker"
            : route.mode || (this.mobileSpeakerMode === "call" ? "call_speaker" : "media");
        const index = Math.max(
          0,
          items.findIndex((item) => item.mode === current),
        );
        draw(
          slot,
          segments(
            "output-mode",
            "外放模式",
            index,
            items.map((item) => item.label),
          ),
        );
        this.segment($("[data-seg=output-mode]", slot), (i) => {
          const picked = items[i]?.mode ?? "media";
          bridge.setAudioRoute?.(picked);
          this.setSpeakerMode(picked === "media" ? "media" : "call");
          render();
        });
        return;
      }
      const index = this.mobileSpeakerMode === "call" ? 1 : 0;
      draw(slot, segments("output-mode", "外放模式", index, ["扬声器", "电话"]));
      this.segment($("[data-seg=output-mode]", slot), (i) => {
        this.setSpeakerMode(i === 1 ? "call" : "media");
        render();
      });
    };
    render();
    const onRoute = () => {
      if (d.isConnected && !d.inert) render();
    };
    window.addEventListener("tsugu:android-route", onRoute);
    d.addEventListener("close", () => window.removeEventListener("tsugu:android-route", onRoute));
  }

  private bindSheet(d: HTMLElement) {
    d.style.left = "";
    d.style.top = "";
    d.style.maxHeight = "";
    d.style.transformOrigin = "bottom center";
    const scrim = document.createElement("div");
    scrim.className = "sheet-scrim only-phone";
    scrim.setAttribute("aria-hidden", "true");
    d.before(scrim);
    d.addEventListener("close", () => {
      scrim.dataset.closed = "";
      window.setTimeout(() => scrim.remove(), reduced() ? 0 : 150);
    });
    const grip = d.querySelector<HTMLElement>("[data-sheet-grip]");
    if (grip) {
      let startY = 0,
        dy = 0;
      grip.onpointerdown = (e) => {
        if (e.button) return;
        e.preventDefault();
        startY = e.clientY;
        dy = 0;
        grip.setPointerCapture(e.pointerId);
        d.classList.add("dragging");
        grip.onpointermove = (ev) => {
          dy = ev.clientY - startY;
          d.style.transform = dy > 0 ? `translateY(${dy}px)` : `translateY(${Math.max(-16, dy * 0.2)}px)`;
        };
      };
      const finish = () => {
        if (!grip.onpointermove) return;
        grip.onpointermove = null;
        d.classList.remove("dragging");
        d.style.transform = "";
        if (dy > 56) dismiss();
        else if (dy < -32) d.classList.add("expanded");
        else if (dy > 24 && d.classList.contains("expanded")) d.classList.remove("expanded");
      };
      grip.onlostpointercapture = finish;
      grip.onpointercancel = finish;
    }
    let touchStartX = 0,
      touchStartY = 0,
      touchDy = 0,
      pulling = false,
      eligible = false;
    d.addEventListener(
      "touchstart",
      (e) => {
        const el = e.target as HTMLElement;
        eligible =
          d.scrollTop <= 0 &&
          !el.closest("[data-sheet-grip],input[type=range],.scope i,.seg,.sw");
        pulling = false;
        touchDy = 0;
        if (eligible && e.touches.length === 1) {
          touchStartX = e.touches[0].clientX;
          touchStartY = e.touches[0].clientY;
        }
      },
      { passive: true },
    );
    d.addEventListener(
      "touchmove",
      (e) => {
        if (!eligible || e.touches.length !== 1) return;
        const dx = e.touches[0].clientX - touchStartX,
          dy = e.touches[0].clientY - touchStartY;
        if (!pulling) {
          if (d.scrollTop > 0 || dy < -6 || Math.abs(dx) > Math.abs(dy)) {
            eligible = false;
            return;
          }
          if (dy > 10) {
            pulling = true;
            d.classList.add("dragging");
          }
        }
        if (pulling) {
          if (e.cancelable) e.preventDefault();
          touchDy = Math.max(0, dy);
          d.style.transform = `translateY(${touchDy}px)`;
        }
      },
      { passive: false },
    );
    const endTouch = () => {
      if (!pulling) return;
      pulling = false;
      eligible = false;
      d.classList.remove("dragging");
      d.style.transform = "";
      if (touchDy > 56) dismiss();
    };
    d.addEventListener("touchend", endTouch, { passive: true });
    d.addEventListener("touchcancel", endTouch, { passive: true });
  }

  // One's own ways back in: a password under one's name, or a link for another device.
  private account(d: HTMLElement, id: string) {
    const keys = $(".pw-keys", d);
    const row = keys.closest<HTMLElement>(".ln")!;
    const key = (act: string, name: string) =>
      `<button class="act" type="button" data-pw="${act}"><span data-label>${name}</span></button>`;
    let set = false;
    const show = () => (keys.innerHTML = set ? key("clear", "移除") + key("edit", "修改") : key("edit", "设置"));
    keys.innerHTML = '<span class="val">读取中</span>';
    const fail = this.actions.fail;
    void this.api.hasPassword().then(
      (state) => {
        set = state.set;
        show();
      },
      (err) => {
        keys.innerHTML = "";
        fail(err);
      },
    );
    const save = (password: string) =>
      this.api.password(password).then(() => {
        set = !!password;
        show();
        notice(password ? "密码已保存" : "密码已移除");
      });
    const edit = () => {
      const form = document.createElement("form");
      form.className = "ln pw";
      form.innerHTML = `<div class="pw-row"><input class="field" type="password" placeholder="至少 4 位新密码" aria-label="新密码" autocomplete="new-password" minlength="4" maxlength="128" required><button class="act" type="button" data-pw-eye aria-label="显示密码">显示</button><button class="act" type="button" data-pw-cancel>取消</button><button class="act primary" type="submit">保存</button></div><p class="pw-err" role="alert" hidden></p>`;
      row.hidden = true;
      row.after(form);
      const close = () => {
        form.remove();
        row.hidden = false;
      };
      const input = $<HTMLInputElement>("input", form);
      const eye = $<HTMLButtonElement>("[data-pw-eye]", form);
      const cancel = $<HTMLButtonElement>("[data-pw-cancel]", form);
      const submitBtn = $<HTMLButtonElement>("button[type=submit]", form);
      const errEl = $<HTMLElement>(".pw-err", form);
      eye.onclick = () => {
        const shown = input.type === "text";
        input.type = shown ? "password" : "text";
        eye.textContent = shown ? "显示" : "隐藏";
        eye.setAttribute("aria-label", shown ? "显示密码" : "隐藏密码");
        input.focus();
      };
      cancel.onclick = close;
      input.focus();
      input.onkeydown = (e) => {
        e.stopPropagation();
        if (e.key === "Escape") close();
      };
      form.onsubmit = (e) => {
        e.preventDefault();
        if (submitBtn.disabled) return;
        errEl.hidden = true;
        errEl.textContent = "";
        submitBtn.disabled = true;
        void save(input.value).then(close, (err) => {
          submitBtn.disabled = false;
          errEl.textContent = err instanceof Fault ? err.message : "保存失败，请重试";
          errEl.hidden = false;
        });
      };
    };
    keys.onclick = (e) => {
      const b = target(e);
      if (b?.dataset.pw === "edit") edit();
      if (b?.dataset.pw === "clear" && sure(b, "确认移除")) void save("").catch(fail);
    };
    const slot = $("#issued", d);
    $("#issue", d).onclick = () =>
      void this.api.issue({ user_id: id }).then(({ token }) => {
        slot.innerHTML = issued(loginUrl(token));
      }, fail);
    slot.onclick = (e) => {
      const b = target(e);
      if (!b || !("copy" in b.dataset)) return;
      void copy($("code", slot).textContent!, () => (b.innerHTML = icon("check", 14)));
    };
  }

  // Five seconds of one's own voice, heard back as it goes out or as it came in.
  private test(d: HTMLElement) {
    const a = this.audio,
      keys = $("#test", d),
      played = $("#played", d);
    const key = (id: string, inner: string, name: string) =>
      `<button class="key" type="button" data-test="${id}" aria-label="${name}" title="${name}">${inner}</button>`;
    const show = ({ phase, progress, mode, error }: MicTestState) => {
      if (d.inert) return;
      const recording = phase === "starting" || phase === "recording",
        ready = phase === "ready" || phase === "playing";
      draw(
        keys,
        recording
          ? `<span class="val num">${phase === "starting" ? "" : Math.max(1, Math.ceil(5 * (1 - progress))) + " 秒"}</span>` +
              key("stop", icon("square", 12), "停止")
          : ready
            ? segments("heard", "回放", modes.indexOf(mode), ["处理后", "原声"]) +
              key("start", icon("rotate-ccw", 14), "重录")
            : `<button class="act test-pill" type="button" data-test="start" aria-label="试麦" title="试麦"><i class="test-dot"></i><span>试麦</span></button>`,
      );
      played.className = "played" + (phase === "recording" ? " rec" : phase === "playing" ? " on" : "");
      played.style.setProperty("--p", String(progress));
      if (phase === "error") this.actions.fail(new Fault("mic_test", error || "无法试麦"));
    };
    const modes: MicTestMode[] = ["processed", "raw"];
    const idle: MicTestState = { phase: "stopped", progress: 0, mode: "processed" };
    let phase = idle.phase,
      open = false;
    keys.onclick = (e) => {
      const b = target(e);
      if (!b) return;
      if (b.dataset.index) return a.playTest(modes[+b.dataset.index]);
      if (b.dataset.test === "stop") return a.stopTest();
      open ||= !!this.m.room && this.m.controls.mic;
      a.testMic((state) => {
        // What was just said is played at once, as the others would hear it.
        const done = phase === "recording" && state.phase === "ready";
        phase = state.phase;
        show(state);
        if (done && !d.inert) a.playTest("processed");
      });
    };
    d.addEventListener("close", () => {
      a.stopTest();
      // A test in a call mutes it, and leaves it so.
      if (open && this.m.room && !this.m.controls.mic) notice("已静音");
    });
    show(idle);
  }

  devicesList(list: MediaDeviceInfo[]) {
    this.inputs = list;
    if ($("#pop [data-choose=input]")) this.redraw.forEach((draw) => draw());
  }
}
