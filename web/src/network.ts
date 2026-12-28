import type { CoreRoom } from "livekit-client/core";

export type Network = {
  up: number | null;
  down: number | null;
  loss: number | null;
  jitter: number | null;
};

type Sample = { time: number; bytes: number; received: number; lost: number };

export function monitor(room: CoreRoom, update: (value: Network) => void) {
  let previous = new Map<string, Sample>();
  let stopped = false,
    timer = 0;

  async function poll() {
    const participants = [room.localParticipant, ...room.remoteParticipants.values()];
    const reports = await Promise.all(
      participants.flatMap((p) =>
        [...p.audioTrackPublications.values()].map((pub) => pub.track?.getRTCStatsReport().catch(() => undefined)),
      ),
    );
    if (stopped) return;
    const next = new Map<string, Sample>();
    let received = 0,
      lost = 0,
      jitter = 0,
      count = 0;
    const result: Network = { up: null, down: null, loss: null, jitter: null };
    for (const report of reports)
      report?.forEach((stat) => {
        if (stat.type !== "outbound-rtp" && stat.type !== "inbound-rtp") return;
        if (stat.kind && stat.kind !== "audio") return;
        const key = stat.id;
        if (next.has(key)) return;
        const inbound = stat.type === "inbound-rtp";
        const curr: Sample = {
          time: stat.timestamp,
          bytes: inbound ? stat.bytesReceived : stat.bytesSent,
          received: stat.packetsReceived,
          lost: stat.packetsLost,
        };
        if (!Number.isFinite(curr.time) || !Number.isFinite(curr.bytes)) return;
        next.set(key, curr);
        if (inbound && Number.isFinite(stat.jitter)) {
          jitter += stat.jitter * 1000;
          count++;
        }
        const prev = previous.get(key);
        if (!prev || curr.time <= prev.time || curr.bytes < prev.bytes) return;
        const dir = inbound ? "down" : "up";
        // WebRTC timestamps are milliseconds. Eight bits per byte gives kbps.
        result[dir] = (result[dir] ?? 0) + ((curr.bytes - prev.bytes) * 8) / (curr.time - prev.time);
        if (inbound && curr.received >= prev.received && Number.isFinite(curr.lost - prev.lost)) {
          received += curr.received - prev.received;
          lost += Math.max(0, curr.lost - prev.lost);
        }
      });
    previous = next;
    if (received + lost > 0) result.loss = (100 * lost) / (received + lost);
    if (count) result.jitter = jitter / count;
    update(result);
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
    ["接收丢包", display(network?.loss, "%")],
    ["接收抖动", display(network?.jitter, " ms")],
  ];
}
