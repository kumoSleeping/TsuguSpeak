import { can, type api as endpoints, type Member, type Channel } from "./api";
import type { AudioEngine } from "./audio";
import type { Model } from "./model";
import type { View } from "./view";
import { networkDetails } from "./settings";
import { icon, type Icon } from "./icon";
import { $, all, choices, dismiss, esc, face, pop, pref, select, slider, toggle } from "./ui";

const item = (id: string, i: Icon, name: string) =>
  `<button class="item" data-a="${id}">${icon(i, 15)}<span>${name}</span></button>`;
const line = (name: string, value: string) => `<div class="line"><span>${name}</span>${value}</div>`;
const submit = (text: string) => `<div class="keys"><button class="solid">${text}</button></div>`;
const selectTarget = (e: MouseEvent) => (e.target as HTMLElement).closest("button");
type Actions = {
  join: (id: string, password?: string, route?: string) => void;
  move: (id: string, to: string) => void;
  leave: () => void;
  look: (id: string) => void;
  fail: (err: unknown) => void;
  ptt: (enabled: boolean) => void;
  logout: () => void;
};

export class Panels {
  constructor(
    private m: Model,
    private view: View,
    private audio: AudioEngine,
    private api: typeof endpoints,
    private actions: Actions,
  ) {}

  password(c: Channel, wrong: boolean) {
    const at = $("#enter");
    if (!at) return;
    if (!$("#pw")) {
      dismiss();
      const d = pop(
        at,
        `<form id="unlock"><div class="card-h"><div class="n cut">${esc(c.name)}</div></div>
        <div class="box"><input id="pw" type="password" placeholder="密码" aria-label="密码" autocomplete="off" required>
        <button class="solid">加入</button></div></form>`,
        "wide",
      )!;
      $("form", d).onsubmit = (e) => {
        e.preventDefault();
        this.actions.join(c.id, $<HTMLInputElement>("#pw").value);
      };
    }
    const input = $<HTMLInputElement>("#pw");
    input.setAttribute("aria-invalid", String(wrong));
    input.focus();
    input.select();
  }

  menu(at: HTMLElement, c: Channel, click: MouseEvent) {
    const m = this.m,
      here = m.me.channel_id === c.id,
      voice = c.type === 3;
    const admin = can(m.user, "admin"),
      member = can(m.user, "member");
    let menu =
      voice && m.media !== "other" ? (here ? item("leave", "log-out", "离开") : item("join", "log-in", "加入")) : "";
    if (member) {
      menu += item("name", "pencil", "改名") + item("create", "message-square-plus", "新建频道");
      if (voice) menu += item("edit", "settings-2", "频道设置");
    }
    if (c.id !== "hall" && admin) {
      if (voice) {
        menu += item("password", "lock", c.locked ? "更换密码" : "设置密码");
        if (c.locked) menu += item("clear", "lock", "清除密码");
      }
      menu += item("delete", "trash", "删除");
    }
    if (!menu) return;
    const el = pop(at, menu, "menu", click)!;
    el.onclick = (e) => {
      const b = selectTarget(e);
      if (!b) return;
      const a = b.dataset.a;
      if ((a === "delete" || a === "clear") && !b.classList.contains("sure")) {
        b.classList.add("sure");
        $("span", b).textContent = a === "delete" ? "确认删除" : "确认清除";
        return;
      }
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

  private rename(at: HTMLElement, c: Channel) {
    const input = document.createElement("input"),
      label = $(".cut", at);
    input.id = "naming";
    input.value = c.name;
    input.maxLength = 64;
    input.setAttribute("aria-label", c.type === 3 ? "频道名" : "分类名");
    label.replaceWith(input);
    input.focus();
    input.select();
    input.onclick = (e) => e.stopPropagation();
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === "Enter" || e.key === "Escape") {
        e.preventDefault();
        if (e.key === "Escape") input.value = c.name;
        input.blur();
      }
    };
    input.onblur = () => {
      const name = input.value.trim();
      input.replaceWith(label);
      this.view.tree();
      if (name && name !== c.name) void this.api.update(c.id, { name }).catch(this.actions.fail);
    };
  }

  private updatePassword(at: HTMLElement, c: Channel) {
    const el = pop(
      at,
      `<form id="setpw">${line("新密码", '<input type="password" aria-label="新密码" autocomplete="new-password" maxlength="64" required>')}${submit("保存")}</form>`,
    )!;
    const field = $<HTMLInputElement>("input", el);
    field.focus();
    $("form", el).onsubmit = (e) => {
      e.preventDefault();
      void this.api.update(c.id, { password: field.value }).catch(this.actions.fail);
      field.value = "";
      dismiss();
    };
  }

  add(at: HTMLElement) {
    const d = pop(
      at,
      item("create", "message-square-plus", "新建频道") + item("group", "folder-plus", "新建分类"),
      "menu",
    );
    if (!d) return;
    d.onclick = (e) => {
      const b = selectTarget(e);
      if (!b) return;
      dismiss();
      this.editor(at, b.dataset.a === "group" ? 2 : 3, this.m.selected?.parent_id ?? "");
    };
  }

  private editor(at: HTMLElement, type: 2 | 3, parent: string, c?: Channel) {
    const m = this.m,
      voice = type === 3,
      admin = can(m.user, "admin");
    const name = voice ? "频道名" : "分类名";
    let fields = line(
      name,
      `<input id="title" aria-label="${name}" maxlength="64" value="${esc(c?.name ?? "")}" required>`,
    );
    if (voice) {
      fields +=
        line("分类", select("category", "分类")) +
        line("说明", `<input id="desc" aria-label="说明" maxlength="256" value="${esc(c?.desc ?? "")}">`);
      if (admin) {
        fields += line(
          "成员上限",
          `<input id="max" type="number" aria-label="成员上限" value="${c?.max_users ?? 12}" min="1" required>`,
        );
        fields += line(
          "码率",
          `<input id="bitrate" type="number" aria-label="码率" value="${c?.bitrate_kbps ?? 48}" min="8" required> kbps`,
        );
      }
    }
    const el = pop(at, `<form>${fields}${submit(c ? "保存" : "新建")}</form>`, "wide")!;
    if (voice) {
      const select = $<HTMLSelectElement>("#category");
      select.add(new Option("顶层", ""));
      for (const group of m.channels.filter((c) => c.type === 2)) select.add(new Option(group.name, group.id));
      select.value = parent;
    }
    $("#title").focus();
    $("form", el).onsubmit = (e) => {
      e.preventDefault();
      const value = (id: string) => $<HTMLInputElement>("#" + id, el).value.trim();
      const data = {
        name: value("title"),
        ...(voice
          ? {
              parent_id: value("category"),
              desc: value("desc"),
              ...(admin ? { max_users: +value("max"), bitrate_kbps: +value("bitrate") } : {}),
            }
          : {}),
      };
      const result = c
        ? this.api.update(c.id, data)
        : this.api.create(m.selected?.guild_id ?? "default", { ...data, type });
      const button = $<HTMLButtonElement>("button", el);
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

  routes(at: HTMLElement) {
    const m = this.m,
      current = m.route || (m.room ? m.me.route_id : m.settings.default_route_id);
    const d = pop(
      at,
      m.settings.routes
        .filter((r) => r.enabled)
        .map(
          (r) =>
            `<button class="item" data-line="${esc(r.id)}">${esc(r.name)}<span class="end num">${r.id === current ? (m.ms ?? "—") + " ms" : ""}</span>
      <span class="tick">${r.id === current ? icon("check", 15) : ""}</span></button>`,
        )
        .join("") + `<div class="media-network">${networkDetails(m)}</div>`,
      "menu network-panel",
    );
    if (d)
      d.onclick = (e) => {
        const route = selectTarget(e)?.dataset.line;
        if (!route) return;
        dismiss();
        if (m.room) this.actions.join(m.room.id, "", route);
        else m.route = route;
        this.view.draw();
      };
  }

  facts(at: HTMLElement) {
    const d = pop(at, "");
    if (!d) return;
    this.view.facts(d);
    const c = this.m.view;
    d.onclick = (e) => {
      const b = selectTarget(e);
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
    const d = pop(
      at,
      `<div class="card-h">${face(p.id, p.seed)}<div class="cut"><div class="n cut">${esc(p.name)}</div>
      <div class="xs num" style="color:var(--ink-3)">${esc(m.channel(p.channel_id)?.name ?? "")}　${p.ms} ms</div></div></div>
      ${line("音量", slider("vol", "音量", volume, 200) + `<span class="v num">${volume}%</span>`)}
      <div class="keys"><button id="hush">${hush ? "取消屏蔽" : "屏蔽"}</button>
      ${pull ? `<button id="pull" class="solid">拉到${esc(to.name)}</button>` : ""}
      ${admin && !p.master ? `<button id="gag">${p.gagged ? "解除禁言" : "禁言"}</button><button id="kick">移出</button>` : ""}</div>`,
    );
    if (!d) return;
    this.view.tracks.bind();
    const vol = $<HTMLInputElement>("#vol", d);
    vol.oninput = () => {
      const volume = vol.valueAsNumber;
      vol.style.setProperty("--p", volume / 2 + "%");
      $(".v", d).textContent = volume + "%";
      this.audio.set(p.id, { volume });
      this.view.draw();
    };
    d.onclick = (e) => {
      const b = selectTarget(e);
      if (!b) return;
      if (b.id === "kick" && !b.classList.contains("sure")) {
        b.classList.add("sure");
        b.textContent = "确认移出";
        return;
      }
      dismiss();
      if (b.id === "hush") this.audio.set(p.id, { hush: !hush });
      if (b.id === "pull" && to) this.actions.move(p.id, to.id);
      if (b.id === "kick") void this.api.kick(p.id).catch(this.actions.fail);
      if (b.id === "gag") void this.api.gag(p.id, !p.gagged).catch(this.actions.fail);
      this.view.draw();
    };
  }

  devices(at: HTMLElement) {
    const a = this.audio,
      m = this.m;
    const theme = document.documentElement.dataset.theme === "dark";
    const d = pop(
      at,
      line("麦克风", select("input", "麦克风")) +
        line("扬声器", select("output", "扬声器")) +
        line("模式", choices("mode", Number(a.echo), ["耳机通透", "外放防回声"])) +
        line("回声消除", toggle("echo", a.echo, "回声消除")) +
        line("降噪", choices("ns", Number(a.ns), ["关", "标准"])) +
        line("说话", choices("ptt", Number(m.ptt), ["自动", "按住空格"])) +
        line("门限", `<div class="gate"><i id="meter"></i>${slider("gate", "门限", a.threshold, 100)}</div>`) +
        line("自动增益", toggle("agc", a.agc, "自动增益")) +
        line("防爆限幅", toggle("limit", a.limit, "防爆限幅")) +
        line("主题", choices("theme", Number(theme), ["浅色", "深色"])) +
        `<form id="rename">${line("昵称", `<input class="edit" aria-label="昵称" maxlength="64" value="${esc(m.user.name)}" required><button class="act">保存</button>`)}</form>
      <div class="line" style="justify-content:flex-end"><button class="act" id="out">退出会话</button></div>`,
      "wide",
    );
    if (!d) return;
    $("#out", d).onclick = this.actions.logout;
    $("#rename", d).onsubmit = (e) => {
      e.preventDefault();
      const value = $<HTMLInputElement>("#rename input", d).value.trim();
      void this.api
        .session(value)
        .then(({ user }) => {
          m.data.me = user;
          const p = m.member(user.id);
          if (p) Object.assign(p, user);
          dismiss();
          this.view.draw();
        })
        .catch(this.actions.fail);
    };
    const gate = $<HTMLInputElement>("#gate", d);
    gate.oninput = () => a.setGate(gate.valueAsNumber);
    const syncMode = () => {
      for (const opt of ["agc", "echo", "limit"] as const)
        $(`[data-sw=${opt}]`, d).setAttribute("aria-checked", String(a[opt]));
      for (const b of all("[data-pl=mode] button", d))
        b.setAttribute("aria-checked", String(!a.agc && Number(b.dataset.index) === Number(a.echo)));
    };
    syncMode();
    for (const opt of ["agc", "echo", "limit"] as const) {
      $(`[data-sw=${opt}]`, d).onclick = () => {
        if (opt === "limit") a.setLimit(!a.limit);
        else {
          a[opt] = !a[opt];
          void a.replaceMic();
        }
        syncMode();
      };
    }
    for (const group of all("[data-pl]", d)) {
      group.onclick = (e) => {
        const b = selectTarget(e);
        if (!b) return;
        const on = b.dataset.index === "1";
        for (const x of all("button", group)) x.setAttribute("aria-checked", String(b === x));
        switch (group.dataset.pl) {
          case "theme": {
            const value = on ? "dark" : "light";
            document.documentElement.dataset.theme = value;
            pref("theme", value);
            this.view.tracks.bind();
            break;
          }
          case "mode":
            a.echo = on;
            a.agc = false;
            if (!on) {
              gate.value = "0";
              a.threshold = 0;
            }
            syncMode();
            void a.replaceMic();
            break;
          case "ns":
            a.ns = on;
            void a.replaceMic();
            break;
          case "ptt":
            this.actions.ptt(on);
            break;
        }
      };
    }
    const input = $<HTMLSelectElement>("#input", d),
      output = $<HTMLSelectElement>("#output", d);
    this.devicesList([]);
    void navigator.mediaDevices
      ?.enumerateDevices()
      .then((list) => this.devicesList(list))
      .catch(() => {});
    input.onchange = () => {
      a.device = input.value;
      void a.replaceMic();
    };
    output.onchange = () =>
      void a.setOutput(output.value).catch((err) => {
        output.value = a.output;
        this.actions.fail(err);
      });
  }

  devicesList(list: MediaDeviceInfo[]) {
    const input = $<HTMLSelectElement>("#pop #input"),
      output = $<HTMLSelectElement>("#pop #output");
    if (!input || !output) return;
    for (const el of [input, output]) el.replaceChildren(new Option("系统默认", ""));
    for (const item of list) {
      if (!item.deviceId || item.deviceId === "default" || item.kind === "videoinput") continue;
      const el = item.kind === "audioinput" ? input : output;
      el.add(new Option(item.label || "设备 " + el.options.length, item.deviceId));
    }
    input.value = this.audio.device;
    output.value = this.audio.output;
    input.disabled = !list.some((d) => d.kind === "audioinput");
    output.disabled = !("setSinkId" in HTMLMediaElement.prototype);
  }
}
