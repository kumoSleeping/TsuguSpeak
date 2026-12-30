import { icon, type Icon } from "./icon";

export const callStatus = '<span id="call-status" role="status" hidden></span>';
export const phone = matchMedia("(max-width:519px),(max-width:767px) and (max-aspect-ratio:4/5)");
const calm = matchMedia("(prefers-reduced-motion: reduce)");
export const reduced = () => calm.matches;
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
      if (o instanceof HTMLInputElement && n instanceof HTMLInputElement && o !== document.activeElement && o.value !== n.value)
        o.value = n.value;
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
export const themeNames = ["浅色", "深色", "跟随系统"] as const;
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

/** Ir's pushIn: a newly sent or received bubble rises softly into place; reduced motion fades only. */
export function pushIn(el: HTMLElement, side: "left" | "right" = "left") {
  el.style.transformOrigin = `${side} bottom`;
  const anim = el.animate(
    reduced()
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [
          { opacity: 0, transform: "translateY(6px) scale(0.985)" },
          { opacity: 1, transform: "none" },
        ],
    {
      duration: reduced() ? 150 : 220,
      easing: "cubic-bezier(0.25, 0.85, 0.35, 1)",
      fill: "backwards",
    },
  );
  void anim.finished.then(
    () => (el.style.transformOrigin = ""),
    () => {},
  );
}

let noticeTimer = 0;
let noticeLeave = 0;
export function notice(message: string) {
  const el = $("#notice");
  clearTimeout(noticeTimer);
  clearTimeout(noticeLeave);
  delete el.dataset.leaving;
  el.textContent = message;
  el.hidden = false;
  noticeTimer = window.setTimeout(() => {
    if (reduced()) {
      el.hidden = true;
      return;
    }
    el.dataset.leaving = "";
    noticeLeave = window.setTimeout(() => {
      delete el.dataset.leaving;
      el.hidden = true;
    }, 150);
  }, 4000);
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
    if (img.matches?.(".tile img")) img.outerHTML = esc(img.dataset.letter!);
  },
  true,
);

export const hueOf = (seed: string) => colors[(hash(seed) >>> 0) % colors.length][2];

export function identicon(seed: string) {
  let h = hash(seed);
  const [fg, bg] = colors[(h >>> 0) % colors.length];
  const cells: [number, number][] = [];
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 3; x++) {
      h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
      if (h & 1) {
        cells.push([x, y]);
        if (x < 2) cells.push([4 - x, y]);
      }
    }
  return { fg, bg, cells };
}

export type Tiled = { id: string; name: string; avatar?: string };
/** A channel's or a group's face, square where a member's is round: the picture chosen for it,
 *  else the first letter of its name on a ground of its own hue. */
export const tile = ({ id, name, avatar }: Tiled, badge = "") => {
  const letter = [...name.trim()][0]?.toUpperCase() ?? "";
  return `<span class="tile" style="--h:${hueOf(id)}" aria-hidden="true">${avatar ? `<img src="${esc(avatar)}" alt="" data-letter="${esc(letter)}" decoding="sync" draggable="false">` : esc(letter)}${badge}</span>`;
};

function pattern(seed: string) {
  const { fg, bg, cells: pts } = identicon(seed);
  let cells = "";
  for (const [x, y] of pts) cells += `M${x} ${y}h1v1h-1z`;
  return `<svg viewBox="0 0 5 5" shape-rendering="crispEdges" aria-hidden="true"><rect width="5" height="5" fill="${bg}"/><path fill="${fg}" d="${cells}"/></svg>`;
}

export const app = "TsuguSpeak";
/** The server's own picture, else the program's mark. */
export const brand = (url = "", size = 36) =>
  `<img class="brand-i" src="${esc(url || "/tsuguspeak-144.png")}" alt="" width="${size}" height="${size}">`;

/** Ir's AvatarKey: a face that is changed by a press, a camera over it under the pointer. */
export const faceKey = (id: string, label: string, inner: string) =>
  `<button class="fk" type="button" id="${id}" aria-label="${label}" title="${label}">${inner}<span class="veil">${icon("camera", 20)}</span></button>`;

/** Ir's profile card: a banner in the face's hue, the face on its edge, the name, then the rest.
 *  own: its face is a key that changes it. */
export function card(p: Faced, name: string, sub: string, rest: string, own = false, picture = face(p)) {
  const hue = hueOf(p.seed ?? p.id);
  return `<div class="glow" style="--h:${hue}">${p.avatar ? `<img src="${esc(p.avatar)}" alt="">` : ""}</div><div class="card-b"><span class="card-f">${own ? faceKey("face", "换头像", picture) : picture}</span>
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

export const loginUrl = (token: string) => `${location.origin}/#login=${token}`;
/** A one-time link just issued: it can be read, chosen and copied. */
export const issued = (url: string) =>
  `<div class="issued"><div><code class="nobar">${esc(url)}</code><button class="key" type="button" data-copy aria-label="复制" title="复制">${icon("copy", 14)}</button></div><small>24 小时内可用一次</small></div>`;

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
    w = el.offsetWidth;
  let h = el.offsetHeight;
  let y = xy?.clientY ?? (side ? r.top - 10 : r.bottom + 6);
  const over = y + h > innerHeight - 8;
  if (over && !xy && !side && r.top > innerHeight / 2) {
    const avail = Math.max(180, Math.floor(r.top - 14));
    if (h > avail) {
      el.style.maxHeight = avail + "px";
      h = avail;
    }
    y = Math.max(8, r.top - 6 - h);
  } else {
    if (over) y = (xy?.clientY ?? (side ? innerHeight - 2 : r.top)) - 6 - h;
    y = Math.max(8, y);
    el.style.maxHeight = innerHeight - y - 8 + "px";
  }
  const x = xy?.clientX ?? (side ? r.right + 8 : end ? r.right - w : r.left);
  el.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + "px";
  el.style.top = y + "px";
  el.style.transformOrigin = `${over && !side ? "bottom" : "top"} ${end ? "right" : "left"}`;
}

// A surface going away keeps its look for the fade but is no longer found or pressed.
function fold(el: HTMLElement) {
  el.removeAttribute("id");
  el.inert = true;
  el.dataset.closed = "";
  el.dispatchEvent(new Event("close"));
  window.setTimeout(() => el.remove(), reduced() ? 0 : 150);
}

let anchor: HTMLElement | null = null;
let opener: HTMLElement | null = null;
const dismissListeners = new Set<() => void>();
export function onDismiss(fn: () => void) {
  dismissListeners.add(fn);
}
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
  if (el) {
    fold(el);
    window.setTimeout(() => {
      if (!$("#pop")) for (const fn of dismissListeners) fn();
    }, 220);
  }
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
  place(el, at, { side: at.matches(".who") && !phone.matches, end: at.matches("#add,#gear,#server-face"), xy });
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
