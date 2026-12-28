import workletURL from "./leveller.worklet.js?url&no-inline";

const modules = new WeakMap<BaseAudioContext, Promise<void>>();
const key = "tsuguspeak.leveller.v1";
const capacity = 128;
type Calibration = [memberId: string, gainDb: number];

function valid(db: unknown): db is number {
  return typeof db === "number" && Number.isFinite(db) && Math.abs(db) <= 12;
}

function history(): Calibration[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(data)) {
      return data.slice(-capacity).filter(
        (v): v is Calibration => Array.isArray(v) && typeof v[0] === "string" && valid(v[1]),
      );
    }
  } catch {
    // Private browsing or unavailable storage does not prevent audio playback.
  }
  return [];
}

function save(memberId: string, db: number) {
  const rows = history().filter(([id]) => id !== memberId);
  rows.push([memberId, Math.round(db * 100) / 100]);
  try {
    localStorage.setItem(key, JSON.stringify(rows.slice(-capacity)));
  } catch {
    // Keep the live calibration when storage is full.
  }
}

function load(ctx: BaseAudioContext) {
  let ready = modules.get(ctx);
  if (!ready) {
    ready = ctx.audioWorklet.addModule(workletURL).catch((error) => {
      modules.delete(ctx);
      throw error;
    });
    modules.set(ctx, ready);
  }
  return ready;
}

const trim = (percent: number) => Number.isFinite(percent) ? Math.min(2, Math.max(0, percent / 100)) : 1;

// Create one node per remote mono track. Feed it the raw source, before
// manual volume. The node includes its own trim and final peak limiter.
export async function createLeveller(ctx: BaseAudioContext, memberId: string, volume = 100) {
  await load(ctx);
  const gainDb = history().find(([id]) => id === memberId)?.[1] ?? 0;
  const node = new AudioWorkletNode(ctx, "tsuguspeak-leveller", {
    channelCount: 1,
    channelCountMode: "explicit",
    outputChannelCount: [1],
    parameterData: { volume: trim(volume) },
    processorOptions: { gainDb },
  });
  const level = node.parameters.get("volume")!;
  node.port.onmessage = ({ data }) => {
    if (memberId && valid(data?.gainDb)) save(memberId, data.gainDb);
  };
  return {
    node,
    setVolume(percent: number) {
      level.setTargetAtTime(trim(percent), ctx.currentTime, 0.01);
    },
    close() {
      node.port.onmessage = null;
      node.port.postMessage("stop");
      node.port.close();
      node.disconnect();
    },
  };
}
