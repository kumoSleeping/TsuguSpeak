// This preload runs before the document exists on WebView2.
function installFrame(send, reportDrag, painted) {
  if (window.top !== window) return;
  const controls = "button,a[href],input,textarea,select,label,summary,[contenteditable],[draggable=true],[role=button],[role=link],[role=slider],[role=combobox],[tabindex],[data-do],[data-no-drag],[data-win-keys]";
  function invoke(message) {
    if (message === "painted" || message === "ir:painted") return painted?.();
    if (typeof message !== "string" || !/^ir:win:(min|max|full|close)$/.test(message)) return;
    if (reportDrag && navigator.userActivation && !navigator.userActivation.isActive) return;
    send(message.slice(7));
  }
  const shell = window._wails = {
    desktop: true,
    mac,
    max,
    lights: !!lights,
    inset: typeof inset === "number" ? inset : 0,
    dark: !!dark,
    netMode: typeof netMode === "string" ? netMode : "",
    invoke,
    Invoke: invoke
  };
  let own;
  function syncInset() {
    const root = document.documentElement;
    if (!root) return;
    root.toggleAttribute("data-lights", !!shell.lights);
    if (shell.inset > 0) {
      const px = Math.round(shell.inset) + "px";
      root.style.setProperty("--tsu-inset", px);
      root.style.setProperty("--win-left", px);
    } else {
      root.style.removeProperty("--tsu-inset");
      root.style.removeProperty("--win-left");
    }
  }
  mygo.on("window-frame", state => {
    const mode = state.netMode || "";
    const changed = state.max !== shell.max || state.mac !== shell.mac || !!state.lights !== shell.lights ||
      (state.inset || 0) !== shell.inset || !!state.dark !== shell.dark || mode !== shell.netMode;
    if (!changed) return;
    shell.max = state.max;
    shell.mac = state.mac;
    shell.lights = !!state.lights;
    shell.inset = state.inset || 0;
    shell.dark = !!state.dark;
    shell.netMode = mode;
    syncInset();
    if (own) buttons(own);
    dispatchEvent(new CustomEvent("ir-app", {detail: state}));
  });

  const style = document.createElement("style");
  style.textContent = `
    [data-app-drag] { --app-region:drag; user-select:none; -webkit-user-select:none }
    :is(${controls}) { --app-region:no-drag }
    html[data-lights] { --win:0px !important }
    html[data-lights] #win { display:none !important }
    [data-win-keys=app] { display:flex; gap:2px; align-items:center; flex:none }
    [data-win-keys=app]:empty { display:none }
    [data-win-keys=app] button {
      display:grid; place-items:center; padding:0; width:32px; height:32px; border:0;
      border-radius:9px; background:none; color:var(--ink-2,inherit); cursor:default;
      transition:background-color 120ms,color 120ms;
    }
    [data-win-keys=app] button:hover { background:var(--fill,rgba(128,128,128,.14)); color:var(--ink,inherit) }
    [data-win-keys=app] button:active { transform:scale(.92) }
    [data-win-keys=app] button:last-child:hover { background:var(--err,#de4444); color:white }
    [data-win-keys=app] svg { fill:none; stroke:currentColor; stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round }
    #tsu-strip { display:flex; justify-content:flex-end; align-items:center; padding:0 8px; box-sizing:border-box;
      height:32px; background:var(--paper,Canvas); color:var(--ink,CanvasText) }
    #tsu-strip [data-win-keys=app] button { height:26px; width:28px }
    html[data-tsu-trim] :is(#app,#welcome,#root) { height:calc(100dvh - var(--tsu-top,0px) - var(--tsu-note,0px)) !important }
  `;
  function insert() {
    const root = document.head || document.documentElement;
    if (!root) return false;
    syncInset();
    root.append(style);
    return true;
  }
  if (!insert()) {
    const observer = new MutationObserver(() => { if (insert()) observer.disconnect(); });
    observer.observe(document, {childList: true});
  }

  function buttons(holder) {
    if (shell.lights) {
      holder.innerHTML = "";
      return;
    }
    const key = (verb, label, path, size) =>
      `<button type="button" aria-label="${label}" title="${label}" data-key="${verb}"><svg width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg></button>`;
    const square = shell.max ? "M8 8h12v12H8z M8 16H4V4h12v4" : "M4 4h16v16H4z";
    const full = shell.max ? "M14 3v7h7M3 14h7v7M14 10l7-7M3 21l7-7" : "M14 3h7v7M10 21H3v-7M21 3l-7 7M3 21l7-7";
    holder.innerHTML = key("min", "最小化", "M5 12h14", 15)
      + (shell.mac ? key("full", shell.max ? "退出全屏" : "全屏", full, 15)
                   : key("max", shell.max ? "还原" : "最大化", square, 14))
      + key("close", "关闭", "M6 6l12 12M18 6 6 18", 16);
    holder.onmousedown = e => e.preventDefault();
    holder.onclick = e => {
      const verb = e.target.closest("button")?.dataset.key;
      if (verb) invoke("ir:win:" + verb);
    };
  }

  document.addEventListener("DOMContentLoaded", () => {
    syncInset();
    if (!reportDrag) {
      own = document.querySelector("[data-win-keys=app]");
      if (own) buttons(own);
      return;
    }
    const root = document.documentElement;
    let strip, timer, scheduled, previous;
    const hasKeys = () => shell.lights || document.querySelector("[data-win-keys]:not([data-win-keys=app])");
    const ready = () => document.querySelector("#app:not([hidden]),#welcome:not([hidden]),#root > *");
    function ensureKeys() {
      if (hasKeys() || !ready()) {
        clearTimeout(timer);
        timer = undefined;
        if (strip) {
          strip.remove();
          own = strip = undefined;
          root.style.removeProperty("--tsu-top");
          root.toggleAttribute("data-tsu-trim", !!document.getElementById("tsu-note"));
        }
      } else if (!timer && !strip) {
        timer = setTimeout(() => {
          timer = undefined;
          if (hasKeys() || !ready()) return;
          strip = document.createElement("div");
          strip.id = "tsu-strip";
          strip.dataset.appDrag = "";
          own = document.createElement("span");
          own.dataset.winKeys = "app";
          buttons(own);
          strip.append(own);
          document.body.prepend(strip);
          root.style.setProperty("--tsu-top", "32px");
          root.setAttribute("data-tsu-trim", "");
          schedule();
        }, 3500);
      }
    }

    const sizes = new ResizeObserver(schedule);
    const watched = new Set();
    function measure() {
      scheduled = false;
      ensureKeys();
      const rects = [];
      const bars = [...document.querySelectorAll("[data-app-drag]")];
      const targets = new Set(bars);
      const holes = [...document.querySelectorAll("[data-win-keys],#notice:not([hidden]),#pop:not([hidden]),[role=menu]")];
      for (const bar of bars) {
        for (const el of bar.querySelectorAll(controls)) holes.push(el);
      }
      const blocked = holes.map(el => {
        targets.add(el);
        return el.getBoundingClientRect();
      }).filter(r => r.width && r.height);
      for (const el of watched) if (!targets.has(el)) { sizes.unobserve(el); watched.delete(el); }
      for (const el of targets) if (!watched.has(el)) { sizes.observe(el); watched.add(el); }
      const modal = document.querySelector("dialog[open],[aria-modal=true]:not([hidden])");
      for (const bar of bars) {
        if (modal) break;
        const r = bar.getBoundingClientRect();
        if (!r.width || !r.height || r.top > 96 || r.bottom < 1 || bar.matches(controls)) continue;
        const y = Math.max(0, Math.ceil(r.top)), bottom = Math.min(120, Math.floor(r.bottom));
        let spans = [[Math.max(0, Math.ceil(r.left)), Math.min(innerWidth, Math.floor(r.right))]];
        for (const hole of blocked) {
          if (hole.top >= bottom || hole.bottom <= y) continue;
          const a = Math.floor(hole.left), b = Math.ceil(hole.right);
          spans = spans.flatMap(([l, r]) => b <= l || a >= r ? [[l, r]] : [[l, a], [b, r]].filter(([i, j]) => j > i));
        }
        for (const [l, r] of spans) if (r > l && bottom > y) rects.push([l, y, r - l, bottom - y]);
      }
      const area = {width: innerWidth, rects: rects.slice(0, 32)};
      const id = JSON.stringify(area);
      if (id !== previous) { previous = id; reportDrag(area); }
    }
    function schedule() {
      if (!scheduled) { scheduled = true; requestAnimationFrame(measure); }
    }
    const relevant = "[data-app-drag],[data-win-keys],#pop,#notice,#app,#welcome,dialog,[role=menu],[aria-modal]";
    new MutationObserver(changes => {
      for (const change of changes) {
        const el = change.target;
        if (el.closest?.("[data-app-drag]") || el.matches?.(relevant) ||
            [...change.addedNodes, ...change.removedNodes].some(n => n.matches?.(relevant) || n.querySelector?.(relevant))) {
          schedule();
          break;
        }
      }
    }).observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ["open", "hidden", "data-app-drag", "data-win-keys", "data-no-drag"]});
    addEventListener("resize", schedule);
    addEventListener("pageshow", schedule);
    addEventListener("transitionend", schedule);
    schedule();
  }, {once: true});
}
