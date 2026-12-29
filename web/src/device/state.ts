import { day, maintain, readState, type Entry, type Kind, type Conf } from "./store";
import { notice } from "../ui";

export let state: Awaited<ReturnType<typeof readState>> | undefined;
export let user = "";
let render = () => {};
let refreshTimer = 0;
let epoch = 0;
let events: BroadcastChannel | undefined;
try {
  events = new BroadcastChannel("tsu-device");
  events.onmessage = () => changed(false);
} catch {}

export function watch(draw: () => void) {
  render = draw;
}

export function identify(id: string) {
  user = id;
  state = undefined;
  epoch++;
}

export async function refresh() {
  const seq = ++epoch;
  try {
    let next = await readState();
    if (seq !== epoch) return;
    if (next.total > next.conf.capMB * 1024 ** 2) {
      await maintain(user);
      next = await readState();
    }
    if (seq === epoch) {
      state = next;
      render();
    }
  } catch {
    // Best effort on WebViews with restricted storage.
  }
}

export function changed(broadcast = true) {
  if (broadcast) events?.postMessage("changed");
  if (!user || refreshTimer) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = 0;
    void refresh();
  }, document.querySelector("[data-page=cache]") ? 100 : 2000);
}

export async function update(patch?: Partial<Conf>, kind?: Kind) {
  try {
    await maintain(user, patch, kind && ((e) => e.cat === kind), kind);
    events?.postMessage("changed");
    await refresh();
  } catch {
    notice("本机缓存不可用");
  }
}

export function clear(kind: Kind) {
  return update(undefined, kind);
}

export function prune(drop: (e: Entry) => boolean, invalidate?: Kind) {
  if (user) void maintain(user, undefined, drop, invalidate).then(() => changed()).catch(() => {});
}

let lastSweep = 0;
export async function sweep(force = false) {
  if (!user || (!force && Date.now() - lastSweep < day)) return;
  lastSweep = Date.now();
  await maintain(user).catch(() => {});
  await refresh();
}
