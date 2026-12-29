import type { Downlink, Uplink } from "./network";

type Frame = { time: number; setup: string; tracks: Downlink[]; uplink: Uplink | null };
type Event = { time: number; label: string };

function summarize(id: string, tracks: Downlink[]) {
  let packets = 0, lost = 0, samples = 0, concealed = 0, silent: number | null = 0;
  let events = 0, eventSeen = false, nack = 0, nackSeen = false;
  let jitter = 0, peak = 0, readings = 0, rtt = 0, pairs = 0;
  let kbpsSum = 0, kbpsCount = 0, bufSum = 0, bufPeak = 0, bufCount = 0;
  let levelSum = 0, levelCount = 0, targetMs: number | null = null;
  let codec: string | null = null;
  for (const t of tracks) {
    if (t.codec) codec = t.codec;
    if (t.kbps !== null) {
      kbpsSum += t.kbps;
      kbpsCount++;
    }
    if (t.bufferMs !== null) {
      bufSum += t.bufferMs;
      bufPeak = Math.max(bufPeak, t.bufferMs);
      bufCount++;
    }
    if (t.bufferTargetMs != null) targetMs = t.bufferTargetMs;
    if (t.nack !== null) {
      nack += t.nack;
      nackSeen = true;
    }
    if (t.levelDb !== null && t.levelDb > -80) {
      levelSum += t.levelDb;
      levelCount++;
    }
    if (t.packets) {
      packets += t.packets.received + t.packets.lost;
      lost += t.packets.lost;
    }
    if (t.audio) {
      samples += t.audio.samples;
      concealed += t.audio.concealed;
      if (t.audio.silent === null) silent = null;
      else if (silent !== null) silent += t.audio.silent;
      if (t.audio.events !== null) {
        events += t.audio.events;
        eventSeen = true;
      }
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
  const activeConcealed = silent === null ? null : Math.max(0, concealed - silent);
  return {
    id,
    codec,
    kbps: kbpsCount ? kbpsSum / kbpsCount : null,
    loss: packets ? (100 * lost) / packets : null,
    jitter: readings ? jitter / readings : null,
    rtt: pairs ? rtt / pairs : null,
    bufferMs: bufCount ? bufSum / bufCount : null,
    bufferPeakMs: bufCount ? bufPeak : null,
    bufferTargetMs: targetMs,
    concealed: samples ? (100 * concealed) / samples : null,
    activeConcealed: samples && activeConcealed !== null ? (100 * activeConcealed) / samples : null,
    activeCount: samples ? activeConcealed : null,
    peak: readings ? peak : null,
    count: samples ? concealed : null,
    silent: samples ? silent : null,
    events: eventSeen ? events : null,
    nack: nackSeen ? nack : null,
    levelDb: levelCount ? levelSum / levelCount : null,
  };
}

const show = (n: number | null | undefined, unit: string, digits = 2) =>
  n == null ? "—" : n.toFixed(digits) + unit;

export class Diagnostics {
  // Bounded by both wall time and count, including reconnect storms and sleeping tabs.
  private frames: Frame[] = [];
  private events: Event[] = [];

  private prune() {
    const since = Date.now() - 60000;
    while (this.frames.length && this.frames[0].time < since) this.frames.shift();
    while (this.events.length && this.events[0].time < since) this.events.shift();
  }

  sample(tracks: Downlink[], setup: string, uplink: Uplink | null = null) {
    this.prune();
    if (this.frames.length === 30) this.frames.shift();
    this.frames.push({ time: Date.now(), setup, tracks, uplink });
  }

  mark(label: string) {
    this.prune();
    if (this.events.length === 80) this.events.shift();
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

  private uplinkLine() {
    let kbps = 0, count = 0, target: number | null = null, rtt = 0, rttCount = 0;
    let retx = 0, retxSeen = false, nack = 0, nackSeen = false, lost: number | null = null;
    let levelSum = 0, levelCount = 0, codec: string | null = null;
    for (const { uplink: u } of this.frames) {
      if (!u) continue;
      if (u.codec) codec = u.codec;
      if (u.kbps !== null) {
        kbps += u.kbps;
        count++;
      }
      if (u.targetKbps !== null) target = u.targetKbps;
      if (u.rtt !== null) {
        rtt += u.rtt;
        rttCount++;
      }
      if (u.retransmitted !== null) {
        retx += u.retransmitted;
        retxSeen = true;
      }
      if (u.nack !== null) {
        nack += u.nack;
        nackSeen = true;
      }
      if (u.lost !== null) lost = u.lost;
      if (u.levelDb !== null && u.levelDb > -80) {
        levelSum += u.levelDb;
        levelCount++;
      }
    }
    if (!count) return "";
    return (
      "上行  " + (codec ?? "—") +
      "  码率 " + show(kbps / count, " kbps", 1) +
      (target !== null ? " (目标 " + target.toFixed(0) + ")" : "") +
      "  RTT " + show(rttCount ? rtt / rttCount : null, " ms", 1) +
      "  重传 " + (retxSeen ? retx : "—") +
      "  NACK " + (nackSeen ? nack : "—") +
      "  远端累计丢包 " + (lost ?? "—") +
      "  电平 " + show(levelCount ? levelSum / levelCount : null, " dBFS", 1)
    );
  }

  text(setup: string) {
    // Only generated aliases, relative times, local settings and numeric counters leave this module.
    const members = this.members();
    const now = Date.now();
    const age = (time: number) => Math.max(0, Math.round((now - time) / 1000)) + " 秒前";
    const lines = ["TsuguSpeak  最近 60 秒", setup];
    const up = this.uplinkLine();
    if (up) lines.push(up);
    lines.push("下行统计  RTT 为本机至语音服务器");
    if (!members.length) lines.push("暂无下行样本");
    const aliases = new Map<string, string>();
    for (const [i, m] of members.entries()) {
      const name = "成员 " + (i + 1);
      aliases.set(m.id, name);
      lines.push(
        name +
          (m.codec ? "  " + m.codec : "") +
          "  码率 " + show(m.kbps, " kbps", 1) +
          "  丢包 " + show(m.loss, "%") +
          "  抖动 " + show(m.jitter, " ms", 1) +
          "  峰值 " + show(m.peak, " ms", 1) +
          "  缓冲 " + show(m.bufferMs, " ms", 0) +
          " (峰值 " + show(m.bufferPeakMs, " ms", 0) +
          (m.bufferTargetMs ? " 目标 " + m.bufferTargetMs + " ms" : "") + ")" +
          "  RTT " + show(m.rtt, " ms", 1) +
          "  有声补偿 " + show(m.activeConcealed, "%") +
          " (" + (m.activeCount ?? "—") + ")" +
          "  静音补偿 " + (m.silent ?? "—") +
          "  卡顿 " + (m.events ?? "—") + " 次" +
          "  NACK " + (m.nack ?? "—") +
          "  电平 " + show(m.levelDb, " dBFS", 1),
      );
    }
    const timeline = this.events.slice();
    let previous = "";
    for (const f of this.frames) {
      if (previous !== f.setup) timeline.push({ time: f.time, label: f.setup });
      previous = f.setup;
      for (const t of f.tracks) {
        if (!t.packets?.lost && !t.audio?.concealed) continue;
        const active =
          t.audio && t.audio.silent !== null ? Math.max(0, t.audio.concealed - t.audio.silent) : null;
        const tag = active === 0 && !t.packets?.lost ? " (全静音)" : "";
        timeline.push({
          time: f.time,
          label:
            aliases.get(t.id) +
            "  丢包 " + (t.packets?.lost ?? "—") +
            "  有声补偿 " + (active ?? "—") +
            "  静音 " + (t.audio?.silent ?? "—") + tag +
            "  抖动 " + show(t.jitter, " ms", 1) +
            "  缓冲 " + show(t.bufferMs, " ms", 0) +
            "  码率 " + show(t.kbps, " kbps", 1),
        });
      }
    }
    for (const event of timeline.sort((a, b) => a.time - b.time))
      lines.push(age(event.time) + "  " + event.label);
    return lines.join("\n");
  }
}
