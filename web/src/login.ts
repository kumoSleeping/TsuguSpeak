import { Fault, type api as endpoints } from "./api";
import { $, esc, face, notice } from "./ui";

const pendingKey = "tsuguspeak.application";
type Pending = { secret: string; id: string; name: string; expires_at: number };

function base64url(data: Uint8Array) {
  return btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function readPending(): Pending | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
    if (saved?.id && saved.secret && saved.expires_at) return saved;
  } catch {}
}

function clearPending() {
  try {
    sessionStorage.removeItem(pendingKey);
  } catch {}
}

export class Login {
  private form = $<HTMLFormElement>("#session");
  private name = $<HTMLInputElement>("#nick");
  private password = $<HTMLInputElement>("#pass");
  private button = $<HTMLButtonElement>("#session button[type=submit]");
  private other = $<HTMLButtonElement>("#login-switch");
  private byPassword = false;
  private link = new URLSearchParams(location.hash.slice(1)).get("login");
  /** Whom the link signs in; none: it invites someone new. */
  private invitee?: { id: string; name: string; avatar: string };
  private claim = new URLSearchParams(location.hash.slice(1)).get("claim");
  private pending = readPending();
  private timer = 0;
  private secret = this.pending?.secret;

  constructor(
    private api: typeof endpoints,
    private enter: () => void,
  ) {
    this.form.onsubmit = (e) => {
      e.preventDefault();
      void this.submit();
    };
    this.other.onclick = () => this.switch();
    window.addEventListener("pagehide", () => clearTimeout(this.timer));
    // A link pasted over an open page changes only the address: begin again to read it.
    window.addEventListener("hashchange", () => {
      if (new URLSearchParams(location.hash.slice(1)).has("login")) location.reload();
    });
  }

  start() {
    if (this.link) return void this.open(this.link);
    if (this.claim) {
      this.forgetAddress();
      this.prompt();
    } else this.enter();
  }

  // Never carry a one-time link in the address bar or navigation history.
  private forgetAddress() {
    window.history.replaceState(null, "", location.pathname + location.search);
  }

  // Opening a link only asks whom it is for: it is used up by the press.
  private async open(token: string) {
    try {
      const [who, me] = await Promise.all([this.api.link(token), this.api.me().catch(() => undefined)]);
      // Already in as the one it is for, or invited while a member: nothing to sign in, and the link stays good.
      if (me && (!who.id || who.id === me.id)) {
        this.forgetAddress();
        this.link = null;
        notice("已登录 " + me.name);
        return this.enter();
      }
      if (who.id) this.invitee = who;
    } catch (err) {
      // Kept in the address while the server cannot be reached, for a reload to try again.
      if (err instanceof Fault) this.forgetAddress();
      notice(err instanceof Fault ? err.message : "无法连接服务器");
      this.link = null;
      return this.enter();
    }
    this.forgetAddress();
    this.name.value = this.invitee?.name ?? "";
    this.show(this.invitee ? "登录" : "进入", this.invitee ? "登录" : "进入");
    if (!this.invitee) this.name.focus();
  }

  private switch() {
    if (this.link) {
      this.link = null;
      return this.enter();
    }
    this.byPassword = !this.byPassword;
    this.password.value = "";
    clearTimeout(this.timer);
    this.prompt();
  }

  signedIn() {
    clearTimeout(this.timer);
    this.pending = undefined;
    this.secret = undefined;
    this.claim = null;
    this.link = null;
    this.byPassword = false;
    this.password.value = "";
    clearPending();
    this.form.hidden = true;
  }

  prompt(message = "") {
    if (this.byPassword) {
      this.show("密码登录", "登录", message);
      return (this.name.value ? this.password : this.name).focus();
    }
    if (this.pending && !this.claim) return this.wait();
    this.show(this.claim ? "首次登录" : "申请账号", this.claim ? "进入" : "申请", message);
    this.name.focus();
  }

  private show(title: string, action: string, message = "", waiting = false) {
    $("#app").hidden = true;
    $("#welcome").hidden = this.form.hidden = false;
    $("h1", this.form).textContent = title;
    this.name.readOnly = waiting;
    // The link knows who it is: said, not asked.
    const who = this.link ? this.invitee : undefined,
      card = $("#login-who");
    this.name.hidden = !!who;
    this.name.required = !who;
    card.hidden = !who;
    card.innerHTML = who ? `${face(who)}<b class="cut">${esc(who.name)}</b>` : "";
    this.name.maxLength = this.byPassword ? 64 : 24;
    this.name.setAttribute("autocomplete", this.byPassword ? "username" : "nickname");
    this.password.hidden = !this.byPassword;
    this.password.required = this.byPassword;
    const h1 = $("h1", this.form);
    h1.hidden = !this.byPassword && !this.claim && !waiting;
    h1.textContent = title;
    this.other.hidden = !!this.claim;
    this.other.textContent = this.link ? "取消" : this.byPassword ? "申请账号" : "密码登录";
    this.button.disabled = waiting;
    this.button.classList.toggle("waiting", waiting);
    this.button.textContent = waiting ? "等待批准" : action;
    $("#login-message").textContent = message;
  }

  private async submit() {
    const name = this.name.value.trim();
    if (this.link) return void this.redeem(this.link, name);
    if (this.button.disabled || (this.pending && !this.claim && !this.byPassword)) return;
    if (!name) return this.prompt("请填写名字");
    this.button.disabled = true;
    $("#login-message").textContent = "";
    try {
      if (this.byPassword) {
        await this.api.login(name, this.password.value);
        this.signedIn();
        return this.enter();
      }
      if (this.claim) {
        await this.api.claim(this.claim, name);
        this.signedIn();
        return this.enter();
      }
      if (!crypto.subtle) return this.prompt("需要通过 HTTPS 打开");
      this.secret ??= base64url(crypto.getRandomValues(new Uint8Array(32)));
      // Ir hashes the encoded string, not the raw bytes.
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.secret));
      const request = await this.api.apply(name, base64url(new Uint8Array(digest)));
      this.pending = { ...request, secret: this.secret };
      try {
        sessionStorage.setItem(pendingKey, JSON.stringify(this.pending));
      } catch {
        return this.wait("浏览器禁用了存储，刷新后需重新申请");
      }
      this.wait();
    } catch (err) {
      if (err instanceof Fault && this.claim) this.claim = null;
      const message = err instanceof Fault ? err.message : "无法连接服务器";
      this.prompt(message);
    }
  }

  private async redeem(token: string, name: string) {
    if (this.button.disabled) return;
    if (!name) return void ($("#login-message").textContent = "请填写名字");
    this.button.disabled = true;
    try {
      await this.api.redeem(token, name);
      this.signedIn();
      this.enter();
    } catch (err) {
      this.button.disabled = false;
      const message = err instanceof Fault ? err.message : "无法连接服务器";
      if (err instanceof Fault && err.code === "link_expired") {
        this.link = null;
        notice(message);
        return this.enter();
      }
      $("#login-message").textContent = message;
    }
  }

  private wait(message = "") {
    this.name.value = this.pending!.name;
    this.show("等待批准", "", message, true);
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.poll(), 1000);
  }

  private async poll() {
    const pending = this.pending;
    if (!pending) return;
    let delay = 2000;
    try {
      const { status } = await this.api.poll(pending.id, pending.secret);
      if (status === "approved") {
        this.signedIn();
        return this.enter();
      }
      if (status !== "pending") return this.end(status === "expired" ? "申请已过期" : "申请已拒绝");
      $("#login-message").textContent = "";
    } catch (err) {
      if (
        err instanceof Fault &&
        ["expired", "not_found", "unauthorized", "invalid_request", "no_permission"].includes(err.code)
      ) {
        return this.end("申请已过期");
      }
      if (Date.now() > pending.expires_at) return this.end("申请已过期");
      $("#login-message").textContent = "连接中断，重试中";
      delay = 5000;
    }
    this.timer = window.setTimeout(() => void this.poll(), delay);
  }

  private end(message: string) {
    this.name.value = this.pending?.name ?? "";
    this.signedIn();
    this.prompt(message);
  }
}
