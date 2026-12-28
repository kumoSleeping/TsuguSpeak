import { $, all, dismiss, pref } from "./ui";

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

type Actions = {
  temporary: (on: boolean) => void;
  muted: () => boolean;
  ptt: () => boolean;
  toggle: () => void;
  sound: () => void;
  chat: () => void;
  enter: (id: string) => void;
  move: (id: string, to: string) => void;
  unlock: () => void;
};

export function gestures(action: Actions) {
  let pointer: number | undefined,
    timer = 0,
    held = false,
    swipe: number | undefined,
    skip = false;
  let drag: { row: HTMLElement; x: number; y: number; ghost?: HTMLElement; target?: HTMLElement | null } | undefined;
  function hold() {
    if (action.muted()) {
      held = true;
      action.temporary(true);
    }
  }
  function release() {
    clearTimeout(timer);
    pointer = undefined;
    if (held) {
      skip = true;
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
    skip = true;
    release();
    drop(false);
    swipe = undefined;
  }
  window.addEventListener("blur", cancel);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
  window.addEventListener("pointercancel", cancel);
  document.addEventListener("lostpointercapture", (e) => {
    if (pointer === e.pointerId) release();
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
    if (el.closest(".calls")) swipe = e.clientY;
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
  window.addEventListener("pointermove", (e) => {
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
      const back = (e.target as Element).closest<HTMLButtonElement>(".live,.bar .back");
      const touch = e.changedTouches[0];
      if (back && e.cancelable && back.contains(document.elementFromPoint(touch.clientX, touch.clientY))) {
        e.preventDefault();
        back.click();
      }
    },
    { passive: false },
  );
  window.addEventListener("pointerup", (e) => {
    if (pointer === e.pointerId) release();
    if (!e.isPrimary) return;
    drop(true);
    if (swipe !== undefined && swipe - e.clientY > 44) {
      skip = true;
      action.chat();
    }
    swipe = undefined;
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
    if (!e.repeat) {
      if (e.key.toLowerCase() === "m") action.toggle();
      if (e.key.toLowerCase() === "d") action.sound();
    }
    const dir = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (dir && el.id === "split") {
      e.preventDefault();
      setSplit($("#tracks").offsetHeight + dir * 16);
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
