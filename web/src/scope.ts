import type { AudioEngine } from "./audio";
import { $, line, segments, slider, toggle } from "./ui";

// Single unified DJ-style level meter and gate track on a -60..0 dB scale:
// grey bars show pre-gain input (what the draggable gate handle judges),
// segmented colored bars show post-gain output against the green (-24 dB)
// normal speech line and red (-6 dB) overload line.
const low = -60,
  top = -12,
  greenLineDb = -24,
  redLineDb = -6,
  pitch = 4,
  beat = 80;
const clamp = (db: number) => Math.round(Math.max(low, Math.min(top, db)));
const clampGain = (db: number) => Math.round(Math.max(-12, Math.min(18, db)));
const fmtDb = (db: number) => `${db > 0 ? "+" : ""}${db} dB`.replace("-", "−");
const modes = ["自动", "手动", "关"];

export const scope = (a: AudioEngine) =>
  `<div class="scope" id="scope" role="slider" tabindex="0" aria-label="门限与电平" aria-orientation="vertical" aria-valuemin="${low}" aria-valuemax="${top}"><canvas></canvas><span class="meter-note" id="meter-note" aria-live="polite"></span><i><b class="gate-grip" aria-hidden="true"></b></i></div>
  ${line("门限", `<span class="val num" id="gate-db"></span>${segments("gate", "门限", mode(a), modes)}`, "gauge")}
  ${line("自动增益", `<span class="val num auto-db" id="auto-gain-db"></span>${toggle("auto-gain", a.micGain.auto, "自动增益")}`, "audio-lines")}
  ${line("手动增益", `${slider("mic-gain", "手动增益", a.micGain.manualDb + 12, 30)}<span class="val num manual-db" id="mic-gain-db"></span>`, "volume-2")}`;
const mode = (a: AudioEngine) => (!a.expander.enabled ? 2 : a.expander.auto ? 0 : 1);

/** Runs while its panel is open. */
export function bindScope(panel: HTMLElement, a: AudioEngine, keep: () => void) {
  const box = $("#scope", panel),
    canvas = $<HTMLCanvasElement>("canvas", box),
    handle = $("i", box),
    grip = $<HTMLElement>(".gate-grip", box),
    value = $("#gate-db", panel),
    note = $("#meter-note", panel),
    keys = $("[data-seg=gate]", panel),
    gainSlider = $<HTMLInputElement>("#mic-gain", panel),
    gainText = $("#mic-gain-db", panel),
    autoText = $("#auto-gain-db", panel),
    autoBtn = $<HTMLButtonElement>("[data-sw=auto-gain]", panel),
    g = canvas.getContext("2d")!;
  const bars: [raw: number, out: number, peak: number][] = [];
  const rawHist: number[] = [];
  const outHist: number[] = [];
  const hotHist: number[] = [];
  let peak: [raw: number, out: number, peak: number] = [low, low, low],
    since = performance.now(),
    look = "",
    holdDb = low,
    holdUntil = 0,
    hopStart = performance.now(),
    hopRaw = low,
    hopOut = low,
    hopPeak = low,
    hopActive = false,
    nextNoteAt = 0,
    hasVerdict = false,
    outLow = false,
    rawLow = false,
    lastFrame = performance.now(),
    lastNote = "",
    lastCls = "meter-note",
    colors = { raw: "", out: "", warn: "", err: "", floor: "" };

  const p70 = (values: number[]) => {
    const sorted = [...values].sort((x, y) => x - y);
    return sorted[Math.min(sorted.length - 1, Math.floor(0.7 * sorted.length))];
  };

  const syncGain = (autoApplied = 0) => {
    const manual = a.micGain.manualDb;
    if (gainSlider.valueAsNumber !== manual + 12) gainSlider.value = String(manual + 12);
    gainSlider.style.setProperty("--p", `${((manual + 12) / 30) * 100}%`);
    const manualLabel = fmtDb(manual);
    if (gainText.textContent !== manualLabel) gainText.textContent = manualLabel;
    const roundedAuto = Math.round(autoApplied);
    const autoLabel = !a.micGain.auto ? "已关" : roundedAuto !== 0 ? fmtDb(roundedAuto) : "0 dB";
    if (autoText.textContent !== autoLabel) autoText.textContent = autoLabel;
    autoBtn.setAttribute("aria-checked", String(a.micGain.auto));
  };
  gainSlider.oninput = () => {
    a.setMicGain({ manualDb: clampGain(gainSlider.valueAsNumber - 12) });
    syncGain(a.txMeter().autoGainDb ?? 0);
  };
  gainSlider.onchange = () => keep();
  autoBtn.onclick = () => {
    a.setMicGain({ auto: !a.micGain.auto });
    syncGain(a.txMeter().autoGainDb ?? 0);
    keep();
  };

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
  const startDrag = (target: HTMLElement, e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    box.focus({ preventScroll: true });
    target.setPointerCapture(e.pointerId);
    box.classList.add("on");
    at(e);
    target.onpointermove = at;
  };
  const endDrag = (target: HTMLElement) => {
    target.onpointermove = null;
    box.classList.remove("on");
    keep();
  };
  grip.onpointerdown = (e) => {
    if (e.button) return;
    startDrag(grip, e);
  };
  grip.onlostpointercapture = () => endDrag(grip);
  box.onpointerdown = (e) => {
    if (e.button || e.pointerType === "touch") return;
    startDrag(box, e);
  };
  box.onlostpointercapture = () => endDrag(box);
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
    const dt = Math.min(200, Math.max(0, now - lastFrame));
    lastFrame = now;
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
        warn: s.getPropertyValue("--warn") || "oklch(0.75 0.14 75)",
        err: s.getPropertyValue("--err") || "oklch(0.62 0.2 25)",
        floor: s.getPropertyValue("--edge"),
      };
    }
    const peakSample = m.peakDb ?? m.outDb;
    if (peakSample >= holdDb || now > holdUntil) {
      holdDb = Math.max(peakSample, holdDb - dt * 0.018);
      if (peakSample >= holdDb) holdUntil = now + 900;
    }
    // Sample active speech in 100 ms hops (matching the DJ bars and SendGain) so
    // pauses between words never drag the verdict down and one spike never warns "too loud".
    if (m.open && m.rawDb > Math.max(-50, m.floorDb + 6)) {
      hopActive = true;
      hopRaw = Math.max(hopRaw, m.rawDb);
      hopOut = Math.max(hopOut, m.outDb);
      hopPeak = Math.max(hopPeak, peakSample);
    }
    if (now - hopStart >= 100) {
      hopStart = now;
      if (hopActive) {
        rawHist.push(hopRaw);
        outHist.push(hopOut);
        hotHist.push(hopPeak >= -3 ? 1 : 0);
        if (rawHist.length > 40) {
          rawHist.shift();
          outHist.shift();
          hotHist.shift();
        }
      }
      hopRaw = hopOut = hopPeak = low;
      hopActive = false;
    }

    peak = [Math.max(peak[0], m.rawDb), Math.max(peak[1], m.outDb), Math.max(peak[2], peakSample)];
    const most = Math.ceil(w / r / pitch) + 1;
    // A panel left in a hidden tab comes back without the time it slept.
    if (now - since > beat * most) since = now - beat;
    while (now - since >= beat) {
      bars.push(peak);
      peak = [m.rawDb, m.outDb, peakSample];
      since += beat;
    }
    if (bars.length > most) bars.splice(0, bars.length - most);

    const y = (db: number) => Math.max(0, Math.min(1, 1 - db / low)) * h,
      step = pitch * r,
      thick = 2.5 * r,
      segH = 3.5 * r,
      segGap = 1.5 * r,
      segStep = segH + segGap,
      shift = ((now - since) / beat) * step;
    g.clearRect(0, 0, w, h);
    g.fillStyle = colors.floor;
    g.fillRect(0, h - y(m.floorDb), w, y(m.floorDb));

    // DJ-style segmented bars: grey pre-gain input behind (matches gate handle),
    // colored green/amber/red post-gain blocks in front (matches green/red lines).
    const greenY = h - y(greenLineDb);
    const redY = h - y(redLineDb);
    const drawRaw = (x: number, db: number) => {
      const tall = Math.max(thick, y(db));
      g.fillStyle = colors.raw;
      g.beginPath();
      g.roundRect(x, h - tall, thick, tall, thick / 2);
      g.fill();
    };
    const drawDj = (x: number, db: number) => {
      if (db <= low + 1) return;
      const topY = h - Math.max(thick, y(db));
      for (let by = h - segH; by + segH * 0.4 >= topY; by -= segStep) {
        const mid = by + segH / 2;
        g.fillStyle = mid <= redY ? colors.err : mid <= h - y(-12) ? colors.warn : colors.out;
        g.beginPath();
        g.roundRect(x, by, thick, segH, Math.min(r, thick / 2));
        g.fill();
      }
    };
    for (let i = 0; i <= bars.length; i++) {
      const [raw, out] = i ? bars[bars.length - i] : peak,
        x = w - i * step - shift + (step - thick) / 2;
      drawRaw(x, raw);
      drawDj(x, out);
    }

    // Green normal-speech line (-24 dB) and red overload line (-6 dB).
    g.save();
    g.lineWidth = Math.max(1, r);
    g.setLineDash([3 * r, 3 * r]);
    g.strokeStyle = colors.err;
    g.globalAlpha = 0.72;
    g.beginPath();
    g.moveTo(0, Math.round(redY) + 0.5);
    g.lineTo(w, Math.round(redY) + 0.5);
    g.stroke();
    g.strokeStyle = colors.out;
    g.globalAlpha = 0.65;
    g.beginPath();
    g.moveTo(0, Math.round(greenY) + 0.5);
    g.lineTo(w, Math.round(greenY) + 0.5);
    g.stroke();
    g.restore();

    // Short peak-hold cap on the right edge.
    if (holdDb > low + 2) {
      const py = Math.max(0, h - y(holdDb) - r);
      g.fillStyle = holdDb >= redLineDb ? colors.err : holdDb >= greenLineDb ? colors.out : colors.raw;
      g.fillRect(w - thick - 2 * r, py, thick + 2 * r, Math.max(1.5 * r, 2 * r));
    }

    const db = height();
    handle.style.top = (100 * db) / low + "%";
    const text = a.expander.enabled ? `${db} dB`.replace("-", "−") : "";
    if (value.textContent !== text) {
      value.textContent = text;
      box.setAttribute("aria-valuenow", String(db));
      box.setAttribute("aria-valuetext", text || "关");
    }
    syncGain(m.autoGainDb ?? 0);

    let msg = lastNote,
      cls = lastCls;
    const applied = Math.round(m.autoGainDb ?? 0);
    if (rawHist.length >= 8) {
      const rawRef = p70(rawHist);
      const outRef = p70(outHist);
      // Limiter holds true peaks at -1.5 dBFS (sustained RMS <= ~-9 dBFS), so detect real
      // overload by sustained high peak occupancy (>= 40% of active hops at >= -3 dBFS).
      const hotRatio = hotHist.length >= 12 ? hotHist.reduce((sum, v) => sum + v, 0) / hotHist.length : 0;
      const sustainedHot = outRef >= redLineDb || hotRatio >= 0.4;
      if (sustainedHot || now >= nextNoteAt) {
        if (!hasVerdict) {
          hasVerdict = true;
          outLow = outRef < greenLineDb;
          rawLow = rawRef < greenLineDb;
        } else {
          if (outLow && outRef >= greenLineDb + 2) outLow = false;
          else if (!outLow && outRef < greenLineDb - 2) outLow = true;
          if (rawLow && rawRef >= greenLineDb + 2) rawLow = false;
          else if (!rawLow && rawRef < greenLineDb - 2) rawLow = true;
        }
        if (sustainedHot) {
          msg = "偏大 建议调低";
          cls = "meter-note err";
        } else if (outLow) {
          msg = rawLow ? "原始偏小 未到绿线" : "偏小 未到绿线";
          cls = "meter-note warn";
        } else if (rawLow) {
          msg = a.micGain.auto && applied >= 2 ? `原始偏小 自动 ${fmtDb(applied)}` : "原始偏小 已手动拉齐";
          cls = "meter-note warn";
        } else if (a.micGain.auto && Math.abs(applied) >= 2) {
          msg = `音量正常 自动 ${fmtDb(applied)}`;
          cls = "meter-note ok";
        } else {
          msg = "音量正常";
          cls = "meter-note ok";
        }
        nextNoteAt = now + 2000;
      }
    } else if (a.micGain.auto && Math.abs(applied) >= 1) {
      msg = `已记忆自动 ${fmtDb(applied)}`;
      cls = "meter-note";
    } else {
      msg = "";
      cls = "meter-note";
    }
    if (msg !== lastNote || cls !== lastCls) {
      lastNote = msg;
      lastCls = cls;
      note.textContent = msg;
      note.className = cls;
    }
  };
  state();
  syncGain(a.txMeter().autoGainDb ?? 0);
  requestAnimationFrame(draw);
}
