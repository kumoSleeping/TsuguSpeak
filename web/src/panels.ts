import { can, Fault, type api as endpoints, type Member, type Channel, type User } from "./api";
import { copy } from "./chat";
import { crop, pick } from "./picture";
import type { AudioEngine, MicTestMode, MicTestState } from "./audio";
import type { Model } from "./model";
import type { View } from "./view";
import { bitrates } from "./settings";
import { icon, type Icon } from "./icon";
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
  line,
  list,
  notice,
  pop,
  pref,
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
  fail: (err: unknown) => void;
  ptt: (enabled: boolean) => void;
  logout: () => void;
  quote: (id: number) => void;
};

// What is kept on this device of the sound settings.
const kept = ["device", "output", "ns", "echo", "cues", "cueVolume"] as const;

export class Panels {
  private redraw: (() => void)[] = [];
  private inputs: MediaDeviceInfo[] = [];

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
      const { enabled, auto, thresholdDb } = saved.expander ?? {};
      if (typeof enabled === "boolean" && typeof auto === "boolean" && Number.isFinite(thresholdDb))
        audio.setExpander({ enabled, auto, thresholdDb: Math.max(-60, Math.min(-12, thresholdDb)) });
    } catch {}
  }

  private keep() {
    const { m, audio } = this;
    const values = {
      ...Object.fromEntries(kept.map((key) => [key, audio[key]])),
      // The one chosen, though another stands in while it is unplugged.
      device: audio.preferredDevice,
      output: audio.preferredOutput,
    };
    pref("audio", JSON.stringify({ ...values, expander: audio.expander, ptt: m.ptt }));
  }

  toggleCues() {
    this.audio.cues = !this.audio.cues;
    if (this.audio.cues) this.audio.cue("mic_on");
    this.keep();
    this.view.draw();
  }

  password(c: Channel, wrong: boolean) {
    const at = $("#enter button");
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
    if (c.id !== "hall" && admin) {
      if (voice) {
        menu += row("password", "lock", c.locked ? "更换密码" : "设置密码");
        if (c.locked) menu += row("clear", "lock", "清除密码");
      }
      menu += row("delete", "trash", "删除");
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
          this.editor(at, 3, voice ? c.parent_id : c.id);
          break;
        case "edit":
          this.editor(at, 3, c.parent_id, c);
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
    const d = pop(
      at,
      row("create", "message-square-plus", "新建频道") + row("group", "folder-plus", "新建群组"),
      "menu",
    );
    if (!d) return;
    d.onclick = (e) => {
      const b = target(e);
      if (!b) return;
      dismiss();
      this.editor(at, b.dataset.a === "group" ? 2 : 3, this.m.selected?.parent_id ?? "");
    };
  }

  private editor(at: HTMLElement, type: 2 | 3, parent: string, c?: Channel) {
    const m = this.m,
      voice = type === 3,
      admin = can(m.user, "admin");
    let kbps = c?.bitrate_kbps ?? 48;
    const name = voice ? "频道名" : "群组名";
    let fields = line("名字", field("title", name, c?.name, 'maxlength="64" required'));
    if (voice) {
      fields +=
        line("群组", chooser("category", "群组")) + line("说明", field("desc", "说明", c?.desc, 'maxlength="256"'));
      if (admin)
        fields +=
          line("上限", field("max", "上限", c?.max_users ?? 12, 'type="number" min="1" required')) +
          line("码率", segments("bitrate", "码率", bitrates.indexOf(kbps), bitrates.map(String)));
    }
    const el = pop(at, `<form>${fields}${submit(c ? "保存" : "新建")}</form>`, "pad wide")!;
    if (voice) {
      const groups = [
        { value: "", label: "无" },
        ...m.channels.filter((c) => c.type === 2).map((c) => ({ value: c.id, label: c.name })),
      ];
      choose(
        $("[data-choose=category]", el),
        () => groups,
        () => parent,
        (id) => (parent = id),
      );
      const rate = $("[data-seg=bitrate]", el);
      if (rate) this.segment(rate, (i) => (kbps = bitrates[i]));
    }
    $("#title").focus();
    $("form", el).onsubmit = (e) => {
      e.preventDefault();
      const value = (id: string) => $<HTMLInputElement>("#" + id, el).value.trim();
      const data = {
        name: value("title"),
        ...(voice
          ? {
              parent_id: parent,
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
          m.folded.delete(next.parent_id);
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
      current = m.route || (m.room ? m.me.route_id : m.settings.default_route_id);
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
        `${line("音量", `${slider("vol", "音量", volume, 200)}<span class="val num">${volume}%</span>`)}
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
      (m.joined ? row("quote", "reply", "引用") : "") +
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

  /** One's own card: the name changed in place, then what is set in place. */
  devices(at: HTMLElement) {
    const a = this.audio,
      m = this.m;
    const looks = [icon("sun", 15), icon("moon", 15), icon("monitor", 15)];
    const d = pop(
      at,
      card(
        m.user,
        `<button class="rename" id="rename" aria-label="改名"><span class="cut">${esc(m.user.name)}</span>${icon("pencil-line", 13)}</button>`,
        "",
        rule +
          line("麦克风", chooser("input", "麦克风"), "mic") +
          line("扬声器", chooser("output", "扬声器"), "speaker") +
          line("提示音", slider("cue-volume", "提示音音量", a.cueVolume, 100) + toggle("cues", a.cues, "提示音"), "bell") +
          rule +
          line("回声消除", toggle("echo", a.echo, "回声消除"), "ear") +
          line("降噪", toggle("ns", a.ns, "降噪"), "audio-lines") +
          `<div class="not-phone">${line("说话", segments("ptt", "说话", Number(m.ptt), ["常开", "按住空格"]), "keyboard")}</div>` +
          (window.AudioWorkletNode
            ? rule + scope(a) + line("试麦", '<span class="test" id="test"></span>', "mic") + '<i class="played" id="played"></i>'
            : "") +
          rule +
          line(
            "主题",
            segments("theme", "主题", themes.indexOf(theme()), looks, ["浅色", "深色", "跟随系统"]),
            "sun-moon",
          ) +
          `<button class="out" id="out">${icon("log-out", 14)}<span data-label>退出登录</span></button>`,
        true,
      ),
      "card wide",
    );
    if (!d) return;
    this.view.tracks.bind();
    if ($("#scope", d)) {
      bindScope(d, a, () => this.keep());
      this.test(d);
    }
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
            : key("start", "<i></i>", "录音"),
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
