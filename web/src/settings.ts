import { membersPage } from "./members";
import { metrics } from "./network";
import { ALL_DOWNLOADS, appDownload, isDesktopApp, RELEASES_URL, REPO_SLUG } from "./download";
import { icon, type Icon } from "./icon";
import {
  $,
  all,
  app,
  brand,
  callStatus,
  draw,
  esc,
  faceKey,
  patch,
  phone,
  reduced,
  segments,
  sure,
  theme,
  themeNames,
  themes,
  toggle,
} from "./ui";
import { can } from "./api";
import { state, clear, update } from "./device/state";
import { defaults, kinds, type Kind } from "./device/store";
import type { Model } from "./model";
import { pipMode, pipModeNames, pipModes, pipSupported } from "./pip-meta";
import { soundsBlock } from "./sounds";

export const bitrates = [24, 32, 48, 64];
export const retentions = [0, 1, 6, 24, 168, 720];

let lastCues = true;

/** Ir's Head: the section's mark or face, its title, and live figures under it. */
export const head = (faceHtml: string, title: string, figures = "", tag = "") =>
  `<header class="s-head"><span class="s-face">${faceHtml}</span><div class="s-title"><div class="s-name"><h1>${title}</h1>${tag ? `<span class="tag">${tag}</span>` : ""}</div>${figures ? `<div class="s-figs num">${figures}</div>` : ""}</div></header>`;

/** Ir's Field: its name (and optional faint hint) at the left, its value or control at the right. */
export const field = (name: string, value: string, hint = "") =>
  `<div class="fd"><span class="nm">${esc(name)}${hint ? `<small>${esc(hint)}</small>` : ""}</span><span class="v num">${value}</span></div>`;

/** Ir's Block: apart from the next by a hairline and generous breathing room. */
export const block = (body: string, title = "", note = "") =>
  `<section class="bk">${title ? `<h2><span>${title}</span>${note ? `<span class="num">${note}</span>` : ""}</h2>` : ""}<div class="bk-list">${body}</div></section>`;

export function networkDetails(model: Model) {
  if (model.media !== "live") return "";
  return metrics(model.network)
    .map(([label, value]) => field(label, value))
    .join("");
}

function bytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${Math.round(size / 1024)} KB`;
  if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  return `${(size / 1024 ** 3).toFixed(2)} GB`;
}

const labels = { face: "头像与图标", image: "聊天图片", audio: "音声与降噪模型", chat: "聊天记录" };
const days = [7, 30, 90], caps = [100, 300, 1024];

function cachePage() {
  const conf = state?.conf ?? defaults;
  const rows = kinds.map((kind) => {
    const u = state?.usage[kind];
    const count = u ? u.n + (kind === "chat" ? " 条" : " 项") : "";
    const clean = `<button class="act" data-clear="${kind}" aria-label="清理${labels[kind]}"${u?.n ? "" : " disabled"}><span data-label>清理</span></button>`;
    return field(labels[kind], `<span class="s-muted">${u ? bytes(u.bytes) : "—"}</span>${clean}`, count);
  });
  return head(`<span class="disc lg">${icon("laptop", 20)}</span>`, "缓存",
    state ? "本机已用　" + bytes(state.total) : "本机缓存不可用") +
    block(rows.join("")) +
    (state ? block(
      field("保留天数", segments("days", "保留天数", days.indexOf(conf.days), days.map((n) => n + " 天"))) +
      field("容量上限", segments("capMB", "容量上限", caps.indexOf(conf.capMB), caps.map(bytesInMB))) +
      field("在本机保存聊天记录", toggle("chats", conf.chats, "在本机保存聊天记录")),
    ) : "");
}

function bytesInMB(n: number) {
  return n === 1024 ? "1 GB" : n + " MB";
}

export function cacheClick(b: HTMLElement) {
  const { clear: kind, index, sw } = b.dataset;
  if (kind && kinds.includes(kind as Kind)) {
    if (sure(b, "确认清理")) void clear(kind as Kind);
  } else if (sw === "chats" && state) {
    void update({ chats: !state.conf.chats });
  } else if (index !== undefined) {
    const key = b.closest<HTMLElement>("[data-seg]")?.dataset.seg;
    if (key === "days") void update({ days: days[+index] });
    if (key === "capMB") void update({ capMB: caps[+index] });
  }
}

function stamp(ms?: number) {
  if (!ms) return "";
  return new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function serverPage(m: Model) {
  const name = m.settings.server_name || app;
  const rooms = m.channels.filter((c) => c.type === 3).length;
  const online = m.members.length;
  const custom = !!m.settings.face;
  return (
    head(
      faceKey("server-face", "换图标", brand(m.settings.face, 48)),
      esc(name),
      `${rooms} 个语音频道　${online} 在线`,
    ) +
    block(
      `<div class="fd"><label class="nm" for="server-name">服务器名称</label><span class="v"><input class="field" id="server-name" value="${esc(name)}" maxlength="32" placeholder="${app}" autocomplete="off"></span></div>` +
        field(
          "服务器图标",
          `<span class="s-muted">${custom ? "已自定义" : "默认图标"}</span><button class="act" type="button" data-face-pick>${custom ? "更换或移除" : "上传图标"}</button>`,
        ),
    ) +
    block(
      field(
        "保留期",
        segments("keep", "声轨保留期", retentions.indexOf(m.settings.timeline_retention_hours ?? 0), [
          "仅本地",
          "1 小时",
          "6 小时",
          "24 小时",
          "7 天",
          "30 天",
        ]),
      ),
      "声轨",
    ) +
    block(soundsBlock(m), "提示音")
  );
}

function netPage(m: Model) {
  const s = m.settings;
  const enabled = s.routes.filter((r) => r.enabled || r.id === s.default_route_id).length;
  const routes = s.routes
    .map((r) => {
      const def = r.id === s.default_route_id;
      const on = def || r.enabled;
      return `<div class="fd route-row"><span class="nm route-nm"><span class="dot" data-q="${on ? "ok" : ""}"></span><span class="cut">${esc(r.name)}</span>${def ? '<span class="tag">默认</span>' : ""}</span><span class="v num">${def ? '<span class="s-muted">默认启用</span>' : toggle(r.id, r.enabled, r.name)}</span></div>`;
    })
    .join("");
  return (
    head(
      `<span class="disc lg">${icon("audio-lines", 20)}</span>`,
      "线路与音质",
      `上限 ${s.bitrate_cap_kbps} kbps　${enabled} / ${s.routes.length} 线路启用`,
    ) +
    (m.media === "live" ? block('<div class="media-network"></div>', "当前通话", "实时") : "") +
    block(
      field(
        "全局码率上限",
        `${segments("cap", "码率上限", bitrates.indexOf(s.bitrate_cap_kbps), bitrates.map(String))}<span class="s-unit">kbps</span>`,
      ),
    ) +
    block(routes, "通话线路", `${enabled} / ${s.routes.length}`)
  );
}

function lookPage() {
  const idx = themes.indexOf(theme());
  const opts = [
    `${icon("sun", 14)}<span>浅色</span>`,
    `${icon("moon", 14)}<span>深色</span>`,
    `${icon("monitor", 14)}<span>跟随系统</span>`,
  ];
  const pipIdx = pipModes.indexOf(pipMode());
  return (
    head(`<span class="disc lg">${icon("sun-moon", 20)}</span>`, "外观", `当前主题　${themeNames[idx]}`) +
    block(
      field("界面主题", segments("theme", "界面主题", idx, opts, [...themeNames])) +
        field("进出与操作提示音", toggle("cues", lastCues, "提示音")),
    ) +
    (pipSupported()
      ? block(field("小窗样式", segments("pip", "画中画小窗样式", pipIdx, [...pipModeNames])), "画中画")
      : "")
  );
}

function agentPage(m: Model) {
  const on = m.settings.voice_agent_enabled;
  return (
    head(`<span class="disc lg">${icon("bot", 20)}</span>`, "语音 Agent", on ? "已允许接入" : "未开启", "实验") +
    block(field("允许邀请语音 Agent", toggle("agent", on, "允许邀请语音 Agent")))
  );
}

function pkgFormat(asset: string) {
  if (asset.endsWith(".tar.gz")) return "tar.gz";
  const dot = asset.lastIndexOf(".");
  return dot > 0 ? asset.slice(dot + 1) : "";
}

function appPage() {
  const direct = appDownload();
  const featured = direct
    ? `<div class="dl-featured">
        <span class="disc">${icon(direct.os === "Android" ? "smartphone" : "laptop", 18)}</span>
        <span class="two"><span class="two-h"><span class="cut">${esc(direct.label)}</span></span><span class="cut xs num">${esc(pkgFormat(direct.asset))}　推荐安装</span></span>
        <a class="act primary" href="${esc(direct.url)}" title="${esc(direct.asset)}">${icon("download", 13)}<span>下载</span></a>
      </div>`
    : "";
  const repoRow = field(
    "GitHub Releases",
    `<a class="act" href="${RELEASES_URL}" target="_blank" rel="noreferrer"><span>前往下载页</span>${icon("external-link", 13)}</a>`,
    REPO_SLUG,
  );
  const allRows = ALL_DOWNLOADS.map((d) =>
    `<div class="fd dl-row"><span class="nm">${esc(d.label)}</span><span class="v num"><span class="dl-fmt">${esc(pkgFormat(d.asset))}</span><a class="act" href="${esc(d.url)}" title="${esc(d.asset)}">${icon("download", 13)}<span>下载</span></a></span></div>`,
  ).join("");
  return (
    head(`<span class="disc lg">${icon("monitor-smartphone", 20)}</span>`, "下载应用", "当前使用网页版") +
    block(featured + repoRow, "推荐") +
    block(allRows, "全部平台")
  );
}

function updatePage(m: Model) {
  const u = m.update,
    busy = m.updateBusy;
  const action = (name: string, text: string, primary = false, disabled = busy, spinning = false) =>
    `<button class="act${primary ? " primary" : ""}" type="button" data-update="${name}"${disabled ? " disabled" : ""}>${spinning ? `<span class="ic spin">${icon("refresh", 13)}</span>` : name === "check" ? `<span class="ic">${icon("refresh", 13)}</span>` : ""}<span data-label>${text}</span></button>`;
  const error = m.updateError || (u?.error ? `更新失败：${u.error}` : u?.phase === "failed" ? "更新失败" : "");
  const alert = error ? `<div class="s-alert err" role="alert"><span>${esc(error)}</span></div>` : "";
  const top = head(
    `<span class="disc lg">${icon("arrow-up", 20)}</span>`,
    "系统更新",
    u ? `当前版本 ${esc(u.current)}` : "正在获取版本状态",
  );
  if (!u)
    return (
      top +
      block(
        field("版本状态", error ? action("read", "重试", false, false) : '<span class="s-muted">读取中</span>') + alert,
      )
    );
  const downloading = u.phase === "downloading",
    restarting = u.phase === "restarting",
    checking = u.phase === "checking";
  const size = u.size ?? 0,
    progress = size > 0 ? Math.min(100, Math.max(0, Math.floor(((u.got ?? 0) * 100) / size))) : null;
  const latest = u.checkedAt && !u.available && !busy && !error;
  const checked = stamp(u.checkedAt);
  const state = checking
    ? "正在检查"
    : latest
      ? checked
        ? `已是最新　${checked}`
        : "已是最新"
      : !u.source
        ? "手动部署"
        : checked
          ? `上次检查 ${checked}`
          : "";
  let body = field(
    "当前版本",
    `<code class="ver">${esc(u.current)}</code>${u.source ? action("check", checking ? "检查中" : "检查更新", false, busy, checking) : ""}`,
    state,
  );
  if (u.source) body += field("Beta 更新通道", toggle("beta", u.beta, "Beta 更新", busy));

  let card = "";
  if (u.available || downloading || restarting) {
    const right = restarting
      ? `<span class="s-state"><span class="ic spin">${icon("loader", 14)}</span>重启中</span>`
      : downloading
        ? `<span class="s-state"><span class="ic spin">${icon("loader", 14)}</span>下载中${progress === null ? "" : ` ${progress}%`}</span>`
        : action("install", "更新并重启", true);
    card = `<section class="update-card"><div class="uc-head"><div class="uc-title"><span class="dot" data-q="bad"></span><b>新版本 ${esc(u.latest ?? "")}</b>${size ? `<span class="s-muted num">${bytes(size)}</span>` : ""}</div><div class="v num">${right}</div></div>${
      downloading
        ? `<div class="cap" role="progressbar" aria-label="下载进度"${progress === null ? "" : ` aria-valuenow="${progress}"`}><i style="transform:scaleX(${(progress ?? 0) / 100})"></i></div>`
        : ""
    }${u.notes ? `<div class="note">${esc(u.notes)}</div>` : ""}</section>`;
  }

  const engine = u.engine_restart_pending
    ? block(field("语音引擎有新版本", action("engine", "重启引擎")))
    : "";

  return top + card + block(body) + engine + alert;
}

export interface SettingsSection {
  id: string;
  nav: string;
  title: string;
  icon: Icon;
  group: string;
  tag?: string;
  face?: (m: Model) => string;
  meta?: (m: Model) => string;
  render: (m: Model) => string;
}

/** Modular section registry: new tabs (e.g. Sound Pack) slot straight into this list. */
export const sections: SettingsSection[] = [
  {
    id: "server",
    nav: "服务器",
    title: "服务器",
    icon: "server",
    group: "管理",
    face: (m) => `<span class="nav-brand">${brand(m.settings.face, 24)}</span>`,
    meta: (m) => `<span class="nav-meta cut">${esc(m.settings.server_name || app)}</span>`,
    render: serverPage,
  },
  {
    id: "members",
    nav: "成员",
    title: "成员与申请",
    icon: "users",
    group: "管理",
    meta: (m) => {
      const waiting = m.queue?.open ? m.queue.requests.length : 0;
      if (waiting) return `<span class="nav-badge num">${waiting}</span>`;
      return m.accounts.length ? `<span class="nav-meta num">${m.accounts.length}</span>` : "";
    },
    render: membersPage,
  },
  {
    id: "net",
    nav: "语音",
    title: "线路与音质",
    icon: "audio-lines",
    group: "管理",
    meta: (m) => `<span class="nav-meta num">${m.settings.bitrate_cap_kbps} kbps</span>`,
    render: netPage,
  },
  {
    id: "look",
    nav: "外观",
    title: "外观",
    icon: "sun-moon",
    group: "偏好与系统",
    meta: () => `<span class="nav-meta">${themeNames[themes.indexOf(theme())]}</span>`,
    render: lookPage,
  },
  {
    id: "cache",
    nav: "缓存",
    title: "缓存",
    icon: "laptop",
    group: "偏好与系统",
    meta: () => `<span class="nav-meta num">${state ? bytes(state.total) : "—"}</span>`,
    render: cachePage,
  },
  {
    id: "app",
    nav: "下载应用",
    title: "下载应用",
    icon: "monitor-smartphone",
    group: "偏好与系统",
    meta: () => {
      const d = appDownload();
      return d ? `<span class="nav-meta">${esc(d.os)}</span>` : "";
    },
    render: appPage,
  },
  {
    id: "agent",
    nav: "语音 Agent",
    title: "语音 Agent",
    icon: "bot",
    group: "偏好与系统",
    tag: "实验",
    meta: (m) => (m.settings.voice_agent_enabled ? '<span class="nav-meta">开启</span>' : ""),
    render: agentPage,
  },
  {
    id: "update",
    nav: "更新",
    title: "系统更新",
    icon: "arrow-up",
    group: "偏好与系统",
    meta: (m) =>
      m.update?.available
        ? `<span class="nav-new num"><span class="dot" data-q="bad"></span>${esc(m.update.latest ?? "新版本")}</span>`
        : m.update?.current
          ? `<span class="nav-meta num">${esc(m.update.current)}</span>`
          : "",
    render: updatePage,
  },
];

export function allowedPage(m: Model, id: string) {
  if (id === "app") return !isDesktopApp();
  return id === "look" || id === "cache" || can(m.user, "admin");
}

function sectionOf(id: string) {
  return sections.find((s) => s.id === id) ?? sections[0];
}

function pageBody(m: Model) {
  return sectionOf(m.page).render(m);
}

function navList(m: Model) {
  const active = !phone.matches || $("#app").classList.contains("in");
  let out = "",
    group = "";
  for (const s of sections) {
    if (!allowedPage(m, s.id)) continue;
    if (s.group !== group) {
      if (group) out += "</div>";
      group = s.group;
      out += `<div class="nav-g"><span class="nav-gt">${esc(group)}</span>`;
    }
    const lead = s.face ? s.face(m) : `<span class="nav-ic">${icon(s.icon, 15)}</span>`;
    out += `<button class="nav" type="button" data-page="${s.id}" role="treeitem" aria-selected="${active && s.id === m.page}">${lead}<span class="nav-nm"><span class="cut">${s.nav}</span>${s.tag ? `<span class="tag">${s.tag}</span>` : ""}</span>${s.meta ? s.meta(m) : ""}<span class="nav-chev only-phone">${icon("chevron-right", 15)}</span></button>`;
  }
  return out + (group ? "</div>" : "");
}

function barHtml(s: SettingsSection) {
  return `<button class="key back" data-do="back" aria-label="返回">${icon("chevron-left", 20)}</button><div class="crumb"><span class="not-phone">设置</span><span class="crumb-sep not-phone" aria-hidden="true">${icon("chevron-right", 13)}</span><b>${s.nav}</b>${s.tag ? `<span class="tag">${s.tag}</span>` : ""}</div>${callStatus}`;
}

let previous = "";
let previousPage = "";

/** Keep nav selection accurate when backing out to the mobile settings list. */
export function syncSettingsNav(m: Model) {
  if (!m.page) return;
  const active = !phone.matches || $("#app").classList.contains("in");
  for (const b of all<HTMLElement>("#tree .nav"))
    b.setAttribute("aria-selected", String(active && b.dataset.page === m.page));
}

/** What a press already changed in place is not drawn again. */
export function settle(m: Model) {
  previousPage = m.page;
  previous = m.page + "\0" + pageBody(m);
}

export function settings(m: Model, audio?: { cues: boolean }) {
  if (audio) lastCues = audio.cues;
  const sec = sectionOf(m.page);
  m.page = sec.id;
  draw($("#tree"), navList(m));
  const body = sec.render(m);
  const key = sec.id + "\0" + body;
  const hasPg = !!$(".pg");
  if (hasPg && previous === key) return;
  const same = hasPg && previousPage === sec.id;
  previousPage = sec.id;
  previous = key;
  if (same) {
    patch($(".pg-in"), body);
    return;
  }
  delete $("#room").dataset.pane;
  if (hasPg) {
    draw($("#room .bar"), barHtml(sec));
    const pg = $(".pg"),
      inner = $(".pg-in");
    pg.scrollTop = 0;
    patch(inner, body);
    if (!reduced() && !phone.matches)
      inner.animate(
        [
          { opacity: 0, transform: "translateY(4px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 160, easing: "cubic-bezier(0.25, 0.85, 0.35, 1)" },
      );
    return;
  }
  $("#room").innerHTML =
    `<div class="bar" data-app-drag>${barHtml(sec)}</div><div class="pg nobar"><div class="pg-in">${body}</div></div>`;
}
