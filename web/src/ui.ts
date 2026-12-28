import { icon } from "./icon";

export const phone = matchMedia("(max-width:519px),(max-width:767px) and (max-aspect-ratio:4/5)");
export const $ = <T extends HTMLElement = HTMLElement>(selector: string, parent: ParentNode = document) =>
  parent.querySelector<T>(selector)!;
export const all = <T extends HTMLElement = HTMLElement>(selector: string, parent: ParentNode = document) => [
  ...parent.querySelectorAll<T>(selector),
];
export function esc(s: string) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function pref(key: string, value?: string) {
  try {
    if (value !== undefined) localStorage.setItem("tsuguspeak." + key, value);
    return localStorage.getItem("tsuguspeak." + key);
  } catch {
    return null;
  }
}

let noticeTimer = 0;
export function notice(message: string) {
  const el = $("#notice");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => (el.hidden = true), 4000);
}

const colors = [
  ["#f47b20", "#2f6fe0"],
  ["#e5484d", "#f5d90a"],
  ["#30a46c", "#0b7285"],
  ["#8e4ec6", "#f76b15"],
  ["#0091ff", "#ffc53d"],
  ["#d6409f", "#3e63dd"],
  ["#12a594", "#e93d82"],
  ["#5b5bd6", "#46a758"],
];

// Use UTF-16 code units, matching Ir's pattern.tsx even for non-BMP seeds.
export function face(id: string, seed = id, badge = "") {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
  const [fg, bg] = colors[(h >>> 0) % colors.length];
  let cells = "";
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 3; x++) {
      h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
      if (h & 1) {
        cells += `M${x} ${y}h1v1h-1z`;
        if (x < 2) cells += `M${4 - x} ${y}h1v1h-1z`;
      }
    }
  return `<span class="face" data-face="${esc(id)}"><svg viewBox="0 0 5 5" shape-rendering="crispEdges" aria-hidden="true"><rect width="5" height="5" fill="${bg}"/><path fill="${fg}" d="${cells}"/></svg>${badge}</span>`;
}

export const toggle = (key: string, on: boolean, label: string, disabled = false) =>
  `<button class="sw" type="button" role="switch" data-sw="${esc(key)}" aria-label="${esc(label)}" aria-checked="${on}"${disabled ? " disabled" : ""}></button>`;
export const choices = (key: string, index: number, labels: string[]) =>
  `<div class="pills" role="radiogroup" data-pl="${key}">${labels.map((label, i) => `<button role="radio" data-index="${i}" aria-checked="${i === index}">${esc(label)}</button>`).join("")}</div>`;
export const slider = (key: string, label: string, v: number, max: number) =>
  `<input type="range" class="rg" id="${key}" aria-label="${label}" min="0" max="${max}" value="${v}" style="--p:${(100 * v) / max}%">`;
export const select = (key: string, label: string) =>
  `<span class="sel-w"><select id="${key}" aria-label="${label}"></select>${icon("chevron-right", 14)}</span>`;

let anchor: HTMLElement | null = null;
export function dismiss(restore = false) {
  $("#pop")?.remove();
  if (!anchor?.matches(".cat")) anchor?.removeAttribute("aria-expanded");
  if (restore) anchor?.focus();
  anchor = null;
}

export function pop(at: HTMLElement, html: string, style = "", xy?: MouseEvent) {
  const again = anchor === at && !xy;
  dismiss();
  if (again) return;
  anchor = at;
  if (!at.matches(".cat")) at.setAttribute("aria-expanded", "true");
  const el = document.createElement("div");
  el.id = "pop";
  el.className = style;
  el.innerHTML = html;
  document.body.append(el);
  const r = at.getBoundingClientRect(),
    w = el.offsetWidth,
    h = el.offsetHeight;
  const side = at.matches(".who") && !phone.matches;
  const x = xy?.clientX ?? (side ? r.right + 8 : at.matches("#facts,#add") ? r.right - w : r.left);
  let y = xy?.clientY ?? (side ? r.top - 10 : r.bottom + 6);
  if (y + h > innerHeight - 10) {
    y = (xy?.clientY ?? (side ? innerHeight : r.top)) - 6 - h;
    el.style.setProperty("--from", "4px");
  }
  el.style.left = Math.max(10, Math.min(x, innerWidth - w - 10)) + "px";
  el.style.top = Math.max(10, y) + "px";
  el.style.maxHeight = Math.max(0, innerHeight - Math.max(10, y) - 10) + "px";
  return el;
}

document.addEventListener("pointerdown", (e) => {
  const target = e.target as Element;
  if (anchor && !target.closest("#pop") && !anchor.contains(target)) dismiss();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && anchor) dismiss(true);
});
