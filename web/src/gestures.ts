import { $, all, dismiss, phone, pref } from "./ui";

let height = Number(pref("split")) || 0;
export function setSplit(value = height) {
  const tracks = $("#tracks"),
    log = $("#log");
  if (!tracks) return;
  const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 4;
  height = value ? Math.round(Math.max(82, Math.min(value, $("#room").clientHeight - 228))) : 0;
  tracks.classList.toggle("set", !!height);
  tracks.style.setProperty("--th", height + "px");
  if (pinned) log.scrollTop = log.scrollHeight;
  pref("split", String(height));
}

let sideWidth = Number(pref("sidew")) || 0;
function applySideWidth() {
  const app = $("#app");
  if (!app) return;
  if (!sideWidth) {
    app.style.removeProperty("--side-w");
    return;
  }
  const max = Math.max(220, Math.min(460, window.innerWidth - 300));
  app.style.setProperty("--side-w", Math.round(Math.max(220, Math.min(sideWidth, max))) + "px");
}
export function setSideWidth(value = sideWidth) {
  const max = Math.max(220, Math.min(460, window.innerWidth - 300));
  sideWidth = value ? Math.round(Math.max(220, Math.min(value, max))) : 0;
  applySideWidth();
  pref("sidew", String(sideWidth));
}

type Actions = {
  temporary: (on: boolean) => void;
  muted: () => boolean;
  ptt: () => boolean;
  enter: (id: string) => void;
  move: (id: string, to: string) => void;
  unlock: () => void;
  openAudio?: () => void;
};

export function gestures(action: Actions) {
  let pointer: number | undefined,
    timer = 0,
    pressing = 0,
    held = false,
    externalHeld = false,
    skip = false;
  let press = { x: 0, y: 0 };
  let pull: { id: number; x: number; y: number; done: boolean } | undefined;
  let drag: { row: HTMLElement; x: number; y: number; ghost?: HTMLElement; target?: HTMLElement | null } | undefined;
  function hold() {
    if (action.muted()) {
      held = true;
      action.temporary(true);
    }
  }
  function release(fromPointer = false) {
    clearTimeout(timer);
    pointer = undefined;
    if (held) {
      if (fromPointer) skip = true;
      held = false;
      action.temporary(false);
    }
  }
  function drop(commit: boolean) {
    if (!drag) return;
    const { ghost, row, target } = drag;
    drag = undefined;
    if (!ghost) return;
    ghost.remove();
    row.classList.remove("lift");
    skip = true;
    target?.classList.remove("drop");
    if (commit && target) action.move(row.dataset.who!, target.dataset.drop!);
  }
  function cancel() {
    if (pointer !== undefined || drag?.ghost || pull?.done) skip = true;
    pull = undefined;
    if (!externalHeld) release();
    drop(false);
    clearTimeout(pressing);
  }
  window.addEventListener("blur", cancel);
  window.addEventListener("resize", applySideWidth);
  applySideWidth();
  window.addEventListener("tsuguspeak-ptt", (e) => {
    const on = (e as CustomEvent<boolean>).detail;
    if (on) {
      e.preventDefault();
      hold();
      if (held) externalHeld = true;
    } else {
      externalHeld = false;
      release();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
  window.addEventListener("pointercancel", cancel);
  document.addEventListener("lostpointercapture", (e) => {
    if (pointer === e.pointerId) release(true);
  });
  window.addEventListener("pointerdown", (e) => {
    if (e.button || !e.isPrimary) return;
    skip = false;
    const el = e.target as HTMLElement;
    action.unlock();
    const key = el.closest<HTMLElement>(".talk");
    if (key) {
      pointer = e.pointerId;
      key.setPointerCapture(pointer);
      if (action.muted()) timer = window.setTimeout(hold, 200);
      return;
    }
    if (
      phone.matches &&
      action.openAudio &&
      el.closest("#me, .compose") &&
      !el.closest("#ats") &&
      !(el.matches("textarea") && document.activeElement === el && el.clientHeight >= 200 && el.scrollHeight > el.clientHeight + 8)
    ) {
      pull = { id: e.pointerId, x: e.clientX, y: e.clientY, done: false };
    } else {
      pull = undefined;
    }
    // A finger held on what has a menu opens it; where the browser says so itself (Android), it does.
    const menu = e.pointerType === "touch" && el.closest<HTMLElement>(".m,[data-ch],[data-cat],[data-who],[data-duck]");
    clearTimeout(pressing);
    if (menu) {
      const { clientX, clientY } = e;
      press = { x: clientX, y: clientY };
      pressing = window.setTimeout(() => {
        skip = true;
        menu.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX, clientY }));
      }, 550);
    }
    const sideSplit = el.closest<HTMLElement>("#side-split");
    if (sideSplit) {
      e.preventDefault();
      const x = e.clientX,
        w = $("#side").offsetWidth;
      sideSplit.setPointerCapture(e.pointerId);
      sideSplit.classList.add("on");
      document.body.style.cursor = "ew-resize";
      sideSplit.onpointermove = (m) => {
        if (Math.abs(m.clientX - x) > 2) setSideWidth(w + m.clientX - x);
      };
      sideSplit.onlostpointercapture = () => {
        sideSplit.onpointermove = null;
        sideSplit.classList.remove("on");
        document.body.style.cursor = "";
      };
    }
    const split = el.closest<HTMLElement>("#split");
    if (split) {
      e.preventDefault();
      const y = e.clientY,
        h = $("#tracks").offsetHeight;
      split.setPointerCapture(e.pointerId);
      split.classList.add("on");
      split.onpointermove = (m) => {
        if (Math.abs(m.clientY - y) > 2) setSplit(h + m.clientY - y);
      };
      split.onlostpointercapture = () => {
        split.onpointermove = null;
        split.classList.remove("on");
      };
    }
    const row = el.closest<HTMLElement>("#tree .who");
    if (row && e.pointerType !== "touch") drag = { row, x: e.clientX, y: e.clientY };
  });
  document.addEventListener("contextmenu", () => clearTimeout(pressing), true);
  window.addEventListener("pointermove", (e) => {
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) clearTimeout(pressing);
    if (pull && e.pointerId === pull.id && !pull.done) {
      const dx = e.clientX - pull.x,
        dy = e.clientY - pull.y;
      if (Math.abs(dx) > 24 && Math.abs(dx) > Math.abs(dy)) pull = undefined;
      else if (dy < -28 && Math.abs(dy) > Math.abs(dx) * 1.25) {
        pull.done = true;
        skip = true;
        clearTimeout(pressing);
        action.openAudio?.();
      }
    }
    if (!drag || !e.isPrimary) return;
    if (!drag.ghost) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
      dismiss();
      drag.ghost = document.createElement("div");
      drag.ghost.className = "ghost sm";
      drag.ghost.append($(".face", drag.row).cloneNode(true), $(".cut", drag.row).textContent ?? "");
      drag.row.classList.add("lift");
      document.body.append(drag.ghost);
    }
    drag.ghost.style.transform = `translate(${e.clientX + 10}px,${e.clientY - 17}px)`;
    const target = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-drop]");
    if (target !== drag.target) {
      drag.target?.classList.remove("drop");
      target?.classList.add("drop");
      drag.target = target;
    }
  });
  // A fling can suppress the next synthetic click in a mobile webview.
  window.addEventListener(
    "touchend",
    (e) => {
      const back = (e.target as Element).closest<HTMLButtonElement>(".bar .back");
      const touch = e.changedTouches[0];
      if (back && e.cancelable && back.contains(document.elementFromPoint(touch.clientX, touch.clientY))) {
        e.preventDefault();
        back.click();
      }
    },
    { passive: false },
  );
  window.addEventListener("pointerup", (e) => {
    if (pull?.id === e.pointerId) pull = undefined;
    if (pointer === e.pointerId) release(true);
    if (!e.isPrimary) return;
    clearTimeout(pressing);
    drop(true);
  });
  document.addEventListener(
    "click",
    (e) => {
      if (skip && e.detail) {
        e.stopPropagation();
        e.preventDefault();
        skip = false;
      }
    },
    true,
  );
  window.addEventListener("dblclick", (e) => {
    const el = e.target as HTMLElement;
    if (el.closest("#split")) setSplit(0);
    if (el.closest("#side-split")) setSideWidth(0);
    const ch = el.closest<HTMLElement>("[data-ch]");
    if (ch) action.enter(ch.dataset.ch!);
  });
  window.addEventListener("keydown", (e) => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = e.target as HTMLElement;
    if (el.closest("input,select,textarea,[contenteditable]")) return;
    if (e.code === "Space" && action.ptt()) {
      e.preventDefault();
      if (!e.repeat) hold();
      return;
    }
    const dir = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (dir && el.id === "split") {
      e.preventDefault();
      setSplit($("#tracks").offsetHeight + dir * 16);
    }
    const sideDir = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (sideDir && el.id === "side-split") {
      e.preventDefault();
      setSideWidth($("#side").offsetWidth + sideDir * 16);
    }
    const item = el.closest<HTMLElement>('[role="treeitem"]');
    if (item && dir) {
      e.preventDefault();
      const items = all('#tree [role="treeitem"]');
      items[items.indexOf(item) + dir]?.focus();
    }
    if (item?.dataset.ch && e.key === "Enter" && item.classList.contains("sel")) {
      e.preventDefault();
      action.enter(item.dataset.ch);
    }
  });
  window.addEventListener("keyup", (e) => {
    if (e.code === "Space" && pointer === undefined) release();
  });
}
