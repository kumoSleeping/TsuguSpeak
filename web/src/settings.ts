import { icon, type Icon } from "./icon";
import { $, choices, esc, toggle } from "./ui";
import type { Model } from "./model";

const pages: Record<string, [string, Icon, string]> = {
  ir: ["Ir 联动", "link", "oklch(.6 .09 195)"],
  net: ["语音与带宽", "gauge", "oklch(.66 .12 70)"],
  agent: ["语音 Agent", "bot", "oklch(.58 .13 300)"],
};
export const caps = [24, 32, 40];
const row = (name: string, value: string) =>
  `<div class="sr"><span class="cut">${esc(name)}</span><span class="v num">${value}</span></div>`;

function pageBody(model: Model) {
  const s = model.settings,
    cap = s.bitrate_cap_kbps;
  if (model.page === "ir") return `<section class="sec">${row("Ir 账号与群组同步", "暂未开放")}</section>`;
  if (model.page === "agent")
    return `<section class="sec">${row("允许邀请语音 Agent", toggle("agent", s.voice_agent_enabled, "允许邀请语音 Agent"))}${row("可邀请的语音 Agent", "暂无")}</section>`;
  // The snapshot exposes presence, not the server's traffic counters.
  const load = model.channels
    .filter((c) => c.type === 3)
    .reduce((total, c) => {
      const members = model.participants(c.id);
      return (
        total +
        members.filter((m) => m.mic && !m.gagged).length * Math.max(0, members.length - 1) * (model.bitrate(c) + 20)
      );
    }, 0);
  return `<section class="sec"><h2>香港出口<span class="hr">按所有开麦成员同时发言估算</span></h2>
    <div class="big num"><b>${(load / 1000).toFixed(2)}</b><span>/ 3 Mbps</span></div>
    <div class="cap"><i style="transform:scaleX(${Math.min(load / 3000, 1)})"></i></div></section>
    <section class="sec">${row(
      "码率上限",
      choices(
        "cap",
        caps.indexOf(cap),
        caps.map((v) => v + " kbps"),
      ),
    )}
    ${row("可同时转发", "约 " + Math.floor(3000 / (cap + 20)) + " 路")}${row("视频与屏幕共享", "禁用")}</section>
    <section class="sec"><h2>线路</h2>${s.routes.map((r) => row(r.name, r.id === s.default_route_id ? "主" : toggle(r.id, r.enabled, r.name))).join("")}</section>`;
}

let previous = "";
export function settings(model: Model) {
  const body = pageBody(model);
  if ($(".pg") && previous === body) return;
  previous = body;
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
