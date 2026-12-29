import { icon } from "./icon";
import { $, draw } from "./ui";

/** What the desktop client gives the page (desktop/internal/client): its window has no title bar. */
interface Shell {
  desktop?: boolean;
  mac?: boolean;
  max?: boolean;
  invoke?: (message: string) => void;
}

/**
 * The window's keys at the page's top right, in the desktop client alone. One set for every page,
 * outside of what is redrawn: the top bars leave their room (--win), and drag the window.
 */
export function chrome() {
  const shell = (window as Window & { _wails?: Shell })._wails;
  if (shell?.desktop !== true || !shell.invoke) return;
  const { mac } = shell;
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
    const max = (e as CustomEvent<{ max?: unknown } | null>).detail?.max;
    if (typeof max === "boolean") show(max);
  });
  // A key pressed takes no focus: the space bar after it still talks.
  keys.onmousedown = (e) => e.preventDefault();
  keys.onclick = (e) => {
    const verb = (e.target as Element).closest<HTMLElement>("[data-win]")?.dataset.win;
    if (verb) shell.invoke!("ir:win:" + verb);
  };
  const strip = document.createElement("div");
  strip.className = "strip";
  strip.dataset.appDrag = "";
  $("#welcome").prepend(strip);
  $("#side .head").dataset.appDrag = "";
  document.documentElement.dataset.desktop = "";
  document.body.append(keys);
}
