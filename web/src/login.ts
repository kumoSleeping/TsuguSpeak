import { Fault, type api as endpoints } from "./api";
import { $ } from "./ui";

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
  private button = $<HTMLButtonElement>("#session button");
  private claim = new URLSearchParams(location.hash.slice(1)).get("claim");
  private pending = readPending();
  private timer = 0;
  private secret = this.pending?.secret;

  constructor(
    private api: typeof endpoints,
    private enter: () => void,
  ) {
    this.form.insertAdjacentHTML("beforeend", '<p id="login-message" role="status"></p>');
    this.form.onsubmit = (e) => {
      e.preventDefault();
      void this.submit();
    };
    window.addEventListener("pagehide", () => clearTimeout(this.timer));
  }

  start() {
    if (this.claim) {
      // Never carry a one-time claim in the address bar or navigation history.
      window.history.replaceState(null, "", location.pathname + location.search);
      this.prompt();
    } else this.enter();
  }

  signedIn() {
    clearTimeout(this.timer);
    this.pending = undefined;
    this.secret = undefined;
    this.claim = null;
    clearPending();
    this.form.hidden = true;
  }

  prompt(message = "") {
    if (this.pending && !this.claim) return this.wait();
    this.form.hidden = false;
    $(".box", this.form).hidden = false;
    $("h1", this.form).textContent = this.claim ? "认领 TsuguSpeak Master" : "申请登录 TsuguSpeak";
    this.button.textContent = this.claim ? "认领 Master" : "申请登录";
    this.button.disabled = false;
    $("#login-message").textContent = message;
    this.name.focus();
  }

  private async submit() {
    const name = this.name.value.trim();
    if (this.button.disabled || (this.pending && !this.claim)) return;
    if (!name) return this.prompt("请填写昵称");
    this.button.disabled = true;
    $("#login-message").textContent = "";
    try {
      if (this.claim) {
        await this.api.claim(this.claim, name);
        this.signedIn();
        return this.enter();
      }
      if (!crypto.subtle) return this.prompt("请用 HTTPS 打开页面再申请登录");
      this.secret ??= base64url(crypto.getRandomValues(new Uint8Array(32)));
      // Ir hashes the encoded string, not the raw bytes.
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.secret));
      const request = await this.api.apply(name, base64url(new Uint8Array(digest)));
      this.pending = { ...request, secret: this.secret };
      try {
        sessionStorage.setItem(pendingKey, JSON.stringify(this.pending));
      } catch {
        return this.wait("浏览器未开启会话存储，请勿刷新页面");
      }
      this.wait();
    } catch (err) {
      if (err instanceof Fault && this.claim) this.claim = null;
      const message = err instanceof Fault ? err.message : "提交失败，请重试";
      this.prompt(message);
    }
  }

  private wait(message = "") {
    this.form.hidden = false;
    this.button.disabled = true;
    $(".box", this.form).hidden = true;
    $("h1", this.form).textContent = "等待管理成员批准";
    $("#login-message").textContent = message || `${this.pending!.name}，请保留此标签页。批准后会自动进入。`;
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
      if (status !== "pending") return this.end(status === "expired" ? "申请已过期，请重新申请" : "申请未通过");
      $("#login-message").textContent = `${pending.name}，请保留此标签页。批准后会自动进入。`;
    } catch (err) {
      if (
        err instanceof Fault &&
        ["expired", "not_found", "unauthorized", "invalid_request", "no_permission"].includes(err.code)
      ) {
        return this.end("申请已失效，请重新申请");
      }
      if (Date.now() > pending.expires_at) return this.end("申请已过期，请重新申请");
      $("#login-message").textContent = "暂时无法查询审批结果，正在重试";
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
