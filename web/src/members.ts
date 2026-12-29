import { can, type Account, type LoginRequest, type api as endpoints } from "./api";
import { icon } from "./icon";
import type { Model } from "./model";
import { block, field, head, settle } from "./settings";
import { $, chooser, dismiss, esc, face, issued, list, loginUrl, onDismiss, pop, sure, toggle, type Option } from "./ui";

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
  `<span class="disc">${icon(/iPhone|iPad|Android/.test(name) ? "smartphone" : "laptop", 16)}</span>`;

/** Ir's FoldRow: a member's row, unfolding their role and device sessions underneath. */
function fold(m: Model, id: string, rowHead: string, body: string) {
  const open = !!body && m.opened.has(id);
  return `<div class="fold${open ? " on" : ""}" data-fold="${esc(id)}">
    <button class="fold-h" type="button" aria-expanded="${open}"${body ? "" : " disabled"}>${rowHead}${body ? `<span class="chev">${icon("chevron-right", 15)}</span>` : ""}</button>
    <div class="fold-b"><div>${body}</div></div></div>`;
}
const words = (name: string, sub: string, tags = "") =>
  `<span class="two"><span class="two-h"><span class="cut">${name}</span>${tags}</span>${sub ? `<span class="cut xs num">${sub}</span>` : ""}</span>`;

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
  return `<div class="req-card" data-request="${esc(r.id)}"><div class="req-who">${face(r)}${words(esc(r.name), `${device(r.device)}　${date(r.created_at)}`)}</div>
    <div class="req-acts">${open && options.length > 1 ? chooser(r.id, "批准为", picked.label) : ""}
    <button class="act" type="button" data-deny="${esc(r.id)}">${open ? "拒绝" : "删除"}</button><button class="act primary" type="button" data-allow="${esc(r.id)}"${open ? "" : " disabled"}>批准</button></div></div>`;
}

function account(a: Account, m: Model) {
  const own = m.user.id === a.id,
    sessions = a.sessions ?? [];
  const roleLabel = a.master ? "Master" : a.admin ? "管理员" : "";
  const tags =
    (own ? '<span class="tag">自己</span>' : "") + (roleLabel ? `<span class="tag role">${roleLabel}</span>` : "");
  const role =
    m.user.master && !a.master && !own ? field("管理员权限", toggle("role", !!a.admin, "设为管理员 " + a.name)) : "";
  const devices = sessions.length
    ? sessions
        .map(
          (s) => `<div class="device-row">${disc(s.device)}${words(device(s.device), date(s.last_seen || s.created_at))}
      <span class="v">${s.current ? '<span class="tag">当前设备</span>' : !a.master || own ? `<button class="act quiet" type="button" data-revoke="${esc(s.id)}"><span data-label>移除</span></button>` : ""}</span></div>`,
        )
        .join("")
    : '<div class="s-empty">暂无活跃登录设备</div>';
  const link = m.user.master
    ? field("登录链接", `<button class="act" type="button" data-issue="${esc(a.id)}">签发</button>`) + linkAt(m, a.id)
    : "";
  const count = `<span class="fold-meta num">${sessions.length ? `${sessions.length} 台设备` : "未登录"}</span>`;
  return `<div class="member-item" data-account="${esc(a.id)}">${fold(
    m,
    a.id,
    face(a) + words(esc(a.name), "", tags) + count,
    role + link + devices,
  )}</div>`;
}

const linkAt = (m: Model, at: string) => (m.link?.at === at ? issued(m.link.url) : "");

export function membersPage(m: Model) {
  const q = m.queue;
  const requests = q?.requests ?? [];
  const online = m.members.length;
  const top = head(
    `<span class="disc lg">${icon("users", 20)}</span>`,
    "成员与申请",
    `已注册 ${m.accounts.length}${online ? `　${online} 在线` : ""}`,
  );
  const failed = m.directoryError
    ? `<div class="s-alert err" role="alert"><span>读取成员目录失败</span><button class="act" type="button" data-sw="retry">重试</button></div>`
    : "";
  const gateState = !q ? "读取中" : q.open ? "已开启" : "已关闭";
  const gateRow = field("允许新申请", `<span class="s-muted">${gateState}</span>${toggle("apply", !!q?.open, "允许申请", !q)}`);
  const invite = m.user.master
    ? field("邀请链接", `<button class="act" type="button" data-issue="">签发</button>`) + linkAt(m, "")
    : "";
  const emptyHint =
    q?.open && !requests.length ? '<div class="s-empty">当前没有待处理的加入申请</div>' : "";
  const reqBlock = requests.length
    ? `<div id="requests-list">${block(requests.map((r) => application(r, m)).join(""), "待处理申请", String(requests.length))}</div>`
    : "";
  const own = [...m.accounts].sort(
    (a, b) =>
      Number(b.id === m.user.id) - Number(a.id === m.user.id) ||
      Number(!!b.master) - Number(!!a.master) ||
      Number(!!b.admin) - Number(!!a.admin),
  );
  return (
    top +
    failed +
    `<div id="requests">${block(gateRow + invite + emptyHint)}${reqBlock}</div>` +
    `<div id="accounts">${m.accounts.length ? block(own.map((a) => account(a, m)).join(""), "全部成员", String(m.accounts.length)) : ""}</div>`
  );
}

export class Directory {
  private queueVersion = 0;
  private memberVersion = 0;
  private timer = 0;
  private dismissed = new Set<string>();
  private showing = "";
  private deciding = false;
  constructor(
    private m: Model,
    private api: typeof endpoints,
    private draw: () => void,
    private fail: (error: unknown) => void,
  ) {
    onDismiss(() => {
      if (this.showing && !this.deciding) this.dismissed.add(this.showing);
      this.showing = "";
      this.deciding = false;
      this.askNext();
    });
  }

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
      this.askNext();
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
    if (!can(this.m.user, "admin")) return;
    const version = ++this.memberVersion;
    try {
      const { members } = await this.api.members();
      if (version !== this.memberVersion) return;
      this.m.accounts = members ?? [];
      this.draw();
    } catch (err) {
      if (version === this.memberVersion && this.m.page === "members") this.error(err);
    }
  }

  private expire() {
    clearTimeout(this.timer);
    const queue = this.m.queue;
    if (!queue) return;
    const now = Date.now();
    queue.requests = queue.requests.filter((r) => r.status === "pending" && r.expires_at > now);
    for (const id of this.m.bindings.keys()) if (!queue.requests.some((r) => r.id === id)) this.m.bindings.delete(id);
    for (const id of [...this.dismissed]) if (!queue.requests.some((r) => r.id === id)) this.dismissed.delete(id);
    const card = $("#pop .review");
    if (card && !queue.requests.some((r) => r.id === card.dataset.request)) {
      this.showing = "";
      dismiss();
    }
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
    if (open) this.askNext();
  }

  request(r: LoginRequest, added = false) {
    const m = this.m;
    if (!can(m.user, "admin")) return;
    if (added) this.dismissed.delete(r.id);
    if (m.queue) {
      m.queue.requests = m.queue.requests.filter((x) => x.id !== r.id);
      if (added && r.status === "pending") m.queue.requests.unshift(r);
      else m.bindings.delete(r.id);
      this.expire();
    } else void this.loadQueue();
    if (added) this.ask(r);
  }

  private askNext() {
    if (!this.m.queue?.open || this.m.page === "members" || $("#pop")) return;
    const next = this.m.queue.requests.find((r) => !this.dismissed.has(r.id));
    if (next) this.ask(next);
  }

  // While applications are taken, a new one asks at once (or once any open popover closes).
  private ask(r: LoginRequest) {
    if (!this.m.queue?.open || $("#pop")) return;
    const at = $("#app.in .bar") ?? $("#gear");
    if (!at) return;
    const panel = pop(
      at,
      `<div class="review" data-request="${esc(r.id)}"><div class="review-h"><b class="cut">${esc(r.name)}</b>${face(r)}</div>
      <p>申请加入　${device(r.device)}</p>
      <div class="pair"><button type="button" data-deny="${esc(r.id)}">拒绝</button><button class="primary" type="button" data-allow="${esc(r.id)}">批准</button></div></div>`,
      "pad",
    );
    if (panel) {
      this.showing = r.id;
      panel.onclick = (e) => {
        const b = (e.target as Element).closest("button");
        if (b) void this.click(b);
      };
    }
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
      if (d.issue !== undefined) {
        const { token } = await this.api.issue(d.issue ? { user_id: d.issue } : { invite: true });
        m.link = { at: d.issue, url: loginUrl(token) };
        return this.draw();
      }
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
        if (review) this.deciding = true;
        try {
          await this.api.approve(id, !!d.allow, (d.allow && !review && m.bindings.get(id)) || undefined);
          if (review) this.showing = "";
          if (application) this.request(application);
          else if (review) dismiss();
          const next = m.queue?.requests.find((r) => r.id !== id && !this.dismissed.has(r.id));
          if (review && next) this.ask(next);
        } finally {
          if (review) this.deciding = false;
        }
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
