import processorURL from "./tx-audio.worklet.js?url&no-inline";
import modelURL from "./rnnoise/rnnoise.wasm?url&no-inline";

export type Expander = { enabled: boolean; auto: boolean; thresholdDb: number };
export type MicGain = { auto: boolean; manualDb: number };
export type TxMeter = {
  rawDb: number;
  outDb: number;
  peakDb?: number;
  floorDb: number;
  thresholdDb: number;
  open: boolean;
  autoGainDb?: number;
  manualGainDb?: number;
};

type TxOptions = {
  expander: Expander;
  micGain?: MicGain;
  initialAutoGainDb?: number;
  muted?: boolean;
  echoGuard?: boolean;
  onAutoGain?: (db: number) => void;
  onOverload?: () => void;
  onFallback: () => void;
};

const processors = new WeakMap<BaseAudioContext, Promise<void>>();
let model: Promise<ArrayBuffer> | undefined;
let retry = false;

function loadProcessor(ctx: BaseAudioContext) {
  let ready = processors.get(ctx);
  if (!ready) {
    ready = ctx.audioWorklet.addModule(processorURL).catch((error) => {
      processors.delete(ctx);
      throw error;
    });
    processors.set(ctx, ready);
  }
  return ready;
}

async function loadModel() {
  // A proxy error or a truncated response can itself be cached.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(modelURL, { cache: retry ? "reload" : "force-cache", signal: controller.signal });
    if (!response.ok) throw new Error("RNNoise download failed");
    return await response.arrayBuffer();
  } catch (error) {
    // A failed download must be retryable even if its first track has closed.
    retry = true;
    model = undefined;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Start the protected stream without waiting for the model download.
export async function createTxAudio(ctx: BaseAudioContext, options: TxOptions) {
  await loadProcessor(ctx);
  const node = new AudioWorkletNode(ctx, "tsuguspeak-tx", {
    // The mic, and what the speaker is playing.
    numberOfInputs: 2,
    channelCount: 1,
    channelCountMode: "explicit",
    outputChannelCount: [1],
    processorOptions: {
      expander: options.expander,
      micGain: options.micGain,
      initialAutoGainDb: options.initialAutoGainDb,
      muted: !!options.muted,
      echoGuard: !!options.echoGuard,
    },
  });
  let closed = false,
    revision = 0,
    muteId = 0;
  let sent = false;
  let meter: TxMeter | undefined;
  function fallback() {
    sent = false;
    model = undefined;
    retry = true;
    options.onFallback();
  }
  let finish: ((current: boolean) => void) | undefined;
  node.port.onmessage = ({ data }) => {
    if (closed) return;
    if (data === "overload") options.onOverload?.();
    if (data === "unavailable") fallback();
    if (data?.op === "gain" && Number.isFinite(data.autoGainDb)) options.onAutoGain?.(data.autoGainDb);
    if (typeof data?.rawDb === "number") meter = data;
    if (data === muteId) finish?.(true);
  };

  return {
    node,
    get meter() {
      return meter;
    },
    setExpander(options: Expander) {
      if (!closed) node.port.postMessage({ op: "expander", options });
    },
    setGain(options: MicGain) {
      if (!closed) node.port.postMessage({ op: "gain", options });
    },
    setEcho(enabled: boolean) {
      if (!closed) node.port.postMessage({ op: "echo", enabled });
    },
    async setRNNoise(enabled: boolean) {
      if (closed) return;
      const ticket = ++revision;
      try {
        // Sending bytes avoids a WebAssembly.Module clone error on some ports.
        const bytes = enabled && !sent ? await (model ??= loadModel()) : undefined;
        if (closed || ticket !== revision) return;
        node.port.postMessage({ op: "noise", enabled, bytes });
        if (bytes) sent = true;
      } catch {
        if (!closed && ticket === revision) fallback();
      }
    },
    // Fade before disabling the raw track. A newer command cancels a pending
    // mute. Do not wait indefinitely for an inactive audio graph.
    setMuted(muted: boolean): Promise<boolean> {
      finish?.(false);
      if (closed) return Promise.resolve(false);
      node.port.postMessage({ op: "mute", muted, id: ++muteId });
      if (muted) meter = undefined;
      if (!muted || ctx.state !== "running") return Promise.resolve(true);
      return new Promise((resolve) => {
        const timeout = setTimeout(() => finish?.(true), 50);
        finish = (current) => {
          clearTimeout(timeout);
          finish = undefined;
          resolve(current);
        };
      });
    },
    close() {
      if (closed) return;
      closed = true;
      finish?.(false);
      node.port.onmessage = null;
      node.port.postMessage({ op: "stop" });
      node.port.close();
      node.disconnect();
    },
  };
}

export type TxAudio = Awaited<ReturnType<typeof createTxAudio>>;
