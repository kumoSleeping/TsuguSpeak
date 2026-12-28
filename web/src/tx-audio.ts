import processorURL from "./tx-audio.worklet.js?url&no-inline";
import modelURL from "./rnnoise/rnnoise.wasm?url&no-inline";

export type TxOptions = {
  protection?: boolean;
  rnnoise?: boolean;
  muted?: boolean;
  onOverload?: () => void;
  onFallback?: (reason: "sample-rate" | "wasm") => void;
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
  const response = await fetch(modelURL, { cache: retry ? "reload" : "force-cache" });
  if (!response.ok) throw new Error("RNNoise download failed");
  return response.arrayBuffer();
}

// Import this module dynamically when a send effect is requested. Connect the
// microphone to node and node to a mono MediaStreamAudioDestinationNode.
export async function createTxAudio(ctx: BaseAudioContext, options: TxOptions = {}) {
  async function prepare() {
    if (ctx.sampleRate !== 48000) {
      options.onFallback?.("sample-rate");
      return;
    }
    try {
      return await (model ??= loadModel().catch((error) => {
        retry = true;
        model = undefined;
        throw error;
      }));
    } catch {
      options.onFallback?.("wasm");
    }
  }
  const [, initial] = await Promise.all([loadProcessor(ctx), options.rnnoise ? prepare() : undefined]);
  let compiled: WebAssembly.Module | undefined;
  if (initial) {
    try {
      compiled = await WebAssembly.compile(initial);
    } catch {
      model = undefined;
      retry = true;
      options.onFallback?.("wasm");
    }
  }
  const node = new AudioWorkletNode(ctx, "tsuguspeak-tx", {
    channelCount: 1,
    channelCountMode: "explicit",
    outputChannelCount: [1],
    processorOptions: { protection: !!options.protection, muted: !!options.muted, module: compiled },
  });
  let closed = false,
    revision = 0,
    muteId = 0;
  let sent = !!compiled;
  let finish: ((current: boolean) => void) | undefined;
  node.port.onmessage = ({ data }) => {
    if (closed) return;
    if (data === "overload") options.onOverload?.();
    if (data === "unavailable") {
      sent = false;
      model = undefined;
      retry = true;
      options.onFallback?.("wasm");
    }
    if (data === muteId) finish?.(true);
  };

  return {
    node,
    setProtection(enabled: boolean) {
      if (!closed) node.port.postMessage({ op: "protect", enabled });
    },
    async setRNNoise(enabled: boolean) {
      if (closed) return false;
      const ticket = ++revision;
      const bytes = enabled && !sent ? await prepare() : undefined;
      if (closed || ticket !== revision || (enabled && !sent && !bytes)) return false;
      // A compiled WebAssembly.Module can trigger messageerror on the
      // worklet port even though the same module works in processorOptions.
      node.port.postMessage({ op: "noise", enabled, bytes });
      if (bytes) sent = true;
      return true;
    },
    // Fade before disabling the raw track. A newer command cancels a pending
    // mute. Do not wait indefinitely for an inactive audio graph.
    setMuted(muted: boolean): Promise<boolean> {
      finish?.(false);
      if (closed) return Promise.resolve(false);
      node.port.postMessage({ op: "mute", muted, id: ++muteId });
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
