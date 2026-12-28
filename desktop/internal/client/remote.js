(() => {
  let paint;
  window.tsuguPainted = new Promise(resolve => { paint = resolve; });
  const invoke = message => {
    if (message !== "painted" && message !== "ir:painted") return;
    const ready = () => document.querySelector("#app:not([hidden]), #session:not([hidden]), #retry:not([hidden])");
    if (ready()) return paint(true);
    const wait = new MutationObserver(() => {
      if (ready()) {
        wait.disconnect();
        paint(true);
      }
    });
    wait.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
    setTimeout(() => { wait.disconnect(); paint(true); }, 1400);
  };
  window._wails = { Invoke: invoke, invoke };

  let notice;
  mygo.on("image-saved", message => {
    notice?.remove();
    const el = document.createElement("div");
    el.setAttribute("role", "status");
    el.style.cssText = "position:fixed;left:50%;bottom:36px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;white-space:nowrap;padding:9px 14px;border-radius:12px;background:var(--float,Canvas);color:var(--ink,CanvasText);box-shadow:var(--shadow-float,0 2px 10px #0002);font:13px system-ui";
    el.textContent = message;
    (document.querySelector("dialog.viewer[open]") || document.body).append(el);
    notice = el;
    setTimeout(() => el.remove(), 2400);
  });

  // Some WebKitGTK packages ship without the RTC backend.
  if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
    document.addEventListener("DOMContentLoaded", () => {
      const hint = document.createElement("aside");
      hint.setAttribute("role", "status");
      hint.style.cssText = "height:37px;display:flex;align-items:center;justify-content:center;gap:12px;padding:0 14px;background:var(--fill,Canvas);color:var(--ink-2,CanvasText);font:13px system-ui";
      const style = document.createElement("style");
      style.textContent = "#app,#welcome{height:calc(100dvh - 37px)}";
      hint.append(style);
      const text = document.createElement("span");
      text.textContent = isSecureContext ? "当前网页引擎不支持语音" : "启用麦克风需要 HTTPS";
      hint.append(text);
      if (isSecureContext) {
        const link = document.createElement("a");
        link.href = location.origin;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "用浏览器打开";
        link.style.cssText = "color:inherit;white-space:nowrap;text-decoration:underline";
        hint.append(link);
      }
      const close = document.createElement("button");
      close.setAttribute("aria-label", "关闭提示");
      close.textContent = "×";
      close.onclick = () => hint.remove();
      hint.append(close);
      document.body.prepend(hint);
    }, {once:true});
  }

  // Reuse the web client's mute and hold-to-talk paths, including its
  // active-tab checks. Never synthesize a click on release.
  let pressed = false;
  function space(type) {
    return !document.body.dispatchEvent(new KeyboardEvent(type, {
      code: "Space", key: " ", bubbles: true, cancelable: true
    }));
  }
  mygo.on("mic", action => {
    if (action === "up") {
      if (pressed) space("keyup");
      pressed = false;
      return;
    }
    const key = document.querySelector("#me [data-do=mic]:enabled");
    if (!key) return;
    if (action === "toggle") key.click();
    if (action === "down" && !pressed) pressed = space("keydown");
  });
})();
