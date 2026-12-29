(() => {
  let paint;
  window.tsuguPainted = new Promise(resolve => { paint = resolve; });
  const painted = () => {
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
  let drag, key = "";
  installFrame(verb => {
    key = verb;
    report();
  }, area => {
    drag = area;
    report();
  }, painted);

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
      hint.id = "tsu-note";
      const root = document.documentElement;
      root.style.setProperty("--tsu-note","37px");
      root.setAttribute("data-tsu-trim","");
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
      close.onclick = () => {
        hint.remove();
        root.style.removeProperty("--tsu-note");
        root.toggleAttribute("data-tsu-trim",!!document.getElementById("tsu-strip"));
      };
      hint.append(close);
      document.body.append(hint);
    }, {once:true});
  }

  // The server remains untrusted. Go waits for changes from this particular
  // view, and never exposes the local launcher's bindings to server pages.
  function controls() {
    const mic = document.querySelector("#me [data-do=mic]:enabled");
    if (!mic || !document.querySelector("#me [data-do=leave]:enabled") ||
        document.querySelector("#me [data-do=take], #call-status:not([hidden]) [data-do=reconnect]")) return {};
    // The footer button's pressed state means muted. The talk button's
    // pressed state has the opposite meaning.
    const muted = mic.hasAttribute("aria-pressed")
      ? mic.getAttribute("aria-pressed") === "true"
      : document.querySelector("#talk")?.getAttribute("aria-pressed") !== "true";
    return { mic, muted };
  }

  let last = "", deliver, change, step = 0;
  function report() {
    const {mic, muted} = controls();
    const state = JSON.stringify({
      drag,
      name: document.querySelector("#server")?.textContent.trim().slice(0, 64) || "",
      face: document.querySelector("#brand img")?.getAttribute("src")?.slice(0, 256) || "",
      theme: document.documentElement.dataset.theme || "",
      call: mic ? (muted ? "muted" : "open") : ""
    });
    if (state === last && !step && !key) return;
    last = change = state;
    if (deliver) deliver();
  }
  // GTK consumes Ctrl+Tab before menu accelerators. Only a physical
  // keystroke in the focused page may ask the shell to advance.
  addEventListener("keydown", event => {
    if (!event.isTrusted || (event.key !== "Tab" && event.code !== "Tab") || !event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    step = event.shiftKey ? -1 : 1;
    report();
  }, true);
  Object.defineProperty(window, "tsuguNext", {value: () => new Promise(resolve => {
    deliver = () => {
      deliver = undefined;
      resolve(step || key ? JSON.stringify({...JSON.parse(change), step, key}) : change);
      key = "";
      step = 0;
      change = undefined;
    };
    if (change) deliver();
  })});
  document.addEventListener("DOMContentLoaded", () => {
    const netStyle = document.createElement("style");
    netStyle.textContent = `
      .network-panel .net-mode {
        display:flex; align-items:center; justify-content:space-between; gap:14px;
        min-height:28px; margin-top:4px; padding:5px 10px 2px;
        border-top:1px solid var(--edge,rgba(128,128,128,.14));
        font-size:12px; line-height:16px; white-space:nowrap;
      }
      .network-panel .net-mode-k { color:var(--ink-3,inherit) }
      .network-panel .net-mode-v { color:var(--ink-2,inherit); font-weight:500 }
    `;
    (document.head || document.documentElement).append(netStyle);

    function syncNetPanel() {
      const pop = document.querySelector("#pop.network-panel");
      if (!pop) return;
      const mode = window._wails?.netMode || "";
      let row = pop.querySelector("[data-net-mode]");
      if (!mode) {
        row?.remove();
        return;
      }
      if (!row) {
        row = document.createElement("div");
        row.className = "net-mode";
        row.dataset.netMode = "";
        const k = document.createElement("span");
        k.className = "net-mode-k";
        k.textContent = "本机连接";
        const v = document.createElement("span");
        v.className = "net-mode-v";
        row.append(k, v);
        const media = pop.querySelector(".media-network");
        if (media) pop.insertBefore(row, media);
        else pop.append(row);
      }
      const val = row.querySelector(".net-mode-v");
      if (val && val.textContent !== mode) val.textContent = mode;
    }
    new MutationObserver(syncNetPanel).observe(document.body, { childList: true });
    addEventListener("ir-app", syncNetPanel);

    const observer = new MutationObserver(report);
    for (const id of ["me", "brand", "server"]) {
      const el = document.getElementById(id);
      if (el) observer.observe(el, { childList: true, subtree: true, characterData: true, attributeFilter: ["aria-pressed", "disabled", "src"] });
    }
    observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    const room = document.querySelector("#room");
    if (room) {
      const status = new MutationObserver(() => {
        const bar = document.querySelector("#call-status");
        if (bar) observer.observe(bar, {childList:true, attributeFilter:["hidden"]});
        report();
      });
      status.observe(room, {childList:true});
    }
    report();
  }, {once:true});

  // Reuse the web client's mute and hold-to-talk paths, including its
  // active-tab checks. When web PTT mode is off, hold-to-talk falls back to
  // toggling mute on press and restoring it on release only if this press opened it.
  let pressed = false, opened = false;
  function space(type) {
    return !document.body.dispatchEvent(new KeyboardEvent(type, {
      code: "Space", key: " ", bubbles: true, cancelable: true
    }));
  }
  mygo.on("mic", action => {
    if (action === "up") {
      if (pressed) space("keyup");
      else if (opened) {
        const {mic: key, muted} = controls();
        if (key && !muted) key.click();
      }
      pressed = opened = false;
      return;
    }
    const {mic: key, muted} = controls();
    if (!key) return;
    if (action === "toggle" || (action === "mute" && !muted)) key.click();
    if (action === "down" && !pressed && !opened) {
      pressed = space("keydown");
      if (!pressed && muted) {
        opened = true;
        key.click();
      }
    }
  });
})();
