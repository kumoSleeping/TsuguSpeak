import { membersPage } from "./members";
import { metrics } from "./network";
import { icon, type Icon } from "./icon";
import { $, app, brand, callStatus, esc, faceKey, patch, segments, toggle } from "./ui";
import type { Model } from "./model";
import { soundsBlock } from "./sounds";

// Each page's own quiet colour, as in Ir's settings list.
const pages: Record<string, [string, Icon, string]> = {
  server: ["服务器", "server", "oklch(.6 .02 260)"],
  members: ["成员", "users", "oklch(.6 .1 150)"],
  net: ["语音", "audio-lines", "oklch(.64 .1 70)"],
  agent: ["语音 Agent", "bot", "oklch(.58 .11 300)"],
  update: ["更新", "arrow-up", "oklch(.58 .09 235)"],
};
export const bitrates = [24, 32, 48, 64];

/** Ir's Field: its name at the left, its value or control at the right. */
export const field = (name: string, value: string) =>
  `<div class="fd"><span class="nm">${esc(name)}</span><span class="v num">${value}</span></div>`;
/** Ir's Block: apart from the next by a hairline and its room. */
export const block = (body: string, title = "", note = "") =>
  `<section class="bk">${title ? `<h2>${title}<span class="num">${note}</span></h2>` : ""}${body}</section>`;

export function networkDetails(model: Model) {
  if (model.media !== "live") return "";
  return metrics(model.network)
    .map(([label, value]) => field(label, value))
    .join("");
}

function bytes(size: number) {
  return size >= 1048576 ? `${(size / 1048576).toFixed(1)} MB` : `${Math.ceil(size / 1024)} KB`;
}

function updatePage(m: Model) {
  const u = m.update,
    busy = m.updateBusy;
  const action = (name: string, text: string, disabled = busy) =>
    `<button class="act" data-update="${name}"${disabled ? " disabled" : ""}><span data-label>${text}</span></button>`;
  const error = m.updateError || (u?.error ? `更新失败：${u.error}` : u?.phase === "failed" ? "更新失败" : "");
  const message = error ? `<p class="note err" role="alert">${esc(error)}</p>` : "";
  if (!u) return error ? block(field("版本", action("read", "重试")) + message) : "";
  const downloading = u.phase === "downloading",
    restarting = u.phase === "restarting";
  const size = u.size ?? 0,
    progress = size > 0 ? Math.min(100, Math.max(0, Math.floor(((u.got ?? 0) * 100) / size))) : null;
  const latest = u.checkedAt && !u.available && !busy && !error;
  let body = field(
    "版本",
    `${latest ? "<span>已是最新</span>" : ""}${esc(u.current)}${u.source ? action("check", u.phase === "checking" ? "检查中" : "检查更新") : ""}`,
  );
  if (u.source) body += field("Beta 更新", toggle("beta", u.beta, "Beta 更新", busy));
  if (u.available || downloading || restarting) {
    const state = restarting ? "重启中" : downloading ? `下载中${progress === null ? "" : ` ${progress}%`}` : "";
    body += field(
      `新版本 ${u.latest ?? ""}`,
      state || `${size ? bytes(size) : ""}${action("install", "更新并重启")}`,
    );
    if (downloading)
      body += `<div class="cap" role="progressbar" aria-label="下载进度" ${progress === null ? "" : `aria-valuenow="${progress}"`}><i style="transform:scaleX(${(progress ?? 0) / 100})"></i></div>`;
    if (u.notes) body += `<p class="note">${esc(u.notes)}</p>`;
  }
  body += message;
  return block(body) + (u.engine_restart_pending ? block(field("语音引擎有新版本", action("engine", "重启"))) : "");
}

function pageBody(m: Model) {
  if (m.page === "members") return membersPage(m);
  if (m.page === "update") return updatePage(m);
  if (m.page === "server")
    return block(
      field("图标", faceKey("server-face", "换图标", brand(m.settings.face))) +
        `<div class="fd"><label class="nm" for="server-name">名称</label><input class="field" id="server-name" value="${esc(m.settings.server_name || app)}" maxlength="32" autocomplete="off"></div>`,
    ) + block(soundsBlock(m), "提示音");
  const s = m.settings;
  if (m.page === "agent") return block(field("允许邀请", toggle("agent", s.voice_agent_enabled, "允许邀请语音 Agent")));
  return (
    (m.media === "live" ? block('<div class="media-network"></div>', "当前通话") : "") +
    block(
      field(
        "码率上限",
        `${segments("cap", "码率上限", bitrates.indexOf(s.bitrate_cap_kbps), bitrates.map(String))}<span>kbps</span>`,
      ),
    ) +
    block(
      s.routes
        .map((r) => field(r.name, r.id === s.default_route_id ? "默认" : toggle(r.id, r.enabled, r.name)))
        .join(""),
      "线路",
    )
  );
}

let previous = "";
/** What a press already changed in place is not drawn again. */
export function settle(m: Model) {
  previous = m.page + pageBody(m);
}

export function settings(m: Model) {
  const body = pageBody(m);
  if ($(".pg") && previous === m.page + body) return;
  const same = $(".pg") && previous.startsWith(m.page);
  previous = m.page + body;
  if (same) {
    patch($(".pg > div"), body);
    return;
  }
  const [name, i, color] = pages[m.page];
  const tag = (key: string) => (key === "agent" ? '<span class="tag">实验</span>' : "");
  $("#tree").innerHTML = Object.entries(pages)
    .map(
      ([key, [label, item, c]]) =>
        `<button class="nav" data-page="${key}" role="treeitem" aria-selected="${key === m.page}"><span style="color:${c}">${icon(item, 18)}</span>${label}${tag(key)}</button>`,
    )
    .join("");
  delete $("#room").dataset.pane;
  $("#room").innerHTML =
    `<div class="bar" data-app-drag><button class="key back" data-do="back" aria-label="返回">${icon("chevron-left", 20)}</button>
    <span class="chi" style="color:${color}">${icon(i, 18)}</span><div class="crumb"><span>设置</span><i>/</i>${name}${tag(m.page)}</div>${callStatus}</div>
    <div class="pg nobar"><div>${body}</div></div>`;
}
