import { can, Fault, type api as endpoints } from "./api";
import type { AudioEngine } from "./audio";
import { cueNames, type Cue } from "./cues";
import { icon } from "./icon";
import type { Model } from "./model";
import { pick } from "./picture";
import { esc, notice, sure } from "./ui";

const names = Object.keys(cueNames) as Cue[];

/** The server's sounds, on its settings page: which pack is heard, each of its sounds to try, one more brought in. */
export function soundsBlock(m: Model) {
  const now = m.settings.sound_pack ?? "",
    own = m.settings.sounds ?? {};
  const row = (id: string, name: string, note: string) =>
    `<div class="pack"><button class="item" role="radio" data-pack="${esc(id)}" aria-checked="${id === now}"><span class="cut">${esc(name)}</span><span class="hint num">${note}</span><span class="tick">${id === now ? icon("check", 15) : ""}</span></button>${
      id ? `<button class="act" data-unpack="${esc(id)}" aria-label="删除 ${esc(name)}">删除</button>` : ""
    }</div>`;
  return `<div class="packs" role="radiogroup" aria-label="提示音">${row("", "内置", "")}${m.packs
    .map((p) => row(p.id, p.name, `${Object.keys(p.files).length} / ${names.length}`))
    .join("")}</div>
    <div class="pack"><button class="item" data-import${m.packing ? " disabled" : ""}>${icon("plus", 15)}<span>${m.packing ? "导入中" : "导入音声包"}</span></button></div>
    <div class="tries">${names
      .map(
        (cue) =>
          `<button class="act" data-try="${cue}"${now && !own[cue] ? ' data-plain title="内置"' : ""}>${icon("play", 11)}<span>${cueNames[cue]}</span></button>`,
      )
      .join("")}</div>`;
}

export class Sounds {
  constructor(
    private m: Model,
    private api: typeof endpoints,
    private audio: AudioEngine,
    private draw: () => void,
    private fail: (error: unknown) => void,
  ) {}

  /** Read again as the page is opened: a pack may have been put in the server's folder. */
  load() {
    if (!can(this.m.user, "admin")) return;
    void this.api
      .sounds()
      .then(({ packs }) => {
        this.m.packs = packs;
        this.draw();
      })
      .catch(this.fail);
  }

  /** A press on the page; false: not one of these. */
  click(b: HTMLElement) {
    const { pack, unpack, try: cue } = b.dataset;
    if (cue) void this.audio.tryCue(cue as Cue).catch(() => notice("无法播放"));
    else if (pack !== undefined) this.choose(pack);
    else if (unpack) this.remove(b, unpack);
    else if ("import" in b.dataset) pick(([file]) => void this.bring(file), false, ".zip,application/zip");
    else return false;
    return true;
  }

  private choose(id: string) {
    void this.api
      .useSounds(id)
      .then((settings) => {
        this.m.data.settings = settings;
        this.draw();
      })
      .catch((e) => {
        this.fail(e);
        this.load();
      });
  }

  private remove(b: HTMLElement, id: string) {
    if (!sure(b, "确认删除")) return;
    void this.api
      .putSounds(id)
      .then(() => this.load())
      .catch(this.fail);
  }

  private async bring(file: File) {
    const m = this.m;
    if (m.packing) return;
    m.packing = true;
    this.draw();
    try {
      const { ready, idFor } = await import("./soundpack");
      const { name, body, left } = await ready(file, names).catch((e: Error) => {
        throw new Fault("bad_pack", e.message);
      });
      if (body.size > 2 << 20) throw new Fault("pack_too_large", "音声包不能超过 2 MB");
      const { pack, ignored } = await this.api.putSounds(idFor(file.name, name, m.packs), body);
      const out = [...left, ...ignored];
      notice(out.length ? `已导入，${out.length} 个文件未用：${out[0].file}，${out[0].reason}` : "已导入");
      m.packs = [...m.packs.filter((p) => p.id !== pack.id), pack];
    } catch (e) {
      this.fail(e);
    } finally {
      m.packing = false;
      this.draw();
    }
  }
}
