import workletURL from "./leveller.worklet.js?url&no-inline";

const modules = new WeakMap<BaseAudioContext, Promise<void>>();
const key = "tsuguspeak.leveller.v2";
const capacity = 128;
type Calibration = [memberId: string, gainDb: number, referenceLufs: number];

function valid(db: number, reference: number) {
  return Number.isFinite(db) && Math.abs(db) <= 12 &&
    Number.isFinite(reference) && reference >= -36 && reference <= 9;
}

function history(): Calibration[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(data)) {
      return data.slice(-capacity).filter(
        (v): v is Calibration => Array.isArray(v) && typeof v[0] === "string" && valid(v[1], v[2]),
      );
    }
  } catch {
    // Private browsing or unavailable storage does not prevent audio playback.
  }
  return [];
}

function save(memberId: string, db: number, reference: number) {
  const rows = history().filter(([id]) => id !== memberId);
  rows.push([memberId, Math.round(db * 100) / 100, reference]);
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
  const saved = history().find(([id]) => id === memberId);
  const node = new AudioWorkletNode(ctx, "tsuguspeak-leveller", {
    channelCount: 1,
    channelCountMode: "explicit",
    outputChannelCount: [1],
    parameterData: { volume: trim(volume) },
    processorOptions: { gainDb: saved?.[1], referenceLufs: saved?.[2] },
  });
  const level = node.parameters.get("volume")!;
  node.port.onmessage = ({ data }) => {
    if (memberId && valid(data?.gainDb, data?.referenceLufs)) save(memberId, data.gainDb, data.referenceLufs);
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
