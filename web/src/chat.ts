import type { Log, Member } from "./api";
import { icon } from "./icon";
import type { Model } from "./model";
import { box } from "./picture";
import { $, esc, face, notice } from "./ui";

const minute = 60;
const two = (n: number) => String(n).padStart(2, "0");
const clock = (at: number) => {
  const d = new Date(at * 1000);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};
const day = (at: number) => new Date(at * 1000).toDateString();
function mark(at: number) {
  const d = new Date(at * 1000),
    now = new Date();
  const days = Math.round((Date.parse(now.toDateString()) - Date.parse(d.toDateString())) / 86400000);
  const name = ["今天", "昨天"][days] ?? `${d.getMonth() + 1}月${d.getDate()}日`;
  return (d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()}年`) + `${name} ${clock(at)}`;
}

// A log line as it is said: 加入了频道, 离开了频道, 从 X 移入了频道, 移至了 X, 被 X 移出了频道.
function passing({ kind, text }: Log) {
  if (kind === "join") return text.startsWith("来自 ") ? `从 ${text.slice(3)} 移入了频道` : "加入了频道";
  return text.replace(/^移至 /, "移至了 ").replace(/ 移出频道$/, " 移出了频道");
}
const moves = (item: Log) => item.kind === "join" || item.kind === "leave" || item.kind === "move";

/** The members an @ may name, by name, longest first: a name may begin another. */
export const named = (m: Model) =>
  [...m.members].filter((p) => p.name).sort((a, b) => b.name.length - a.name.length);

const inlines = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|https?:\/\/[^\s<>"'`，。；！？、（）《》【】「」]+|@/g;
function inline(text: string, people: Member[], me: string): string {
  let out = "",
    last = 0;
  inlines.lastIndex = 0;
  for (let hit; (hit = inlines.exec(text)); ) {
    let [all, code, bold] = hit,
      html = "";
    if (code) html = `<code>${esc(code)}</code>`;
    else if (bold) {
      html = `<b>${inline(bold, people, me)}</b>`;
      inlines.lastIndex = hit.index + all.length;
    } else if (all === "@") {
      const p = people.find((p) => text.startsWith(p.name, hit.index + 1));
      if (!p) continue;
      all += p.name;
      html = `<button class="at${p.id === me ? " me" : ""}" data-who="${esc(p.id)}"><i>@</i>${esc(p.name)}${face(p)}</button>`;
    } else {
      // The stop after an address is the sentence's; a bracket is its own only if it opened one.
      all = all.replace(/[.,;:!?*]+$/, "");
      if (all.endsWith(")") && !all.includes("(")) all = all.slice(0, -1);
      html = `<a href="${esc(all)}" target="_blank" rel="noopener noreferrer">${esc(all)}</a>`;
    }
    out += esc(text.slice(last, hit.index)) + html;
    last = inlines.lastIndex = hit.index + all.length;
  }
  return out + esc(text.slice(last));
}

/** A message's words: blocks and marks of code, bold, addresses, the members named. */
function words(text: string, people: Member[], me: string) {
  const parts = text.split(/```(?:[\w+#.-]*\n)?([\s\S]*?)```/);
  return parts
    .map((part, i) => {
      if (i % 2)
        return `<div class="code"><pre class="nobar">${esc(part.replace(/\n$/, ""))}</pre><button data-copy aria-label="复制" title="复制">${icon("copy", 14)}</button></div>`;
      // The end of the line a block stands after or before is the block's.
      if (i) part = part.replace(/^\n/, "");
      if (i < parts.length - 1) part = part.replace(/\n$/, "");
      return part && `<span>${inline(part, people, me)}</span>`;
    })
    .join("");
}

/** A message in one line, its marks dropped. */
export const plain = (item: Log) => {
  const text = item.text
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text || (item.image_url ? "图片" : "");
};

export async function copy(text: string, done = () => notice("已复制")) {
  try {
    await navigator.clipboard.writeText(text);
    done();
  } catch {
    notice("复制失败");
  }
}

function quoted(id: number, m: Model) {
  const item = m.logs.find((x) => x.id === id);
  if (!item) return `<div class="quote"><i></i><span class="cut">${id < (m.logs[0]?.id ?? 0) ? "较早的消息" : "已撤回"}</span></div>`;
  return `<button class="quote" data-to="${id}"><i></i><span class="cut"><b>${esc(item.user_name)}</b> ${esc(plain(item))}</span></button>`;
}

/** The room's conversation as Ir draws one: one's own at the right, a sender's run under one head;
 *  comings and goings in a row one line, where each one ended, those alike together. */
export function conversation(m: Model) {
  const people = named(m),
    me = m.user.id;
  // Who a line is about: the face, which opens their card, and the name.
  const author = (item: Log) => {
    const p = m.member(item.user_id);
    return `<button class="author"${p ? ` data-who="${esc(p.id)}"` : " disabled"}>${face(p ?? { id: item.user_id, avatar: item.user_avatar })}${esc(p?.name ?? item.user_name)}</button>`;
  };
  let out = "",
    open = false,
    passed: Log[] = [];
  const close = () => {
    if (open) out += "</div></div>";
    open = false;
  };
  const flush = () => {
    if (!passed.length) return;
    close();
    const last = new Map(passed.map((item) => [item.user_id, item]));
    const said = new Map<string, string[]>();
    for (const item of last.values()) {
      const text = passing(item);
      said.set(text, [...(said.get(text) ?? []), author(item)]);
    }
    for (const [text, names] of said) out += `<div class="ev">${names.join("")}<span>${esc(text)}</span></div>`;
    passed = [];
  };
  let prev: Log | undefined;
  for (const item of m.logs) {
    const at = item.created_at,
      gap = prev ? at - prev.created_at : Infinity;
    if (gap >= 60 * minute || (prev && day(at) !== day(prev.created_at))) {
      flush();
      close();
      out += `<div class="when-mark num">${mark(at)}</div>`;
    }
    if (moves(item)) passed.push(item);
    else {
      flush();
      if (item.kind !== "chat") {
        close();
        out += `<div class="ev">${author(item)}<span>${esc(item.text)}</span></div>`;
      } else {
        if (!open || prev?.user_id !== item.user_id || gap > 5 * minute) {
          close();
          open = true;
          const p = m.member(item.user_id);
          out += `<div class="run${item.user_id === me ? " own" : ""}"><button class="sender"${p ? ` data-who="${esc(p.id)}"` : " disabled"} aria-label="${esc(item.user_name)}">${face(p ?? { id: item.user_id, avatar: item.user_avatar })}</button>
            <div class="said"><div class="by"><span class="cut">${esc(p?.name ?? item.user_name)}</span><span class="time num">${clock(at)}</span></div>`;
        }
        const quote = item.reply_to ? quoted(item.reply_to, m) : "";
        out +=
          `<div class="m" data-log="${item.id}" data-time="${clock(at)}">` +
          (item.text || quote ? `<div class="bub">${quote}${words(item.text, people, me)}</div>` : "") +
          (item.image_url
            ? `<button class="pic" data-pic="${esc(item.image_url)}" aria-label="图片" style="${box(item.image_width, item.image_height)}"><img src="${esc(item.image_url)}/thumb" alt="" loading="lazy" decoding="async" draggable="false"></button>`
            : "") +
          "</div>";
      }
    }
    prev = item;
  }
  flush();
  close();
  return out;
}

/** To the message answered, its bubble a step deeper for a moment. */
export function jump(id: string) {
  const el = $(`#log [data-log="${id}"]`);
  if (!el) return;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
  const spot = $(".bub,.pic", el),
    own = getComputedStyle(spot).backgroundColor;
  const deep = getComputedStyle(document.documentElement).getPropertyValue("--fill-2");
  spot.animate([{ backgroundColor: own }, { backgroundColor: deep, offset: 0.22 }, { backgroundColor: deep, offset: 0.55 }, { backgroundColor: own }], {
    duration: 760,
    delay: still ? 0 : 180,
    easing: "cubic-bezier(0.25, 0.85, 0.35, 1)",
  });
}

// Each message's own time on the run's head, as the pointer passes it.
document.addEventListener("pointerover", (e) => {
  const line = (e.target as Element).closest<HTMLElement>(".m");
  if (line) $(".time", line.parentElement!).textContent = line.dataset.time!;
});
