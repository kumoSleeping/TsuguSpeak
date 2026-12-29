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
};
type Sample = Counters & { time: number; bytes: number };
export type Downlink = {
  id: string;
  jitter: number | null;
  rtt: number | null;
  packets?: { received: number; lost: number };
  audio?: { samples: number; concealed: number; silent: number | null };
};

const ms = (value: number) => (Number.isFinite(value) && value >= 0 ? value * 1000 : null);

export function monitor(room: CoreRoom, update: (value: Network, tracks: Downlink[]) => void) {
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
        };
        if (!Number.isFinite(curr.time) || !Number.isFinite(curr.bytes)) return;
        next.set(key, curr);
        const prev = previous.get(key);
        const interval = prev && curr.time - prev.time;
        if (!prev || !interval || interval < 0 || interval > 60000 || curr.bytes < prev.bytes) return;
        const dir = inbound ? "down" : "up";
        result[dir] = (result[dir] ?? 0) + ((curr.bytes - prev.bytes) * 8) / interval;
        if (!inbound) return;
        // The selected pair measures this client to the SFU, not end-to-end latency.
        const transport = report.get(stat.transportId);
        const pair = report.get(transport?.selectedCandidatePairId);
        const track: Downlink = { id, jitter: ms(stat.jitter), rtt: ms(pair?.currentRoundTripTime) };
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
          track.audio = { samples, concealed, silent: silent >= 0 && silent <= concealed ? silent : null };
      });
    previous = next;
    if (received + lost > 0) result.loss = (100 * lost) / (received + lost);
    if (count) result.jitter = jitter / count;
    update(result, tracks);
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
