import type { api as endpoints, Log, Member } from "./api";
import { plain } from "./chat";
import { icon } from "./icon";
import type { Model } from "./model";
import { accept, pick, shrink, type Shot } from "./picture";
import { $, all, draw, esc, face, notice, reduced } from "./ui";

export const composer = `<form class="box" id="say">
  <div id="ats" class="pop menu nobar" role="listbox" aria-label="成员" inert></div>
  <div id="answer-wrap" class="reveal" inert><div class="reveal-in"><button id="answer" type="button" aria-label="取消引用"></button></div></div>
  <div id="shots-wrap" class="reveal" inert><div class="reveal-in"><div id="shots" class="nobar"></div></div></div>
  <div class="typed"><button class="key" id="attach" type="button" aria-label="图片" title="图片">${icon("image-plus", 17)}</button>
  <textarea id="txt" rows="1" aria-label="消息" enterkeyhint="send" autocomplete="off"></textarea>
  <button class="send" aria-label="发送" disabled><span>${icon("arrow-up", 16)}</span></button></div></form>`;

/** What is being written, kept for each room: the words, the message answered, the pictures. */
export class Compose {
  private replies = new Map<string, number>();
  private shots = new Map<string, Shot[]>();
  private sending = new Set<string>();
  private options: Member[] = [];
  private at = 0;
  private width = 0;
  // Words measured in a narrow box wrap far too tall: measure again once the width changes.
  private widened = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width === this.width) return;
    this.width = entry.contentRect.width;
    requestAnimationFrame(() => this.fit());
  });

  constructor(
    private m: Model,
    private api: typeof endpoints,
    private sent: (item: Log) => void,
    private fail: (error: unknown) => void,
  ) {
    const room = $("#room");
    room.addEventListener("dragover", (e) => {
      if (!m.selected || (m.selected.locked && !m.joined) || m.page || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      $("#say").classList.add("over");
    });
    for (const name of ["dragleave", "drop"] as const)
      room.addEventListener(name, (e) => {
        if (name === "dragleave" && room.contains(e.relatedTarget as Node)) return;
        $("#say")?.classList.remove("over");
        if (
          name === "dragleave" ||
          !m.selected ||
          (m.selected.locked && !m.joined) ||
          m.page ||
          !e.dataTransfer?.files.length
        )
          return;
        e.preventDefault();
        void this.attach([...e.dataTransfer.files]);
      });
  }

  private get text() {
    return $<HTMLTextAreaElement>("#txt");
  }

  /** The box of a room just drawn. */
  bind() {
    const text = this.text;
    this.widened.disconnect();
    this.width = 0;
    this.widened.observe(text);
    text.value = this.m.drafts.get(this.m.view) ?? "";
    text.oninput = () => {
      this.m.drafts.set(this.m.view, text.value);
      this.draw();
      this.suggest();
    };
    text.onselect = text.onclick = () => this.suggest();
    text.onblur = () => this.close();
    text.onkeydown = (e) => this.key(e);
    text.onpaste = (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (!files.length || e.clipboardData!.getData("text/plain")) return;
      e.preventDefault();
      void this.attach(files);
    };
    $("#attach").onclick = () => pick((files) => void this.attach(files), true, accept);
    $("#answer").onclick = () => this.answer();
    $("#shots").onclick = (e) => {
      const at = (e.target as Element).closest<HTMLElement>("[data-drop-shot]")?.dataset.dropShot;
      if (at === undefined || this.sending.has(this.m.view)) return;
      const [shot] = this.shots.get(this.m.view)!.splice(+at, 1);
      window.setTimeout(() => URL.revokeObjectURL(shot.url), 240);
      this.draw();
    };
    const list = $("#ats");
    // The words keep the focus.
    list.onpointerdown = (e) => e.preventDefault();
    list.onclick = (e) => {
      const at = (e.target as Element).closest<HTMLElement>("[data-i]")?.dataset.i;
      if (at) this.name(this.options[+at]);
    };
    $("#say").onsubmit = (e) => {
      e.preventDefault();
      void this.send();
    };
    this.draw(true);
  }

  /** The message to answer; none: not any more. */
  answer(id?: number) {
    if (id) this.replies.set(this.m.view, id);
    else this.replies.delete(this.m.view);
    this.draw();
    this.text.focus();
  }

  private snapRows() {
    for (const id of ["#answer-wrap", "#shots-wrap"]) {
      const el = $(id);
      if (!el) continue;
      el.classList.add("snap");
      requestAnimationFrame(() => el.classList.remove("snap"));
    }
  }

  draw(snap = false) {
    const text = this.text;
    if (!text) return;
    if (snap) this.snapRows();
    const id = this.m.view,
      shots = this.shots.get(id) ?? [],
      busy = this.sending.has(id);
    this.fit();
    const sendBtn = $<HTMLButtonElement>(".send");
    sendBtn.disabled = busy || (!text.value.trim() && !shots.length);
    sendBtn.classList.toggle("busy", busy);
    draw($("span", sendBtn), busy ? `<i class="ic spin">${icon("loader", 15)}</i>` : icon("arrow-up", 16));

    const item = this.m.logs.find((x) => x.id === this.replies.get(id));
    if (!item) this.replies.delete(id);
    const answerWrap = $("#answer-wrap"),
      answer = $("#answer");
    answerWrap.toggleAttribute("data-open", !!item);
    answerWrap.inert = !item;
    if (item) draw(answer, `${icon("reply", 13)}<b>${esc(item.user_name)}</b><span class="cut">${esc(plain(item))}</span>`);

    const shotsWrap = $("#shots-wrap"),
      tray = $("#shots");
    shotsWrap.toggleAttribute("data-open", shots.length > 0);
    shotsWrap.inert = !shots.length;
    tray.classList.toggle("busy", busy);
    if (shots.length)
      draw(
        tray,
        shots
          .map(
            (s, i) =>
              `<span class="shot"><img src="${s.url}" alt=""><button type="button" data-drop-shot="${i}" aria-label="移除">${icon("x", 12)}</button></span>`,
          )
          .join(""),
      );
  }

  /** As tall as what is typed. Empty is one line: the placeholder is not measured. */
  private fit() {
    const text = this.text;
    if (!text) return;
    text.style.height = "";
    if (text.value) text.style.height = Math.min(text.scrollHeight, 220) + "px";
  }

  private async attach(files: File[]) {
    const id = this.m.view,
      images = files.filter((f) => accept.includes(f.type) && f.type);
    if (images.length < files.length) notice("只能发送图片");
    for (const file of images) {
      const shots = this.shots.get(id) ?? [];
      if (shots.length >= 9) return notice("一次最多 9 张图片");
      try {
        const shot = await shrink(file);
        this.shots.set(id, [...(this.shots.get(id) ?? []), shot]);
      } catch (e) {
        notice((e as Error).message === "too big" ? "图片超过 5 MB" : "无法读取图片");
      }
      this.draw();
    }
    if (id === this.m.view) this.text?.focus();
  }

  private async send() {
    const id = this.m.view,
      typed = this.text.value,
      reply = this.replies.get(id);
    let text = typed.trim();
    const shots = this.shots.get(id) ?? [];
    if (this.sending.has(id) || (!text && !shots.length)) return;
    if ([...text].length > 1000) return notice("消息最多 1000 字");
    if (!reduced())
      $(".send span")?.animate([{ transform: "scale(0.86)" }, { transform: "none" }], {
        duration: 200,
        easing: "cubic-bezier(0.2, 0.9, 0.3, 1)",
      });
    // Ir's composer snap: rows over the box collapse together as the sent bubble rises in.
    this.snapRows();
    this.replies.delete(id);
    if (shots.length) this.sending.add(id);
    this.write("");
    this.text.focus();
    let first = true;
    try {
      // One picture to a message, the words with the first.
      do {
        const shot = shots[0];
        const image_url = shot && (await this.api.upload(id, shot.blob)).url;
        this.sent(await this.api.chat(id, { text, image_url, reply_to: first ? reply : undefined }));
        first = false;
        text = "";
        if (shot) {
          const url = shots.shift()!.url;
          window.setTimeout(() => URL.revokeObjectURL(url), 240);
        }
        this.draw(true);
      } while (shots.length);
    } catch (e) {
      if (first && !this.m.drafts.get(id)) {
        if (reply) this.replies.set(id, reply);
        if (id === this.m.view && this.text) this.write(typed);
        else this.m.drafts.set(id, typed);
      }
      this.fail(e);
    } finally {
      this.sending.delete(id);
      this.draw();
    }
  }

  private write(value: string, caret = value.length) {
    this.text.value = value;
    this.text.setSelectionRange(caret, caret);
    this.m.drafts.set(this.m.view, value);
    this.draw();
    this.close();
  }

  private key(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    const n = this.options.length;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (n && step) {
      this.at = (this.at + step + n) % n;
      this.list();
    } else if (n && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey) this.name(this.options[this.at]);
    else if (n && e.key === "Escape") this.close();
    else if (e.key === "Enter" && !e.shiftKey) void this.send();
    else if (this.replies.has(this.m.view) && (e.key === "Escape" || (e.key === "Backspace" && !this.text.value)))
      this.answer();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  // The @ before the caret and what was typed after it.
  private typed() {
    const { value, selectionStart, selectionEnd } = this.text;
    if (selectionStart !== selectionEnd) return;
    return /(?:^|[^\w@])@([^\s@]{0,24})$/.exec(value.slice(0, selectionStart))?.[1];
  }

  private suggest() {
    const typed = this.typed()?.toLowerCase(),
      m = this.m;
    if (typed === undefined) return this.close();
    const near = (p: Member) => Number(p.channel_id === m.view);
    this.options = m.members
      .filter((p) => p.id !== m.user.id && p.name.toLowerCase().includes(typed) && p.name.toLowerCase() !== typed)
      .sort((a, b) => near(b) - near(a))
      .slice(0, 8);
    this.at = 0;
    this.list();
  }

  private list() {
    const el = $("#ats");
    const open = this.options.length > 0;
    el.toggleAttribute("data-open", open);
    el.inert = !open;
    if (!open) return;
    draw(
      el,
      this.options
        .map(
          (p, i) =>
            `<button class="item" type="button" role="option" data-i="${i}" aria-selected="${i === this.at}">${face(p)}<span class="cut">${esc(p.name)}</span></button>`,
        )
        .join(""),
    );
    all(".item", el)[this.at]?.scrollIntoView({ block: "nearest" });
  }

  private close() {
    this.options = [];
    const el = $("#ats");
    if (el) {
      el.removeAttribute("data-open");
      el.inert = true;
    }
  }

  private name(p: Member) {
    const { value, selectionStart } = this.text,
      from = selectionStart - this.typed()!.length;
    this.write(value.slice(0, from) + p.name + " " + value.slice(selectionStart), from + p.name.length + 1);
  }
}
