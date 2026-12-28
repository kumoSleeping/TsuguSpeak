import type { AudioEngine } from "./audio";
import { $, line, segments } from "./ui";

// The microphone as the track draws it, on a scale of dB: grey what comes in, green what goes out,
// and the line a voice has to pass. What stays under it is turned down, never cut.
const low = -60,
  top = -12,
  pitch = 4,
  beat = 80;
const clamp = (db: number) => Math.round(Math.max(low, Math.min(top, db)));
const modes = ["自动", "手动", "关"];

export const scope = (a: AudioEngine) =>
  `${line("门限", `<span class="val num" id="gate-db"></span>${segments("gate", "门限", mode(a), modes)}`, "gauge")}
  <div class="scope" id="scope" role="slider" tabindex="0" aria-label="门限" aria-orientation="vertical" aria-valuemin="${low}" aria-valuemax="${top}"><canvas></canvas><i></i></div>`;
const mode = (a: AudioEngine) => (!a.expander.enabled ? 2 : a.expander.auto ? 0 : 1);

/** Runs while its panel is open. */
export function bindScope(panel: HTMLElement, a: AudioEngine, keep: () => void) {
  const box = $("#scope", panel),
    canvas = $<HTMLCanvasElement>("canvas", box),
    handle = $("i", box),
    value = $("#gate-db", panel),
    keys = $("[data-seg=gate]", panel),
    g = canvas.getContext("2d")!;
  const bars: [number, number][] = [];
  let peak: [number, number] = [low, low],
    since = performance.now(),
    look = "",
    colors = { raw: "", out: "", floor: "" };

  const state = () => {
    const now = mode(a);
    for (const [i, b] of [...keys.children].entries()) b.setAttribute("aria-checked", String(i === now));
    box.classList.toggle("off", now === 2);
    box.classList.toggle("auto", now === 0);
  };
  const set = (db: number) => {
    a.setExpander({ enabled: true, auto: false, thresholdDb: clamp(db) });
    state();
  };
  keys.onclick = (e) => {
    const i = (e.target as HTMLElement).closest<HTMLElement>("[data-index]")?.dataset.index;
    if (i === undefined) return;
    // By hand it starts from where the line stands now.
    if (i === "1") set(height());
    else a.setExpander({ enabled: i !== "2", auto: i === "0" });
    state();
    keep();
  };
  const height = () => {
    const db = a.expander.auto ? a.txMeter().thresholdDb : a.expander.thresholdDb;
    return clamp(Number.isFinite(db) ? db : a.expander.thresholdDb);
  };
  const at = (e: PointerEvent) => {
    const r = box.getBoundingClientRect();
    set(low * ((e.clientY - r.top) / r.height));
  };
  box.onpointerdown = (e) => {
    if (e.button) return;
    e.preventDefault();
    box.focus({ preventScroll: true });
    box.setPointerCapture(e.pointerId);
    box.classList.add("on");
    at(e);
    box.onpointermove = at;
  };
  box.onlostpointercapture = () => {
    box.onpointermove = null;
    box.classList.remove("on");
    keep();
  };
  box.onkeydown = (e) => {
    const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 6, PageDown: -6 }[e.key];
    if (!step) return;
    e.preventDefault();
    set(height() + step);
    keep();
  };

  const draw = (now: number) => {
    if (!box.isConnected || panel.inert) return;
    requestAnimationFrame(draw);
    const m = a.txMeter(),
      r = devicePixelRatio,
      w = Math.round(box.clientWidth * r),
      h = Math.round(box.clientHeight * r);
    if (canvas.width !== w || canvas.height !== h) [canvas.width, canvas.height] = [w, h];
    const theme = document.documentElement.dataset.theme!;
    if (theme !== look) {
      look = theme;
      const s = getComputedStyle(box);
      colors = {
        raw: s.getPropertyValue("--ink-4"),
        out: s.getPropertyValue("--run"),
        floor: s.getPropertyValue("--edge"),
      };
    }
    peak = [Math.max(peak[0], m.rawDb), Math.max(peak[1], m.outDb)];
    const most = Math.ceil(w / r / pitch) + 1;
    // A panel left in a hidden tab comes back without the time it slept.
    if (now - since > beat * most) since = now - beat;
    while (now - since >= beat) {
      bars.push(peak);
      peak = [m.rawDb, m.outDb];
      since += beat;
    }
    if (bars.length > most) bars.splice(0, bars.length - most);

    const y = (db: number) => Math.max(0, Math.min(1, 1 - db / low)) * h,
      step = pitch * r,
      thick = 2.5 * r,
      shift = ((now - since) / beat) * step;
    g.clearRect(0, 0, w, h);
    g.fillStyle = colors.floor;
    g.fillRect(0, h - y(m.floorDb), w, y(m.floorDb));
    const bar = (x: number, db: number, color: string) => {
      const tall = Math.max(thick, y(db));
      g.fillStyle = color;
      g.beginPath();
      g.roundRect(x, h - tall, thick, tall, thick / 2);
      g.fill();
    };
    for (let i = 0; i <= bars.length; i++) {
      const [raw, out] = i ? bars[bars.length - i] : peak,
        x = w - i * step - shift + (step - thick) / 2;
      bar(x, raw, colors.raw);
      if (out > low + 1) bar(x, Math.min(raw, out), colors.out);
    }
    const db = height();
    handle.style.top = (100 * db) / low + "%";
    const text = a.expander.enabled ? `${db} dB`.replace("-", "−") : "";
    if (value.textContent !== text) {
      value.textContent = text;
      box.setAttribute("aria-valuenow", String(db));
      box.setAttribute("aria-valuetext", text || "关");
    }
  };
  state();
  requestAnimationFrame(draw);
}
