import { can, type Account, type LoginRequest, type api as endpoints } from "./api";
import type { Model } from "./model";
import { $, dismiss, esc, face, pop, pref, toggle } from "./ui";

const date = (time: number) =>
  new Date(time).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
const switchRow = (text: string, key: string, on: boolean) => `<div class="sr">${text}${toggle(key, on, text)}</div>`;

function applicant(r: LoginRequest) {
  return `<span class="member-label"><strong class="cut">${esc(r.name)}</strong><span class="cut">${esc(r.device || "未知设备")}　${esc(r.ip)}　${date(r.created_at)}</span></span>`;
}

function buttons(r: LoginRequest) {
  return `<span class="v"><button class="act" data-deny="${esc(r.id)}">拒绝</button><button class="solid" data-allow="${esc(r.id)}">批准</button></span>`;
}

function application(r: LoginRequest, m: Model) {
  const choices = m.accounts.filter((a) => !a.admin || m.user.master || a.id === m.user.id);
  return `<div class="request-row" data-request="${esc(r.id)}">
    <div class="sr">${applicant(r)}${buttons(r)}</div>
    ${
      choices.length
        ? `<select aria-label="批准后的身份" data-bind="${esc(r.id)}">
      <option value="">新建普通成员</option>${choices.map((a) => `<option value="${esc(a.id)}"${m.bindings.get(r.id) === a.id ? " selected" : ""}>添加设备至 ${esc(a.name)}　${a.master ? "Master　" : a.admin ? "管理成员　" : ""}${esc(a.id)}</option>`).join("")}</select>`
        : ""
    }
    </div>`;
}

function account(a: Account, m: Model) {
  const own = m.user.id === a.id;
  const label = a.master ? "Master" : a.admin ? "管理成员" : "";
  const role = m.user.master && !a.master && !own ? toggle("role", !!a.admin, "管理权限 " + a.name) : "";
  return `<div data-account="${esc(a.id)}">
    <div class="sr">${face(a.id, a.seed ?? a.id)}<span class="member-label"><strong class="cut">${esc(a.name)}${own ? "　自己" : ""}</strong><span class="cut">${esc(a.id)}</span></span>
    <span class="v">${label ? `<span class="tag">${label}</span>` : role ? "管理权限" : ""}${role}</span></div>
    ${(a.sessions ?? [])
      .map(
        (s) => `<div class="sr device-row">
      <span class="member-label"><span class="cut">${esc(s.device || "未知设备")}</span>
      <span class="cut">${s.last_seen ? "最近使用 " + date(s.last_seen) : "登录于 " + date(s.created_at)}</span></span>
      <span class="v">${s.current ? "当前设备" : !a.master || own ? `<button class="act" data-revoke="${esc(s.id)}">踢下线</button>` : ""}</span></div>`,
      )
      .join("")}
    </div>`;
}

export function membersPage(m: Model) {
  return `<section class="sec" id="requests">
    ${m.queue ? switchRow("暂停接收新申请", "pause", !m.queue.open) : ""}
    ${switchRow("新申请实时弹窗", "alerts", m.alerts)}
    <h2>待审批　${m.queue?.requests.length ?? "—"}</h2>
    ${m.queue?.requests.map((r) => application(r, m)).join("") ?? ""}
    ${m.directoryError ? '<button class="act" data-sw="retry">重新加载</button>' : ""}
  </section><section class="sec" id="accounts"><h2>成员与设备　${m.accounts.length}</h2>
    ${m.accounts.map((a) => account(a, m)).join("")}
  </section>`;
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

  private get preference() {
    return "alerts." + this.m.user.id;
  }

  reset() {
    const m = this.m;
    clearTimeout(this.timer);
    this.memberVersion++;
    this.queueVersion++;
    m.bindings.clear();
    m.queue = undefined;
    m.accounts = [];
    m.directoryError = false;
    if (!can(m.user, "admin")) {
      m.alerts = false;
      if ($("#pop .review")) dismiss();
      return;
    }
    m.alerts = pref(this.preference) === "1";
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
    if (!added || !m.alerts || $("#pop")) return;
    const at = $("#app.in .bar") ?? $("#gear");
    const panel = pop(
      at,
      `<div class="review" data-request="${esc(r.id)}"><div class="sm">申请登录</div>${applicant(r)}<div class="sr">${buttons(r)}</div></div>`,
      "wide",
    );
    if (panel)
      panel.onclick = (e) => {
        const b = (e.target as Element).closest("button");
        if (b) void this.click(b);
      };
  }

  async click(b: HTMLButtonElement) {
    const m = this.m,
      d = b.dataset;
    if (!can(m.user, "admin")) return;
    b.disabled = true;
    try {
      if (d.sw === "retry") return this.reset();
      if (d.sw === "alerts") {
        m.alerts = !m.alerts;
        pref(this.preference, m.alerts ? "1" : "0");
        this.draw();
        return;
      }
      if (d.sw === "pause" && m.queue) {
        const open = !m.queue.open;
        await this.api.gate(open);
        this.gate(open);
        return;
      }
      const id = d.allow || d.deny;
      if (id) {
        const application = m.queue?.requests.find((r) => r.id === id);
        const bound = d.allow && !b.closest(".review") ? m.bindings.get(id) || undefined : undefined;
        await this.api.approve(id, !!d.allow, bound);
        if (application) this.request(application);
        else if (b.closest(".review")) dismiss();
        return;
      }
      const target = b.closest<HTMLElement>("[data-account]")?.dataset.account;
      if (!target) return;
      if (d.sw === "role" && m.user.master) {
        await this.api.role(target, b.getAttribute("aria-checked") !== "true");
      } else if (d.revoke) {
        if (!b.classList.contains("sure")) {
          b.classList.add("sure");
          b.textContent = "确认踢下线";
          window.setTimeout(() => {
            b.classList.remove("sure");
            b.textContent = "踢下线";
          }, 4000);
          return;
        }
        await this.api.revoke(target, d.revoke);
      }
      void this.refresh();
    } catch (err) {
      this.fail(err);
      void this.loadQueue();
    } finally {
      b.disabled = false;
    }
  }
}
