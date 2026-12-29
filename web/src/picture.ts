import { icon } from "./icon";
import { $, all, dismiss, notice, pop, slider } from "./ui";

export const accept = "image/png,image/jpeg,image/webp,image/gif";

/** The files chosen by the system's own picker. */
export function pick(done: (files: File[]) => void, many = false, types = "image/png,image/jpeg,image/webp") {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = types;
  input.multiple = many;
  input.onchange = () => {
    if (input.files?.length) done([...input.files]);
  };
  input.click();
}

async function write(canvas: HTMLCanvasElement, type: string, quality?: number) {
  const file = await new Promise<Blob | null>((done) => canvas.toBlob(done, type, quality));
  if (!file) throw new Error("no image");
  return file;
}

function transparent(ctx: CanvasRenderingContext2D) {
  const { width, height } = ctx.canvas;
  const { data } = ctx.getImageData(0, 0, width, height);
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
  return false;
}

export type Shot = { blob: Blob; url: string; width: number; height: number };
const most = 4.8 * 1024 * 1024;

/** A picture made ready to send: within 2560 px and the server's limit. A photo is written anew, so
 *  where it was taken stays here; a GIF goes as it is and moves. */
export async function shrink(file: Blob): Promise<Shot> {
  const bitmap = await createImageBitmap(file);
  try {
    let { width, height } = bitmap;
    let blob = file;
    const scale = Math.min(1, 2560 / Math.max(width, height));
    const keepPNG = file.type === "image/png" && scale === 1 && file.size < 1024 * 1024;
    if (file.type !== "image/gif" && !keepPNG) {
      // Chat previews are made on the server from JPEG or PNG. Keep alpha for the original.
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d")!;
      const draw = (ratio: number) => {
        canvas.width = width = Math.max(1, Math.round(width * ratio));
        canvas.height = height = Math.max(1, Math.round(height * ratio));
        ctx.drawImage(bitmap, 0, 0, width, height);
      };
      draw(scale);
      if (file.type !== "image/jpeg" && transparent(ctx)) {
        while ((blob = await write(canvas, "image/png")).size > most) draw(0.9 * Math.sqrt(most / blob.size));
      } else {
        for (const quality of [0.88, 0.7, 0.5]) if ((blob = await write(canvas, "image/jpeg", quality)).size <= most) break;
      }
    }
    if (blob.size > most) throw new Error("too big");
    return { blob, url: URL.createObjectURL(blob), width, height };
  } finally {
    bitmap.close();
  }
}

/** Ir's pictureBox: a picture's own shape within 340 × 320, a long strip cut to one that can be read. */
export function box(width = 0, height = 0) {
  if (!width || !height) return "";
  const scale = Math.min(1, 340 / width, 320 / height);
  const w = Math.max(Math.round(width * scale), Math.min(140, width)),
    h = Math.max(Math.round(height * scale), Math.min(84, height));
  return `width:${w}px;aspect-ratio:${w}/${h}`;
}

/** Ir's Crop: dragged into place, slid to zoom; the picture always covers the frame. Sent at 256 px. */
export function crop(at: HTMLElement, file: Blob, send: (image: Blob) => Promise<unknown>, square = false) {
  dismiss();
  const url = URL.createObjectURL(file);
  const panel = pop(
    at,
    `<div class="crop${square ? " square" : ""}"><img src="${url}" alt="" draggable="false"></div>${slider("zoom", "缩放", 0, 200)}
    <div class="keys"><button data-a="cancel">取消</button><button class="solid" disabled>完成</button></div>`,
    "pad crops",
  )!;
  const frame = $(".crop", panel),
    img = $<HTMLImageElement>("img", panel),
    zoom = $<HTMLInputElement>("#zoom", panel),
    done = $<HTMLButtonElement>(".solid", panel);
  const size = 176;
  let x = 0,
    y = 0,
    w = 0,
    h = 0;
  const draw = () => {
    const scale = (1 + zoom.valueAsNumber / 100) * Math.max(size / img.naturalWidth, size / img.naturalHeight);
    // The middle of the frame stays where it is on the picture.
    if (w) {
      x *= (img.naturalWidth * scale) / w;
      y *= (img.naturalHeight * scale) / h;
    }
    w = img.naturalWidth * scale;
    h = img.naturalHeight * scale;
    x = Math.max((size - w) / 2, Math.min(x, (w - size) / 2));
    y = Math.max((size - h) / 2, Math.min(y, (h - size) / 2));
    zoom.style.setProperty("--p", zoom.valueAsNumber / 2 + "%");
    img.style.cssText = `width:${w}px;height:${h}px;transform:translate(-50%,-50%) translate(${x}px,${y}px)`;
  };
  img.onload = () => {
    URL.revokeObjectURL(url);
    done.disabled = false;
    draw();
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    dismiss();
    notice("无法读取图片");
  };
  zoom.oninput = draw;
  frame.onpointerdown = (e) => {
    frame.setPointerCapture(e.pointerId);
    const from = { x: e.clientX - x, y: e.clientY - y };
    frame.onpointermove = (m) => {
      x = m.clientX - from.x;
      y = m.clientY - from.y;
      draw();
    };
    frame.onlostpointercapture = () => (frame.onpointermove = null);
  };
  $("[data-a=cancel]", panel).onclick = () => dismiss();
  done.onclick = async () => {
    done.disabled = true;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    const k = 256 / size;
    canvas.getContext("2d")!.drawImage(img, ((size - w) / 2 + x) * k, ((size - h) / 2 + y) * k, w * k, h * k);
    try {
      const avatar = await write(canvas, "image/webp", 0.9);
      await send(avatar.type === "image/webp" ? avatar : await write(canvas, "image/jpeg", 0.9));
      if (panel.isConnected) dismiss();
    } catch {
      done.disabled = false;
    }
  };
}

/** Ir's picture window: fit to the page; the wheel with Ctrl, two fingers or a double press come
 *  closer, a drag moves it; its keys, the arrows or a swipe go to the one before or after. */
export function view(url: string) {
  // Those of the conversation as it is now, each once.
  const urls = [...new Set(all("[data-pic]").map((el) => el.dataset.pic!))];
  let at = Math.max(0, urls.indexOf(url));
  if (!urls.length) urls.push(url);
  const stage = document.createElement("dialog");
  stage.className = "viewer";
  const round = (a: string, i: "x" | "download" | "chevron-left" | "chevron-right", name: string) =>
    `<button class="round" data-a="${a}" aria-label="${name}" title="${name}">${icon(i, a === "x" ? 16 : 18)}</button>`;
  stage.innerHTML = `<img alt="图片" draggable="false">
    <div class="corner"><a class="round" download aria-label="下载" title="下载">${icon("download", 15)}</a>${round("x", "x", "关闭")}</div>
    ${round("prev", "chevron-left", "上一张")}${round("next", "chevron-right", "下一张")}<span class="place num"></span>`;
  const img = $<HTMLImageElement>("img", stage);
  let scale = 1,
    x = 0,
    y = 0;
  const limit = () => Math.max(5, (2 * img.naturalWidth) / (img.offsetWidth || 1));
  const draw = (ease = false) => {
    scale = Math.max(1, Math.min(scale, limit()));
    const room = (size: number, page: number) => (size * scale > page ? (size * scale - page) / 2 + 24 : 0);
    const mx = room(img.offsetWidth, innerWidth),
      my = room(img.offsetHeight, innerHeight);
    x = scale === 1 ? 0 : Math.max(-mx, Math.min(x, mx));
    y = scale === 1 ? 0 : Math.max(-my, Math.min(y, my));
    img.style.transition = ease ? "" : "none";
    img.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
    stage.classList.toggle("near", scale > 1);
  };
  // The point under the pointer stays under it.
  const zoom = (to: number, cx: number, cy: number, ease = false) => {
    const next = Math.max(1, Math.min(to, limit())),
      k = next / scale;
    const px = cx - innerWidth / 2,
      py = cy - innerHeight / 2;
    x = px - (px - x) * k;
    y = py - (py - y) * k;
    scale = next;
    draw(ease);
  };
  const show = (next: number) => {
    if (!urls[next]) return;
    at = next;
    scale = 1;
    draw();
    img.src = urls[at];
    const link = $<HTMLAnchorElement>("a", stage);
    link.href = urls[at];
    $("[data-a=prev]", stage).hidden = !at;
    $("[data-a=next]", stage).hidden = at === urls.length - 1;
    $(".place", stage).hidden = urls.length < 2;
    $(".place", stage).textContent = `${at + 1} / ${urls.length}`;
  };
  const shut = () => {
    stage.dataset.closed = "";
    setTimeout(() => stage.close(), 100);
  };
  stage.onclose = () => stage.remove();
  stage.oncancel = (e) => {
    e.preventDefault();
    shut();
  };
  stage.onkeydown = (e) => {
    const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (step) show(at + step);
  };
  stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const unit = e.deltaMode ? 16 : 1;
      if (e.ctrlKey) return zoom(scale * Math.exp(-0.01 * Math.max(-30, Math.min(30, e.deltaY * unit))), e.clientX, e.clientY);
      x -= e.deltaX * unit;
      y -= e.deltaY * unit;
      draw();
    },
    { passive: false },
  );
  const fingers = new Map<number, { x: number; y: number }>();
  let start = { x: 0, y: 0, ox: 0, oy: 0, far: 0, scale: 1 },
    moved = false,
    pinched = false,
    pressed = 0,
    shutting = 0;
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return b
      ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, far: Math.hypot(a.x - b.x, a.y - b.y) }
      : { ...a, far: 0 };
  };
  const begin = () => {
    if (fingers.size) start = { ...spread(), ox: x, oy: y, scale };
  };
  stage.onpointerdown = (e) => {
    if ((e.target as Element).closest("button,a")) return;
    if (!fingers.size) moved = pinched = false;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    stage.setPointerCapture(e.pointerId);
    if (fingers.size > 1) moved = pinched = true;
    begin();
  };
  stage.onpointermove = (e) => {
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const now = spread();
    if (Math.hypot(now.x - start.x, now.y - start.y) > 4) moved = true;
    if (start.far && now.far) {
      scale = start.scale;
      x = start.ox;
      y = start.oy;
      zoom((start.scale * now.far) / start.far, start.x, start.y);
      x += now.x - start.x;
      y += now.y - start.y;
    } else if (moved) {
      x = start.ox + now.x - start.x;
      y = start.oy + now.y - start.y;
    }
    draw();
  };
  stage.onpointerup = stage.onpointercancel = (e) => {
    if (!fingers.delete(e.pointerId)) return;
    const across = e.clientX - start.x,
      down = e.clientY - start.y;
    if (fingers.size) return begin();
    if (e.type === "pointercancel" || pinched) return;
    if (moved) {
      if (scale === 1 && e.pointerType !== "mouse" && Math.abs(across) > 48 && Math.abs(across) > 1.5 * Math.abs(down))
        show(at + (across < 0 ? 1 : -1));
      return;
    }
    if (e.timeStamp - pressed < 300) {
      clearTimeout(shutting);
      pressed = 0;
      const own = img.naturalWidth / img.offsetWidth;
      return zoom(scale > 1 ? 1 : own > 1.1 ? own : 2, e.clientX, e.clientY, true);
    }
    pressed = e.timeStamp;
    const r = img.getBoundingClientRect();
    const on = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    // On the picture it waits for a second press.
    if (!on || scale === 1) shutting = setTimeout(shut, on ? 300 : 0) as unknown as number;
  };
  stage.onclick = (e) => {
    const key = (e.target as Element).closest<HTMLElement>("[data-a]")?.dataset.a;
    if (key === "x") shut();
    if (key) show(at + (key === "prev" ? -1 : key === "next" ? 1 : urls.length));
  };
  document.body.append(stage);
  stage.showModal();
  show(at);
}
