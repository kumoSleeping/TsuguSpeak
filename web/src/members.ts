import { can, type Account, type LoginRequest, type api as endpoints } from "./api";
import { icon } from "./icon";
import type { Model } from "./model";
import { block, field, settle } from "./settings";
import { $, chooser, dismiss, esc, face, list, pop, sure, toggle, type Option } from "./ui";

const date = (time: number) =>
  new Date(time).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
const device = (name: string) => esc(name.replace("Macintosh", "macOS") || "未知设备");
const disc = (name: string) =>
  `<span class="disc">${icon(/iPhone|iPad|Android/.test(name) ? "smartphone" : "laptop", 18)}</span>`;

/** Ir's FoldCard. end: a control over its head's right end; no body: nothing to open. */
function fold(m: Model, id: string, head: string, body: string, end = "") {
  const open = !!body && m.opened.has(id);
  return `<div class="fold${open ? " on" : ""}" data-fold="${esc(id)}">
    <button class="fold-h" aria-expanded="${open}"${body ? "" : " disabled"}>${head}${body ? `<span class="chev">${icon("chevron-right", 14)}</span>` : ""}</button>${end}
    <div class="fold-b"><div>${body}</div></div></div>`;
}
const words = (name: string, sub: string) =>
  `<span class="two"><span class="cut">${name}</span><span class="cut xs num">${sub}</span></span>`;

// An approved application is a new member, or one more device of a member.
function identities(m: Model): Option[] {
  const own = m.accounts.filter((a) => !a.admin || m.user.master || a.id === m.user.id);
  const twice = (name: string) => own.filter((a) => a.name === name).length > 1;
  return [
    { value: "", label: "新成员" },
    ...own.map((a) => ({
      value: a.id,
      label: a.name,
      hint: twice(a.name) ? a.id.slice(-4) : a.master ? "Master" : a.admin ? "管理员" : "",
    })),
  ];
}

function application(r: LoginRequest, m: Model) {
  const open = !!m.queue?.open,
    options = identities(m);
  const picked = options.find((o) => o.value === (m.bindings.get(r.id) ?? "")) ?? options[0];
  return `<div class="request-row" data-request="${esc(r.id)}">${face(r.id, r.id)}${words(esc(r.name), `${device(r.device)}　${date(r.created_at)}`)}
    <span class="v">${open && options.length > 1 ? chooser(r.id, "批准为", picked.label) : ""}
    <button class="act" data-deny="${esc(r.id)}">${open ? "拒绝" : "删除"}</button><button class="act go" data-allow="${esc(r.id)}"${open ? "" : " disabled"}>批准</button></span></div>`;
}

function account(a: Account, m: Model) {
  const own = m.user.id === a.id,
    sessions = a.sessions ?? [];
  const label = a.master ? "Master" : a.admin ? "管理员" : "";
  const role =
    m.user.master && !a.master && !own ? field("设为管理员", toggle("role", !!a.admin, "设为管理员 " + a.name)) : "";
  return `<div data-account="${esc(a.id)}">${fold(
    m,
    a.id,
    face(a.id, a.seed ?? a.id) +
      words(esc(a.name), sessions.length ? `${sessions.length} 台设备` : "未登录") +
      (label ? `<span class="tag">${label}</span>` : ""),
    role +
      sessions
        .map(
          (s) => `<div class="device-row">${disc(s.device)}${words(device(s.device), date(s.last_seen || s.created_at))}
      <span class="v">${s.current ? "当前设备" : !a.master || own ? `<button class="act" data-revoke="${esc(s.id)}">删除</button>` : ""}</span></div>`,
        )
        .join(""),
  )}</div>`;
}

export function membersPage(m: Model) {
  const q = m.queue;
  const apply = fold(
    m,
    "apply",
    `<span class="disc">${icon("user-plus", 18)}</span>` +
      words("允许申请", q?.requests.length ? `${q.requests.length} 个申请` : "无申请"),
    q?.requests.map((r) => application(r, m)).join("") ?? "",
    toggle("apply", !!q?.open, "允许申请", !q),
  );
  const failed = m.directoryError ? field("读取失败", '<button class="act" data-sw="retry">重试</button>') : "";
  const own = [...m.accounts].sort((a, b) => Number(b.id === m.user.id) - Number(a.id === m.user.id));
  return (
    `<div id="requests">${block(failed + apply)}</div>` +
    `<div id="accounts">${m.accounts.length ? block(own.map((a) => account(a, m)).join(""), "成员", String(m.accounts.length)) : ""}</div>`
  );
}

export class Directory {
  private queueVersion = 0;
  private memberVersion = 0;
  private timer = 0;
  constructor(
    private m: Model,
    private api: typeof endpoints,
    private draw: () => void,
    private fail: (error: unknown) => void,
  ) {}

  reset() {
    const m = this.m;
    clearTimeout(this.timer);
    this.memberVersion++;
    this.queueVersion++;
    m.bindings.clear();
    m.directoryError = false;
    // What is known stays drawn while it is asked for again.
    if (!can(m.user, "admin")) {
      m.queue = undefined;
      m.accounts = [];
      if ($("#pop .review")) dismiss();
      return;
    }
    void this.loadQueue();
    void this.refresh();
  }

  private async loadQueue() {
    const version = ++this.queueVersion;
    try {
      const queue = await this.api.requests();
      if (version !== this.queueVersion) return;
      this.m.queue = { open: queue.open, requests: queue.requests ?? [] };
      this.expire();
    } catch (err) {
      if (version === this.queueVersion) this.error(err);
    }
  }

  private error(err: unknown) {
    this.m.directoryError = true;
    this.draw();
    this.fail(err);
  }

  async refresh() {
    if (!can(this.m.user, "admin") || this.m.page !== "members") return;
    const version = ++this.memberVersion;
    try {
      const { members } = await this.api.members();
      if (version !== this.memberVersion) return;
      this.m.accounts = members ?? [];
      this.draw();
    } catch (err) {
      if (version === this.memberVersion) this.error(err);
    }
  }

  private expire() {
    clearTimeout(this.timer);
    const queue = this.m.queue;
    if (!queue) return;
    const now = Date.now();
    queue.requests = queue.requests.filter((r) => r.status === "pending" && r.expires_at > now);
    for (const id of this.m.bindings.keys()) if (!queue.requests.some((r) => r.id === id)) this.m.bindings.delete(id);
    const card = $("#pop .review");
    if (card && !queue.requests.some((r) => r.id === card.dataset.request)) dismiss();
    if (queue.requests.length)
      this.timer = window.setTimeout(
        () => this.expire(),
        Math.min(...queue.requests.map((r) => r.expires_at)) - now + 50,
      );
    this.draw();
  }

  gate(open: boolean) {
    if (!this.m.queue) return void this.loadQueue();
    this.m.queue.open = open;
    this.draw();
  }

  request(r: LoginRequest, added = false) {
    const m = this.m;
    if (!can(m.user, "admin")) return;
    if (m.queue) {
      m.queue.requests = m.queue.requests.filter((x) => x.id !== r.id);
      if (added && r.status === "pending") m.queue.requests.unshift(r);
      else m.bindings.delete(r.id);
      this.expire();
    } else void this.loadQueue();
    if (added) this.ask(r);
  }

  // While applications are taken, a new one asks at once.
  private ask(r: LoginRequest) {
    if (!this.m.queue?.open || $("#pop")) return;
    const at = $("#app.in .bar") ?? $("#gear");
    const panel = pop(
      at,
      `<div class="review" data-request="${esc(r.id)}"><div class="review-h"><b class="cut">${esc(r.name)}</b>${face(r.id, r.id)}</div>
      <p>申请加入　${device(r.device)}</p>
      <div class="pair"><button data-deny="${esc(r.id)}">拒绝</button><button class="go" data-allow="${esc(r.id)}">批准</button></div></div>`,
      "pad",
    );
    if (panel)
      panel.onclick = (e) => {
        const b = (e.target as Element).closest("button");
        if (b) void this.click(b);
      };
  }

  private toggleFold(b: HTMLElement, id: string) {
    const open = !this.m.opened.delete(id);
    if (open) this.m.opened.add(id);
    b.parentElement!.classList.toggle("on", open);
    b.setAttribute("aria-expanded", String(open));
    settle(this.m);
  }

  async click(b: HTMLButtonElement) {
    const m = this.m,
      d = b.dataset;
    if (!can(m.user, "admin")) return;
    if (b.matches(".fold-h")) return this.toggleFold(b, b.parentElement!.dataset.fold!);
    if (d.choose)
      return list(b, identities(m), m.bindings.get(d.choose) ?? "", (id) => {
        m.bindings.set(d.choose!, id);
        this.draw();
      });
    if (d.revoke && !sure(b, "确认删除")) return;
    b.disabled = true;
    try {
      if (d.sw === "retry") return this.reset();
      if (d.sw === "apply" && m.queue) {
        const open = !m.queue.open;
        await this.api.gate(open);
        this.gate(open);
        return;
      }
      const id = d.allow || d.deny;
      if (id) {
        const review = !!b.closest(".review");
        const application = m.queue?.requests.find((r) => r.id === id);
        await this.api.approve(id, !!d.allow, (d.allow && !review && m.bindings.get(id)) || undefined);
        if (application) this.request(application);
        else if (review) dismiss();
        const next = m.queue?.requests.at(-1);
        if (review && next) this.ask(next);
        return;
      }
      const target = b.closest<HTMLElement>("[data-account]")?.dataset.account;
      if (!target) return;
      if (d.sw === "role" && m.user.master) await this.api.role(target, b.getAttribute("aria-checked") !== "true");
      else if (d.revoke) await this.api.revoke(target, d.revoke);
      void this.refresh();
    } catch (err) {
      this.fail(err);
      void this.loadQueue();
    } finally {
      b.disabled = false;
    }
  }
}
