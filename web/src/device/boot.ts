import type { History } from "../history";
import type { Model } from "../model";
import { account, day } from "./store";
import { changed, identify, prune, sweep, user, watch } from "./state";

// A restored frame may request avatars before /me returns. Wait for the
// current login instead of guessing from the tab's previous contents.
let allow: () => void;
const ready = new Promise<void>((resolve) => (allow = resolve));
export function signedIn(id: string) {
  identify(id);
  void account(id).then(() => sweep(true)).catch(() => {}).finally(allow);
}

// The worker asks the current tab rather than trusting a URL left in an old
// tab or a different account. No cookie, message text or password crosses.
async function access(m: Model, history: History, path: string, cat: string) {
  await ready;
  if (!user || !m.data || m.user.id !== user) return;
  if (cat !== "image") return { user };
  const image = await history.picture(path);
  return image && { user, ...image };
}

export function boot(m: Model, history: History, redraw: () => void, ended: () => void) {
  watch(redraw);
  const clean = () => void sweep();
  setInterval(clean, day);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) clean();
  });
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return;
  try {
    navigator.serviceWorker.addEventListener("message", ({ data, origin, ports }) => {
      if (origin !== location.origin) return;
      if (data?.type === "device:scope" && ports[0]) {
        void access(m, history, data.path, data.cat).then((scope) => ports[0].postMessage(scope));
      } else if (data?.type === "device:invalidate") {
        prune((e) => e.key.split("?")[0] === data.path, "face");
      } else if (data?.type === "device:changed") changed(false);
      else if (data?.type === "device:forgotten" && user) ended();
    });
    void navigator.serviceWorker.register("/sw.js").catch(() => {});
  } catch {}
}
