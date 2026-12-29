import { account } from "./store";
import { identify } from "./state";

// A late pagehide must not put the signed-out session back.
export async function forget(notify = true) {
  identify("");
  try {
    sessionStorage.removeItem("tsuguspeak.page");
    if (notify) navigator.serviceWorker?.controller?.postMessage({ type: "clear" });
  } catch {}
  await Promise.race([account("").catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1000))]);
}
