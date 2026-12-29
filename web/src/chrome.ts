import { icon } from "./icon";
import { $, draw } from "./ui";

/** What the desktop client gives the page (desktop/internal/client): its window has no title bar. */
interface Shell {
  desktop?: boolean;
  mac?: boolean;
  max?: boolean;
  lights?: boolean;
  inset?: number;
  invoke?: (message: string) => void;
}

/**
 * The window's keys at the page's top right, in the desktop client alone (except on macOS when
 * native traffic lights are active). One set for every page, outside of what is redrawn.
 */
export function chrome() {
  const shell = (window as Window & { _wails?: Shell })._wails;
  if (shell?.desktop !== true || !shell.invoke) return;
  const { mac } = shell;
  const root = document.documentElement;
  const applyInset = (inset?: unknown) => {
    if (typeof inset === "number" && inset > 0) root.style.setProperty("--win-left", `${Math.round(inset)}px`);
    else root.style.removeProperty("--win-left");
  };
  applyInset(shell.inset);

  const strip = document.createElement("div");
  strip.className = "strip";
  strip.dataset.appDrag = "";
  $("#welcome").prepend(strip);
  $("#side .head").dataset.appDrag = "";
  root.dataset.desktop = "";

  if (shell.lights) {
    root.dataset.lights = "";
    const marker = document.createElement("span");
    marker.dataset.winKeys = "";
    marker.hidden = true;
    document.body.append(marker);
    window.addEventListener("ir-app", (e) => {
      const detail = (e as CustomEvent<{ inset?: unknown } | null>).detail;
      if (detail && "inset" in detail) applyInset(detail.inset);
    });
    return;
  }

  const keys = document.createElement("div");
  keys.id = "win";
  keys.dataset.winKeys = "";
  const key = (verb: string, label: string, inner: string) =>
    `<button class="key" type="button" data-win="${verb}" aria-label="${label}" title="${label}">${inner}</button>`;
  const show = (max: boolean) =>
    draw(
      keys,
      key("min", "最小化", icon("minus", 15)) +
        (mac
          ? key("full", max ? "退出全屏" : "全屏", icon(max ? "minimize" : "maximize", 15))
          : key("max", max ? "还原" : "最大化", icon(max ? "restore" : "square", 13))) +
        key("close", "关闭", icon("x", 16)),
    );
  show(!!shell.max);
  window.addEventListener("ir-app", (e) => {
    const detail = (e as CustomEvent<{ max?: unknown; inset?: unknown } | null>).detail;
    if (typeof detail?.max === "boolean") show(detail.max);
    if (detail && "inset" in detail) applyInset(detail.inset);
  });
  // A key pressed takes no focus: the space bar after it still talks.
  keys.onmousedown = (e) => e.preventDefault();
  keys.onclick = (e) => {
    const verb = (e.target as Element).closest<HTMLElement>("[data-win]")?.dataset.win;
    if (verb) shell.invoke!("ir:win:" + verb);
  };
  document.body.append(keys);
}
