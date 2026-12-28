// The lease follows the TsuguSpeak identity across rooms. A passive tab never
// queues for ownership: resuming a hidden tab must not move a call.
type Message = { op: "probe" | "busy" | "take"; from: string };

export class CallLease {
  private readonly key: string;
  private readonly id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
  private channel?: BroadcastChannel;
  private releaseLock?: () => void;
  private candidate?: (won: boolean) => void;
  private generation = 0;

  constructor(
    user: string,
    private yieldCall: () => void,
  ) {
    this.key = "tsuguspeak.call." + user;
    try {
      this.channel = new BroadcastChannel(this.key);
      this.channel.onmessage = (e) => this.receive(e.data);
    } catch {
      /* A webview may only expose storage events. */
    }
    window.addEventListener("storage", (e) => {
      if (e.key !== this.key || !e.newValue) return;
      let message: Message;
      try {
        message = JSON.parse(e.newValue);
      } catch {
        return;
      }
      if (message?.from) this.receive(message);
    });
  }

  get held() {
    return !!this.releaseLock;
  }

  private send(op: Message["op"]) {
    const message = { op, from: this.id };
    this.channel?.postMessage(message);
    // The other tab may lack BroadcastChannel even if this tab has it.
    try {
      localStorage.setItem(this.key, JSON.stringify(message));
      localStorage.removeItem(this.key);
    } catch {}
  }

  private receive({ op, from }: Message) {
    if (from === this.id) return;
    if (op === "take" && this.held) this.yieldCall();
    else if (op === "probe" && this.held) this.send("busy");
    else if (this.candidate && (op === "busy" || from < this.id)) this.candidate(false);
  }

  async claim(take = false): Promise<boolean> {
    if (this.held) return true;
    const generation = ++this.generation;
    if (take) this.send("take");
    // Only a fallback owner can be invisible to Web Locks. A stale marker left
    // by a crash triggers a probe; it cannot keep the microphone locked.
    let probe = !navigator.locks;
    try {
      probe ||= !!localStorage.getItem(this.key + ".fallback");
    } catch {}
    if (probe) {
      const won = await new Promise<boolean>((resolve) => {
        this.candidate = resolve;
        this.send("probe");
        window.setTimeout(() => resolve(true), 160);
      });
      this.candidate = undefined;
      if (!won || generation !== this.generation) return false;
    }
    if (!navigator.locks) {
      try {
        localStorage.setItem(this.key + ".fallback", this.id);
      } catch {}
      this.releaseLock = () => {
        try {
          const key = this.key + ".fallback";
          if (localStorage.getItem(key) === this.id) localStorage.removeItem(key);
        } catch {}
      };
      this.send("busy");
      return true;
    }
    // Serialize simultaneous page loads. On takeover, wait until the previous
    // tab has stopped its microphone and released the lock.
    return new Promise<boolean>((resolve) => {
      const options: LockOptions = take ? { signal: AbortSignal.timeout(3000) } : { ifAvailable: true };
      void navigator.locks
        .request(this.key, options, (lock) => {
          if (!lock || generation !== this.generation) return resolve(false);
          return new Promise<void>((release) => {
            this.releaseLock = release;
            resolve(true);
          });
        })
        .catch(() => resolve(false));
    });
  }

  release() {
    this.generation++;
    this.candidate?.(false);
    this.releaseLock?.();
    this.releaseLock = undefined;
  }
}
