import type { Downlink } from "./network";

type Frame = { time: number; setup: string; tracks: Downlink[] };
type Event = { time: number; label: string };

function summarize(id: string, tracks: Downlink[]) {
  let packets = 0, lost = 0, samples = 0, concealed = 0, silent: number | null = 0;
  let jitter = 0, peak = 0, readings = 0, rtt = 0, pairs = 0;
  for (const t of tracks) {
    if (t.packets) {
      packets += t.packets.received + t.packets.lost;
      lost += t.packets.lost;
    }
    if (t.audio) {
      samples += t.audio.samples;
      concealed += t.audio.concealed;
      if (t.audio.silent === null) silent = null;
      else if (silent !== null) silent += t.audio.silent;
    }
    if (t.jitter !== null) {
      jitter += t.jitter;
      peak = Math.max(peak, t.jitter);
      readings++;
    }
    if (t.rtt !== null) {
      rtt += t.rtt;
      pairs++;
    }
  }
  return {
    id,
    loss: packets ? (100 * lost) / packets : null,
    jitter: readings ? jitter / readings : null,
    rtt: pairs ? rtt / pairs : null,
    concealed: samples ? (100 * concealed) / samples : null,
    peak: readings ? peak : null,
    count: samples ? concealed : null,
    silent: samples ? silent : null,
  };
}

const show = (n: number | null, unit: string) => n === null ? "—" : n.toFixed(2) + unit;

export class Diagnostics {
  // Bounded by both wall time and count, including reconnect storms and sleeping tabs.
  private frames: Frame[] = [];
  private events: Event[] = [];

  private prune() {
    const since = Date.now() - 60000;
    while (this.frames.length && this.frames[0].time < since) this.frames.shift();
    while (this.events.length && this.events[0].time < since) this.events.shift();
  }

  sample(tracks: Downlink[], setup: string) {
    this.prune();
    if (this.frames.length === 30) this.frames.shift();
    this.frames.push({ time: Date.now(), setup, tracks });
  }

  mark(label: string) {
    this.prune();
    if (this.events.length === 60) this.events.shift();
    this.events.push({ time: Date.now(), label });
  }

  members() {
    this.prune();
    const byId = new Map<string, Downlink[]>();
    for (const { tracks } of this.frames)
      for (const t of tracks) {
        const list = byId.get(t.id);
        if (list) list.push(t);
        else byId.set(t.id, [t]);
      }
    return Array.from(byId, ([id, tracks]) => summarize(id, tracks));
  }

  text(setup: string) {
    // Only generated aliases, relative times, local settings and numeric counters leave this module.
    const members = this.members();
    const now = Date.now();
    const age = (time: number) => Math.max(0, Math.round((now - time) / 1000)) + " 秒前";
    const lines = ["TsuguSpeak  最近 60 秒", setup, "下行统计  RTT 为本机至语音服务器"];
    if (!members.length) lines.push("暂无下行样本");
    const aliases = new Map<string, string>();
    for (const [i, m] of members.entries()) {
      const name = "成员 " + (i + 1);
      aliases.set(m.id, name);
      lines.push(
        name + "  丢包 " + show(m.loss, "%") + "  抖动 " + show(m.jitter, " ms") + "  峰值 " + show(m.peak, " ms") +
        "  RTT " + show(m.rtt, " ms") + "  补偿 " + show(m.concealed, "%") +
        "  补偿采样 " + (m.count ?? "—") + "  其中静音 " + (m.silent ?? "—"),
      );
    }
    const timeline = this.events.slice();
    let previous = "";
    for (const f of this.frames) {
      if (previous !== f.setup) timeline.push({ time: f.time, label: f.setup });
      previous = f.setup;
      for (const t of f.tracks) {
        if (!t.packets?.lost && !t.audio?.concealed) continue;
        timeline.push({
          time: f.time,
          label: aliases.get(t.id) + "  丢包 " + (t.packets?.lost ?? "—") +
            "  补偿采样 " + (t.audio?.concealed ?? "—") + "  抖动 " + show(t.jitter, " ms"),
        });
      }
    }
    for (const event of timeline.sort((a, b) => a.time - b.time))
      lines.push(age(event.time) + "  " + event.label);
    return lines.join("\n");
  }
}
