import { Fault, type api as endpoints } from "./api";
import { $ } from "./ui";

const pendingKey = "tsuguspeak.application";
type Pending = { secret: string; id: string; name: string; expires_at: number };

// The quiet waveform at the page's corner: the bars' heights.
const wave = [5, 8, 13, 9, 17, 24, 15, 20, 11, 6, 4, 7, 14, 22, 16, 10, 18, 12, 7, 4];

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
    $("#wave").innerHTML = wave.map((h, i) => `<i style="height:${h}px;animation-delay:${-i * 0.55}s"></i>`).join("");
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
    this.show(this.claim ? "首次登录" : "申请账号", this.claim ? "进入" : "申请", message);
    this.name.focus();
  }

  private show(title: string, action: string, message = "", waiting = false) {
    $("#app").hidden = true;
    $("#welcome").hidden = this.form.hidden = false;
    $("h1", this.form).textContent = title;
    this.name.readOnly = waiting;
    this.button.disabled = waiting;
    // Waiting is seen, not explained: five bars swaying where the key's word was.
    if (waiting) this.button.innerHTML = '<span class="bars" role="img" aria-label="等待批准"><i></i><i></i><i></i><i></i><i></i></span>';
    else this.button.textContent = action;
    $("#login-message").textContent = message;
  }

  private async submit() {
    const name = this.name.value.trim();
    if (this.button.disabled || (this.pending && !this.claim)) return;
    if (!name) return this.prompt("请填写名字");
    this.button.disabled = true;
    $("#login-message").textContent = "";
    try {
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
