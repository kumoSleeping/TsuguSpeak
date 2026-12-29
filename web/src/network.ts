import type { CoreRoom } from "livekit-client/core";

export type Network = {
  up: number | null;
  down: number | null;
  loss: number | null;
  jitter: number | null;
};

type Counters = {
  received: number;
  lost: number;
  samples: number;
  concealed: number;
  silent: number;
  concealEvents: number;
  jbDelay: number;
  jbEmitted: number;
  nack: number;
  retx: number;
  energy: number;
  energyDur: number;
};
type Sample = Counters & { time: number; bytes: number };
export type Downlink = {
  id: string;
  codec: string | null;
  protocol: string | null;
  candidateType: string | null;
  tunSuspected?: boolean;
  kbps: number | null;
  jitter: number | null;
  rtt: number | null;
  bufferMs: number | null;
  bufferTargetMs?: number | null;
  bufferSupported?: boolean | null;
  nack: number | null;
  levelDb: number | null;
  packets?: { received: number; lost: number };
  audio?: { samples: number; concealed: number; silent: number | null; events: number | null };
};
export type Uplink = {
  codec: string | null;
  protocol: string | null;
  candidateType: string | null;
  tunSuspected?: boolean;
  kbps: number | null;
  targetKbps: number | null;
  rtt: number | null;
  lost: number | null;
  retransmitted: number | null;
  nack: number | null;
  levelDb: number | null;
};

const ms = (value: number) => (Number.isFinite(value) && value >= 0 ? value * 1000 : null);
const dbfs = (rms: number) => (Number.isFinite(rms) && rms > 0 ? Math.max(-96, 20 * Math.log10(rms)) : null);
const codecName = (report: RTCStatsReport, codecId?: string) => {
  const mime = codecId && (report.get(codecId) as { mimeType?: string } | undefined)?.mimeType;
  return mime ? mime.replace(/^audio\//i, "").toLowerCase() : null;
};
const delta = (curr: number, prev: number) =>
  Number.isFinite(curr) && Number.isFinite(prev) && curr >= prev ? curr - prev : null;

export function monitor(
  room: CoreRoom,
  update: (value: Network, tracks: Downlink[], uplink: Uplink | null) => void,
) {
  let previous = new Map<string, Sample>();
  let stopped = false,
    timer = 0;

  async function poll() {
    const participants = [room.localParticipant, ...room.remoteParticipants.values()];
    const reports = await Promise.all(
      participants.flatMap((p) =>
        [...p.audioTrackPublications.values()].map(async (pub) => ({
          id: p.identity,
          report: await pub.track?.getRTCStatsReport().catch(() => undefined),
        })),
      ),
    );
    if (stopped) return;
    const next = new Map<string, Sample>();
    const tracks: Downlink[] = [];
    let uplink: Uplink | null = null;
    let received = 0,
      lost = 0,
      jitter = 0,
      count = 0;
    const result: Network = { up: null, down: null, loss: null, jitter: null };
    for (const { id, report } of reports)
      report?.forEach((stat) => {
        if (stat.type !== "outbound-rtp" && stat.type !== "inbound-rtp") return;
        if (stat.kind && stat.kind !== "audio") return;
        const key = id + "/" + stat.id + "/" + stat.ssrc;
        if (next.has(key)) return;
        const inbound = stat.type === "inbound-rtp";
        const curr: Sample = {
          time: stat.timestamp,
          bytes: inbound ? stat.bytesReceived : stat.bytesSent,
          received: stat.packetsReceived,
          lost: stat.packetsLost,
          samples: stat.totalSamplesReceived,
          concealed: stat.concealedSamples,
          silent: stat.silentConcealedSamples,
          concealEvents: stat.concealmentEvents,
          jbDelay: stat.jitterBufferDelay,
          jbEmitted: stat.jitterBufferEmittedCount,
          nack: stat.nackCount,
          retx: stat.retransmittedPacketsSent,
          energy: stat.totalAudioEnergy,
          energyDur: stat.totalSamplesDuration,
        };
        if (!Number.isFinite(curr.time) || !Number.isFinite(curr.bytes)) return;
        next.set(key, curr);
        const prev = previous.get(key);
        const interval = prev && curr.time - prev.time;
        if (!prev || !interval || interval < 0 || interval > 60000 || curr.bytes < prev.bytes) return;
        const kbps = ((curr.bytes - prev.bytes) * 8) / interval;
        const dir = inbound ? "down" : "up";
        result[dir] = (result[dir] ?? 0) + kbps;
        const transport = report.get(stat.transportId);
        const pair = report.get(transport?.selectedCandidatePairId);
        const local = report.get(pair?.localCandidateId);
        const remote = report.get(pair?.remoteCandidateId);
        const rawProto = local?.protocol ?? remote?.protocol;
        const protocol = typeof rawProto === "string" ? rawProto.toLowerCase() : null;
        const candidateType = typeof local?.candidateType === "string" ? local.candidateType : null;
        // Flag Clash/FLClash benchmarking range (198.18.0.0/15) without ever exporting raw IP.
        const tunSuspected = typeof local?.address === "string" && /^198\.1[89]\./.test(local.address);
        if (!inbound) {
          const remoteIn = stat.remoteId ? report.get(stat.remoteId) : undefined;
          const source = stat.mediaSourceId ? report.get(stat.mediaSourceId) : undefined;
          const level =
            typeof source?.audioLevel === "number" ? dbfs(source.audioLevel) : null;
          const target =
            typeof stat.targetBitrate === "number" && Number.isFinite(stat.targetBitrate)
              ? stat.targetBitrate / 1000
              : null;
          uplink = {
            codec: codecName(report, stat.codecId),
            protocol: protocol ?? uplink?.protocol ?? null,
            candidateType: candidateType ?? uplink?.candidateType ?? null,
            tunSuspected: tunSuspected || uplink?.tunSuspected || false,
            kbps: (uplink?.kbps ?? 0) + kbps,
            targetKbps: target ?? uplink?.targetKbps ?? null,
            rtt: ms(remoteIn?.roundTripTime) ?? uplink?.rtt ?? null,
            lost: typeof remoteIn?.packetsLost === "number" ? Math.max(0, remoteIn.packetsLost) : uplink?.lost ?? null,
            retransmitted: delta(curr.retx, prev.retx) ?? uplink?.retransmitted ?? null,
            nack: delta(curr.nack, prev.nack) ?? uplink?.nack ?? null,
            levelDb: level ?? uplink?.levelDb ?? null,
          };
          return;
        }
        // The selected pair measures this client to the SFU, not end-to-end latency.
        const dDelay = delta(curr.jbDelay, prev.jbDelay);
        const dEmitted = delta(curr.jbEmitted, prev.jbEmitted);
        const bufferMs = dDelay !== null && dEmitted !== null && dEmitted > 0 ? (dDelay / dEmitted) * 1000 : null;
        const dEnergy = delta(curr.energy, prev.energy);
        const dDur = delta(curr.energyDur, prev.energyDur);
        const levelDb = dEnergy !== null && dDur !== null && dDur > 0 ? dbfs(Math.sqrt(dEnergy / dDur)) : null;
        const track: Downlink = {
          id,
          codec: codecName(report, stat.codecId),
          protocol,
          candidateType,
          tunSuspected,
          kbps,
          jitter: ms(stat.jitter),
          rtt: ms(pair?.currentRoundTripTime),
          bufferMs,
          nack: delta(curr.nack, prev.nack),
          levelDb,
        };
        tracks.push(track);
        if (track.jitter !== null) {
          jitter += track.jitter;
          count++;
        }
        if (curr.received >= prev.received && Number.isFinite(curr.lost - prev.lost)) {
          // Late arrivals can decrease cumulative packetsLost.
          const packets = { received: curr.received - prev.received, lost: Math.max(0, curr.lost - prev.lost) };
          received += packets.received;
          lost += packets.lost;
          track.packets = packets;
        }
        const samples = curr.samples - prev.samples;
        const concealed = curr.concealed - prev.concealed;
        const silent = curr.silent - prev.silent;
        if (samples > 0 && concealed >= 0 && concealed <= samples)
          track.audio = {
            samples,
            concealed,
            silent: silent >= 0 && silent <= concealed ? silent : null,
            events: delta(curr.concealEvents, prev.concealEvents),
          };
      });
    previous = next;
    if (received + lost > 0) result.loss = (100 * lost) / (received + lost);
    if (count) result.jitter = jitter / count;
    update(result, tracks, uplink);
    timer = window.setTimeout(poll, 2000);
  }

  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export function metrics(network?: Network) {
  const display = (value: number | null | undefined, unit: string) => (value == null ? "—" : value.toFixed(1) + unit);
  return [
    ["上行", display(network?.up, " kbps")],
    ["下行", display(network?.down, " kbps")],
    ["丢包", display(network?.loss, "%")],
    ["抖动", display(network?.jitter, " ms")],
  ];
}
