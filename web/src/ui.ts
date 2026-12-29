import { icon, type Icon } from "./icon";

export const phone = matchMedia("(max-width:519px),(max-width:767px) and (max-aspect-ratio:4/5)");
export const $ = <T extends HTMLElement = HTMLElement>(selector: string, parent: ParentNode = document) =>
  parent.querySelector<T>(selector)!;
export const all = <T extends HTMLElement = HTMLElement>(selector: string, parent: ParentNode = document) => [
  ...parent.querySelectorAll<T>(selector),
];
export function esc(s: string) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function morph(now: Element, next: ParentNode) {
  const had = [...now.childNodes],
    want = [...next.childNodes];
  for (const [i, n] of want.entries()) {
    const o = had[i];
    if (!o) now.append(n);
    else if (o.nodeName !== n.nodeName) o.replaceWith(n);
    else if (o instanceof Element && n instanceof Element) {
      // A canvas holds its drawing in its size: it stays as it is.
      const own = (name: string) => o.matches("canvas") && !name.startsWith("data-");
      for (const { name, value } of n.attributes) if (o.getAttribute(name) !== value) o.setAttribute(name, value);
      for (const { name } of [...o.attributes]) if (!n.hasAttribute(name) && !own(name)) o.removeAttribute(name);
      morph(o, n);
    } else if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue;
  }
  for (const o of had.slice(want.length)) o.remove();
}
/** Bring el to this markup, touching only what differs: what stays keeps its focus, hover and motion. */
export function patch(el: Element, html: string) {
  const next = document.createElement("template");
  next.innerHTML = html;
  morph(el, next.content);
  // What was drawn inside it on its own went with this: it is due again.
  for (const inner of all("*", el)) rendered.delete(inner);
}
const rendered = new WeakMap<Element, string>();
/** patch, when the markup is not what el was last given. */
export function draw(el: HTMLElement, s: string) {
  if (rendered.get(el) === s) return;
  patch(el, s);
  rendered.set(el, s);
}

/** A value kept on this device; null forgets it. */
export function pref(key: string, value?: string | null) {
  try {
    if (value === null) localStorage.removeItem("tsuguspeak." + key);
    else if (value !== undefined) localStorage.setItem("tsuguspeak." + key, value);
    return localStorage.getItem("tsuguspeak." + key);
  } catch {
    return null;
  }
}

const dark = matchMedia("(prefers-color-scheme: dark)");
export const themes = ["light", "dark", "auto"] as const;
export const theme = () => {
  const kept = pref("theme");
  return kept === "light" || kept === "dark" ? kept : "auto";
};
export function setTheme(value: (typeof themes)[number]) {
  pref("theme", value === "auto" ? null : value);
  document.documentElement.dataset.theme = value === "auto" ? (dark.matches ? "dark" : "light") : value;
}
dark.addEventListener("change", () => {
  if (theme() === "auto") setTheme("auto");
});

let noticeTimer = 0;
export function notice(message: string) {
  const el = $("#notice");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => (el.hidden = true), 4000);
}

// Two colours of a face and the OKLCH hue of its ground, which tints its card.
const colors: [string, string, number][] = [
  ["#f47b20", "#2f6fe0", 261],
  ["#e5484d", "#f5d90a", 100],
  ["#30a46c", "#0b7285", 215],
  ["#8e4ec6", "#f76b15", 45],
  ["#0091ff", "#ffc53d", 84],
  ["#d6409f", "#3e63dd", 267],
  ["#12a594", "#e93d82", 1],
  ["#5b5bd6", "#46a758", 147],
];

function hash(seed: string) {
  let h = 0x811c9dc5;
  // Use UTF-16 code units, matching Ir's pattern.tsx even for non-BMP seeds.
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
  return h;
}

export type Faced = { id: string; seed?: string; avatar?: string };
/** A face: the picture chosen for it, else its pattern. */
export const face = ({ id, seed = id, avatar }: Faced, badge = "") =>
  `<span class="face" data-face="${esc(id)}">${avatar ? `<img src="${esc(avatar)}" alt="" data-seed="${esc(seed)}" decoding="sync" draggable="false">` : pattern(seed)}${badge}</span>`;
// A picture that cannot be had leaves the pattern in its place.
document.addEventListener(
  "error",
  (e) => {
    const img = e.target as HTMLElement;
    if (img.matches?.(".face img")) img.outerHTML = pattern(img.dataset.seed!);
  },
  true,
);

function pattern(seed: string) {
  let h = hash(seed);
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
  return `<svg viewBox="0 0 5 5" shape-rendering="crispEdges" aria-hidden="true"><rect width="5" height="5" fill="${bg}"/><path fill="${fg}" d="${cells}"/></svg>`;
}

export const app = "TsuguSpeak";
/** The server's own picture, else the program's mark. */
export const brand = (url = "", size = 36) =>
  url
    ? `<img class="brand-i" src="${esc(url)}" alt="" width="${size}" height="${size}">`
    : `<svg class="brand-i" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="var(--ink)"/><path d="M12 18h20v5.5h-7V46h-6V23.5h-7z" fill="var(--paper)"/><path d="M45 33.2c-1.2-2.6-3.6-3.9-6.6-3.9-3.4 0-5.7 1.5-5.7 4 0 5.4 12.7 2.6 12.7 8.4 0 2.7-2.6 4.4-6.3 4.4-3.5 0-6.2-1.5-7.3-4.3" transform="translate(3.5 -1.5)" fill="none" stroke="var(--paper)" stroke-width="5"/></svg>`;

/** Ir's AvatarKey: a face that is changed by a press, a camera over it under the pointer. */
export const faceKey = (id: string, label: string, inner: string) =>
  `<button class="fk" type="button" id="${id}" aria-label="${label}" title="${label}">${inner}<span class="veil">${icon("camera", 20)}</span></button>`;

/** Ir's profile card: a banner in the face's hue, the face on its edge, the name, then the rest.
 *  own: its face is a key that changes it. */
export function card(p: Faced, name: string, sub: string, rest: string, own = false) {
  const hue = colors[(hash(p.seed ?? p.id) >>> 0) % colors.length][2];
  return `<div class="glow" style="--h:${hue}">${p.avatar ? `<img src="${esc(p.avatar)}" alt="">` : ""}</div><div class="card-b"><span class="card-f">${own ? faceKey("face", "换头像", face(p)) : face(p)}</span>
    <div class="card-n">${name}</div>${sub ? `<div class="card-s num">${sub}</div>` : ""}${rest}</div>`;
}

export const toggle = (key: string, on: boolean, label: string, disabled = false) =>
  `<button class="sw" type="button" role="switch" data-sw="${esc(key)}" aria-label="${esc(label)}" aria-checked="${on}"${disabled ? " disabled" : ""}></button>`;
export const segments = (key: string, label: string, index: number, items: string[], names = items) =>
  `<div class="seg num" role="radiogroup" aria-label="${label}" data-seg="${key}">${items.map((item, i) => `<button type="button" role="radio" data-index="${i}" aria-label="${names[i]}" aria-checked="${i === index}">${item}</button>`).join("")}</div>`;
export const slider = (key: string, label: string, v: number, max: number) =>
  `<input type="range" class="rg" id="${key}" aria-label="${label}" min="0" max="${max}" value="${v}" style="--p:${(100 * v) / max}%">`;
/** A line of a panel: its mark, its name, its control at the right. */
export const line = (name: string, control: string, mark?: Icon) =>
  `<div class="ln">${mark ? `<span class="mk">${icon(mark)}</span>` : ""}<span class="nm">${name}</span>${control}</div>`;
export const chooser = (key: string, label: string, text = "") =>
  `<button class="choose" type="button" data-choose="${esc(key)}" aria-haspopup="listbox" aria-label="${esc(label)}"><span class="cut">${esc(text)}</span>${icon("chevron-right", 14)}</button>`;

/** What takes something away: the first press asks in place, true for the second. */
export function sure(b: HTMLElement, words: string) {
  if (b.classList.contains("sure")) return true;
  const label = $("[data-label]", b) ?? b,
    text = label.textContent;
  b.classList.add("sure");
  label.textContent = words;
  const reset = () => {
    clearTimeout(timer);
    b.classList.remove("sure");
    label.textContent = text;
  };
  const timer = window.setTimeout(reset, 4000);
  b.addEventListener("blur", reset, { once: true });
  return false;
}

// Ir's Tip: a key's name over it under a pointer. What a title says is taken from it as it is shown,
// so the browser's own never comes.
let tipTimer = 0;
function untip() {
  clearTimeout(tipTimer);
  $("#tip")?.remove();
}
document.addEventListener("pointerover", (e) => {
  const at = (e.target as Element).closest<HTMLElement>("[title],[data-tip]");
  if (e.pointerType !== "mouse" || at?.contains(e.relatedTarget as Node)) return;
  untip();
  if (!at) return;
  if (at.title) {
    at.dataset.tip = at.title;
    at.removeAttribute("title");
  }
  tipTimer = window.setTimeout(() => {
    if (!at.isConnected || !at.dataset.tip || at.ariaExpanded === "true") return;
    const el = document.createElement("div");
    el.id = "tip";
    el.textContent = at.dataset.tip;
    document.body.append(el);
    const r = at.getBoundingClientRect(),
      over = r.top - el.offsetHeight - 6;
    el.style.left = Math.max(8, Math.min(r.left + (r.width - el.offsetWidth) / 2, innerWidth - el.offsetWidth - 8)) + "px";
    el.style.top = (over < 8 ? r.bottom + 6 : over) + "px";
  }, 350);
});
for (const name of ["pointerdown", "keydown", "wheel"]) document.addEventListener(name, untip, { capture: true, passive: true });
document.addEventListener("pointerleave", untip);

type Place = { end?: boolean; side?: boolean; xy?: MouseEvent };
function place(el: HTMLElement, at: HTMLElement, { end, side, xy }: Place) {
  document.body.append(el);
  const r = at.getBoundingClientRect(),
    w = el.offsetWidth,
    h = el.offsetHeight;
  const x = xy?.clientX ?? (side ? r.right + 8 : end ? r.right - w : r.left);
  let y = xy?.clientY ?? (side ? r.top - 10 : r.bottom + 6);
  const over = y + h > innerHeight - 8;
  if (over) y = (xy?.clientY ?? (side ? innerHeight - 2 : r.top)) - 6 - h;
  y = Math.max(8, y);
  el.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + "px";
  el.style.top = y + "px";
  el.style.maxHeight = innerHeight - y - 8 + "px";
  el.style.transformOrigin = `${over && !side ? "bottom" : "top"} ${end ? "right" : "left"}`;
}

// A surface going away keeps its look for the fade but is no longer found or pressed.
function fold(el: HTMLElement) {
  el.removeAttribute("id");
  el.inert = true;
  el.dataset.closed = "";
  el.dispatchEvent(new Event("close"));
  window.setTimeout(() => el.remove(), 100);
}

let anchor: HTMLElement | null = null;
let opener: HTMLElement | null = null;
function shut(restore = false) {
  const list = $("#list");
  if (list) fold(list);
  opener?.removeAttribute("aria-expanded");
  if (restore) opener?.focus();
  opener = null;
}
export function dismiss(restore = false) {
  shut();
  const el = $("#pop");
  if (el) fold(el);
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
  el.className = "pop nobar " + style;
  el.innerHTML = html;
  place(el, at, { side: at.matches(".who") && !phone.matches, end: at.matches("#facts,#add,#gear,#server-face"), xy });
  return el;
}

export type Option = { value: string; label: string; hint?: string };
/** Ir's Choose: our own list under its key, a check at the one picked. */
export function list(at: HTMLElement, options: Option[], value: string, pick: (value: string) => void) {
  const again = opener === at;
  shut();
  if (again) return;
  opener = at;
  at.setAttribute("aria-expanded", "true");
  const el = document.createElement("div");
  el.id = "list";
  el.className = "pop menu nobar";
  el.role = "listbox";
  el.style.minWidth = at.offsetWidth + "px";
  el.innerHTML = options
    .map(
      (o, i) => `<button class="item" type="button" role="option" data-i="${i}" aria-selected="${o.value === value}">
      <span class="cut">${esc(o.label)}</span>${o.hint ? `<span class="hint">${esc(o.hint)}</span>` : ""}<span class="tick">${o.value === value ? icon("check", 14) : ""}</span></button>`,
    )
    .join("");
  el.onclick = (e) => {
    const i = (e.target as Element).closest<HTMLElement>("[data-i]")?.dataset.i;
    if (i === undefined) return;
    shut(true);
    pick(options[+i].value);
  };
  el.onkeydown = (e) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const items = all(".item", el);
    items[(items.indexOf(document.activeElement as HTMLElement) + step + items.length) % items.length].focus();
  };
  place(el, at, { end: true });
  ($("[aria-selected=true]", el) ?? $(".item", el))?.focus({ preventScroll: true });
}

/** A chooser in a panel: its key shows what is picked. Returns its redraw. */
export function choose(b: HTMLElement, options: () => Option[], value: () => string, pick: (value: string) => void) {
  const draw = () => {
    $("span", b).textContent = options().find((o) => o.value === value())?.label ?? "";
  };
  draw();
  b.onclick = () =>
    list(b, options(), value(), (next) => {
      pick(next);
      draw();
    });
  return draw;
}

document.addEventListener("pointerdown", (e) => {
  const target = e.target as Element;
  if (target.closest("#list") || opener?.contains(target)) return;
  shut();
  if (anchor && !target.closest("#pop") && !anchor.contains(target)) dismiss();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (opener) shut(true);
  else if (anchor) dismiss(true);
});
