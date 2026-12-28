import { membersPage } from "./members";
import { metrics } from "./network";
import { icon, type Icon } from "./icon";
import { $, choices, esc, toggle } from "./ui";
import type { Model } from "./model";

const pages: Record<string, [string, Icon, string]> = {
  members: ["成员与申请", "users", "var(--run)"],
  net: ["语音与带宽", "gauge", "oklch(.66 .12 70)"],
  agent: ["语音 Agent", "bot", "oklch(.58 .13 300)"],
  update: ["更新", "arrow-up", "var(--run)"],
};
export const caps = [24, 32, 48, 64];
const row = (name: string, value: string) =>
  `<div class="sr"><span class="cut">${esc(name)}</span><span class="v num">${value}</span></div>`;

export function networkDetails(model: Model) {
  if (model.media !== "live") return row("语音", "未连接");
  return metrics(model.network)
    .map(([label, value]) => row(label, value))
    .join("");
}

function bytes(size: number) {
  return size >= 1048576 ? `${(size / 1048576).toFixed(1)} MB` : `${Math.ceil(size / 1024)} KB`;
}

function updatePage(m: Model) {
  const u = m.update,
    busy = m.updateBusy;
  const action = (name: string, text: string, primary = false, disabled = busy) =>
    `<button class="${primary ? "solid" : "act"}" data-update="${name}"${disabled ? " disabled" : ""}>${text}</button>`;
  const error = m.updateError || (u?.error ? `更新失败，${u.error}` : u?.phase === "failed" ? "更新失败" : "");
  const message = error ? `<p class="update-error" role="alert">${esc(error)}</p>` : "";
  if (!u) return row("更新状态", error ? action("read", "重试") : "正在读取") + message;
  const checking = u.phase === "checking",
    downloading = u.phase === "downloading",
    restarting = u.phase === "restarting";
  const checked = u.checkedAt ? new Date(u.checkedAt).toLocaleString("zh-CN", { hour12: false }) : "";
  const size = u.size ?? 0,
    got = u.got ?? 0;
  const progress = size > 0 ? Math.min(100, Math.max(0, Math.floor((got * 100) / size))) : null;
  const status = !u.source ? "未配置更新源" : checked && !u.available && !busy && !error ? "已是最新版本" : "";
  return (
    row("当前版本", esc(u.current)) +
    row("Beta 通道", toggle("beta", !!u.beta, "Beta 通道", busy || !u.source)) +
    row(
      checked ? "上次检查" : "版本检查",
      `${checked ? `<time>${esc(checked)}</time>` : ""}${action("check", checking ? "正在检查" : "检查更新", false, busy || !u.source)}`,
    ) +
    (status ? row("更新状态", status) : "") +
    (u.available || downloading
      ? row("最新版本", esc(u.latest ?? "—")) +
        (u.notes ? `<p class="release-notes">${esc(u.notes)}</p>` : "") +
        (size ? row("下载大小", bytes(size)) : "")
      : "") +
    (downloading
      ? `${row("已下载", bytes(got) + (progress === null ? "" : "　" + progress + "%"))}
      <div class="cap" role="progressbar" aria-label="下载进度" ${progress === null ? "" : `aria-valuenow="${progress}"`}><i style="transform:scaleX(${(progress ?? 0) / 100})"></i></div>`
      : "") +
    (restarting
      ? row("更新状态", "正在热重启")
      : u.available
        ? row("安装", action("install", downloading ? "正在下载" : "更新并热重启", true))
        : "") +
    message +
    (u.engine_restart_pending
      ? `<div class="sr engine-pending">新版语音引擎待空房切换<span class="v">${action("engine", "立即重启引擎")}</span></div><p class="engine-note">立即重启会短暂中断通话</p>`
      : "")
  );
}

function pageBody(model: Model) {
  if (model.page === "members") return membersPage(model);
  if (model.page === "update") return `<section class="sec" id="updates">${updatePage(model)}</section>`;
  const s = model.settings,
    cap = s.bitrate_cap_kbps;
  if (model.page === "agent")
    return `<section class="sec">${row("允许邀请语音 Agent", toggle("agent", s.voice_agent_enabled, "允许邀请语音 Agent"))}${row("可邀请的语音 Agent", "暂无")}</section>`;
  return `<section class="sec"><h2>当前标签页的语音流量</h2><div class="media-network"></div></section>
    <section class="sec">${row(
      "码率上限",
      choices(
        "cap",
        caps.indexOf(cap),
        caps.map((v) => v + " kbps"),
      ),
    )}
    ${row("视频与屏幕共享", "禁用")}</section>
    <section class="sec"><h2>线路</h2>${s.routes.map((r) => row(r.name, r.id === s.default_route_id ? "主" : toggle(r.id, r.enabled, r.name))).join("")}</section>`;
}

let previous = "";
export function settings(model: Model) {
  const body = pageBody(model);
  if ($(".pg") && previous === body) return;
  previous = body;
  if ((model.page === "update" && $("#updates")) || (model.page === "members" && $("#requests"))) {
    $(".pg > div").innerHTML = body;
    return;
  }
  const [name, i, color] = pages[model.page],
    y = $(".pg")?.scrollTop ?? 0;
  const tag = (key: string) => (key === "agent" ? '<span class="tag">实验</span>' : "");
  $("#tree").innerHTML = Object.entries(pages)
    .map(
      ([key, [label, item, c]]) =>
        `<button class="nav${key === model.page ? " sel" : ""}" data-page="${key}"><span style="color:${c}">${icon(item, 18)}</span>${label}${tag(key)}</button>`,
    )
    .join("");
  delete $("#room").dataset.pane;
  $("#room").innerHTML =
    `<div class="bar"><button class="key back" data-do="back" aria-label="返回">${icon("chevron-left", 20)}</button>
    <span class="chi" style="color:${color}">${icon(i, 18)}</span><div class="crumb"><span>设置</span><i>/</i>${name}${tag(model.page)}</div></div>
    <div class="pg nobar"><div>${body}</div></div>`;
  $(".pg").scrollTop = y;
}
