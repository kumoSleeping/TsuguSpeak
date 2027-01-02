const $ = id => document.querySelector(id);
const icon = (paths, size) => `<svg class="i" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const trashPath = '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>';
const copyPath = '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>';
const checkPath = '<path d="M20 6 9 17l-5-5"/>';

const addView = $("#view-add"), localView = $("#view-local");
const titleEl = $("#page-title"), backBtn = $("#back"), openLocalBtn = $("#open-local"), updateBtn = $("#update"), addUpdateBtn = $("#add-update");
const addrInput = $("#address"), submitBtn = $("#submit"), tunInput = $("#tun-address"), tunRow = $("#tun-target-row");
const forceBtn = $("#force"), repairBtn = $("#route-repair"), keyError = $("#key-error");

let view = "add", railShown = false, current = "", pending = "", answered = "";
let network = {}, preview = {}, selected = "", revision = 0, timer, editingTarget = false;
let recording, pendingSolo = "", binding = false;
const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);
const soloNames = isMac
  ? { Alt: "Option", LAlt: "左 Option", RAlt: "右 Option" }
  : { Alt: "Alt", LAlt: "左 Alt", RAlt: "右 Alt" };
function keyLabel(key) {
  return soloNames[key] || key;
}

function say(text, error = false) {
  const el = $("#status");
  el.className = error ? "error" : "";
  el.textContent = text;
  addrInput.setAttribute("aria-invalid", String(error));
}

function action(op, value = "") {
  mygo.call("Launcher.Action", op, value).catch(() => {
    if (view === "local") $("#problem").textContent = "操作失败";
    else say("操作失败", true);
  });
}

function syncSubmitState() {
  submitBtn.disabled = !addrInput.value.trim() || !!network.Busy;
}

function setView(next) {
  view = next === "local" ? "local" : "add";
  if (view !== "local") stopRecording();
  addView.hidden = view !== "add";
  localView.hidden = view !== "local";
  const firstScreen = !railShown && view === "add";
  titleEl.textContent = view === "local" ? "本机" : (firstScreen ? "TsuguSpeak" : "添加服务器");
  const canBack = !!current || (view === "local" && !railShown);
  backBtn.hidden = !canBack;
  openLocalBtn.hidden = !(view === "add" && !railShown);
  syncUpdatePill();
}

function syncUpdatePill() {
  const important = updateBtn.dataset.action === "download" || updateBtn.dataset.action === "install";
  updateBtn.toggleAttribute("data-important", important);
  addUpdateBtn.toggleAttribute("data-important", important);
  updateBtn.hidden = view !== "local";
  addUpdateBtn.hidden = !(view === "add" && important);
}

backBtn.onclick = () => action("back");
openLocalBtn.onclick = () => action("view", "local");

/* === Add Server View === */
function serverRow(item) {
  const el = document.createElement("div");
  el.className = "row";
  el.role = "listitem";

  const open = document.createElement("button");
  open.type = "button";
  open.className = "open";

  const face = document.createElement("span");
  face.className = "srv-face";
  if (item.face) {
    const img = document.createElement("img");
    img.src = item.face;
    img.alt = "";
    img.draggable = false;
    face.append(img);
  } else {
    face.textContent = ([...(item.name || item.host)][0] || "T").toUpperCase();
  }

  const info = document.createElement("span");
  info.className = "srv-info";
  const name = document.createElement("span");
  name.className = "srv-name";
  name.textContent = item.name || item.host;
  const sub = document.createElement("span");
  sub.className = "srv-sub";
  const dot = document.createElement("i");
  dot.className = "dot" + (item.origin === current || item.call ? " on" : "");
  const hostText = document.createElement("span");
  hostText.textContent = item.host + (item.call === "open" ? "  通话中" : item.call === "muted" ? "  已闭麦" : "");
  sub.append(dot, hostText);
  info.append(name, sub);
  open.append(face, info);
  open.onclick = () => action("open", item.origin);

  const forget = document.createElement("button");
  forget.type = "button";
  forget.className = "forget";
  forget.setAttribute("aria-label", "移除 " + (item.name || item.host));
  let armed = false, resetTimer;
  const disarm = () => {
    armed = false;
    forget.classList.remove("sure");
    forget.innerHTML = icon(trashPath, 14);
  };
  disarm();
  forget.onclick = e => {
    e.stopPropagation();
    if (!armed) {
      armed = true;
      forget.classList.add("sure");
      forget.textContent = "确认移除";
      clearTimeout(resetTimer);
      resetTimer = setTimeout(disarm, 2600);
      return;
    }
    clearTimeout(resetTimer);
    action("forget", item.origin);
  };
  el.onmouseleave = () => { if (armed) { clearTimeout(resetTimer); disarm(); } };

  el.append(open, forget);
  return el;
}

$("#connect-form").onsubmit = e => {
  e.preventDefault();
  const v = addrInput.value.trim();
  if (v) action("open", v);
  else addrInput.focus();
};

addrInput.addEventListener("input", () => {
  syncSubmitState();
  if (addrInput.getAttribute("aria-invalid") === "true") {
    answered = $("#status").textContent;
    say("");
  }
});

addrInput.addEventListener("paste", e => {
  const pasted = (e.clipboardData?.getData("text") || "").trim();
  if (!pasted || addrInput.value.trim()) return;
  e.preventDefault();
  addrInput.value = pasted;
  syncSubmitState();
  if (/^https?:\/\/|^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?\/?$/i.test(pasted)) {
    action("open", pasted);
  }
});

mygo.on("add-server", () => {
  addrInput.value = "";
  say("");
  syncSubmitState();
});

/* === Local Settings View === */
function shortcut(line, saved, actual) {
  const button = line.querySelector(".record");
  const clear = line.querySelector(".clear");
  button.dataset.saved = saved || "";
  button.dataset.actual = actual || "";
  clear.hidden = !saved;
  if (recording === button) return;
  button.removeAttribute("data-listening");
  button.textContent = saved ? "" : "点击录入";
  if (!saved) return;
  for (const key of (actual || saved).split("+")) {
    const el = document.createElement("kbd");
    el.textContent = keyLabel(key);
    button.append(el);
  }
  if (!actual) button.append(" 未生效");
}

function stopRecording() {
  if (!recording) return;
  const button = recording;
  recording = undefined;
  pendingSolo = "";
  button.onkeyup = null;
  action("record", "off");
  const row = button.closest(".srow");
  shortcut(row, button.dataset.saved, button.dataset.actual);
}

async function bindKey(row, acc) {
  if (binding) return;
  stopRecording();
  keyError.textContent = "";
  binding = true;
  try {
    await mygo.call("Launcher.Bind", row.id, acc);
  } catch (err) {
    keyError.textContent = err.message || "快捷键不可用";
  } finally {
    binding = false;
  }
}

function readKey(e) {
  if (e.key === "Escape" || e.key === "Tab") {
    stopRecording();
    if (e.key === "Escape") e.preventDefault();
    e.stopPropagation();
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (e.isComposing) return;
  if (e.key === "Alt" && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
    if (e.repeat) return;
    const token = e.code === "AltRight" ? "RAlt" : e.code === "AltLeft" ? "LAlt" : "Alt";
    const button = recording;
    pendingSolo = token;
    button.textContent = keyLabel(token);
    button.onkeyup = up => {
      if (recording !== button || !pendingSolo) return;
      if (up.code !== e.code && up.key !== "Alt") return;
      up.preventDefault();
      const acc = pendingSolo;
      pendingSolo = "";
      bindKey(button.closest(".srow"), acc);
    };
    return;
  }
  pendingSolo = "";
  if (e.repeat || /^(Control|Alt|Meta|Shift)$/.test(e.key)) return;
  const key = e.code.replace(/^(Key|Digit|Arrow)/, "");
  const keys = [];
  if (e.ctrlKey) keys.push("Ctrl");
  if (e.altKey) keys.push("Alt");
  if (e.shiftKey) keys.push("Shift");
  if (e.metaKey) keys.push("Super");
  keys.push(key);
  const button = recording;
  button.textContent = keys.join(" + ");
  button.onkeyup = up => {
    if (up.code !== e.code || recording !== button) return;
    up.preventDefault();
    bindKey(button.closest(".srow"), keys.join("+"));
  };
}

for (const row of [$("#toggle"), $("#hold")]) {
  const button = row.querySelector(".record");
  button.onclick = () => {
    if (binding || recording === button) return stopRecording();
    stopRecording();
    keyError.textContent = "";
    button.focus();
    recording = button;
    button.dataset.listening = "";
    button.textContent = "请按键  Esc 取消";
    action("record", "on");
  };
  button.onblur = stopRecording;
  button.onkeydown = e => { if (recording === button) readKey(e); };
  row.querySelector(".clear").onclick = () => bindKey(row, "");
}
window.addEventListener("blur", stopRecording);
mygo.on("shortcut-pressed", key => {
  if (recording) bindKey(recording.closest(".srow"), key);
});

function cleanHost(raw) {
  return (raw || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
}

function drawNetwork() {
  const active = !!network.RouteIP, stale = active && !!network.RouteStale, meta = $("#route-meta");
  $("#problem").textContent = network.Problem || (active ? "" : preview.Problem) || "";
  tunRow.hidden = !(editingTarget || (!current && !network.RouteOrigin));
  meta.innerHTML = "";
  if (network.Busy) {
    meta.textContent = "处理中";
  } else if (stale) {
    const dot = document.createElement("i");
    dot.className = "dot bad";
    const txt = document.createElement("span");
    txt.textContent = "已失效（已换网）" + (network.RouteDevice ? "  " + network.RouteDevice : "");
    meta.append(dot, txt);
  } else if (active) {
    const dot = document.createElement("i");
    dot.className = "dot on";
    const txt = document.createElement("span");
    txt.textContent = "已开启" + (network.RouteDevice ? "  " + network.RouteDevice : "");
    meta.append(dot, txt);
  } else if (preview.Busy) {
    meta.textContent = "解析中";
  } else if (selected) {
    meta.textContent = cleanHost(tunInput.value || current) || "未开启";
  } else {
    meta.textContent = tunInput.value.trim() ? (preview.Problem ? "" : "仅限公网 IPv4") : "点击指定服务器地址";
  }

  repairBtn.hidden = !stale;
  repairBtn.disabled = !!pending || !!network.Busy;
  forceBtn.setAttribute("aria-checked", String(active));
  forceBtn.disabled = !!pending || !!network.Busy || (!active && !selected);
  for (const el of document.querySelectorAll("[data-copy]")) {
    el.value = (el.dataset.copy === "Process" ? network.Process : preview[el.dataset.copy]) || "";
    el.disabled = !el.value;
  }
}

$("#route-meta").onclick = () => {
  if (network.RouteIP) return;
  editingTarget = !editingTarget;
  tunRow.hidden = !editingTarget;
  if (!tunRow.hidden) tunInput.focus();
};

let previewFor = "";
function refreshNetwork() {
  const key = ++revision;
  clearTimeout(timer);
  selected = "";
  preview = {};
  const raw = tunInput.value.trim();
  previewFor = raw;
  if (raw && !pending) {
    preview.Busy = true;
    timer = setTimeout(async () => {
      let result;
      try { result = await mygo.call("Launcher.Preview", raw); }
      catch { result = {Problem: "解析失败"}; }
      if (key !== revision) return;
      preview = result;
      selected = preview.IPs?.[0] || "";
      if (!selected) previewFor = "";
      drawNetwork();
    }, 200);
  }
  drawNetwork();
}

function updateNetwork(state) {
  network = state || {};
  updateBtn.disabled = !updateBtn.dataset.action || !!network.Busy;
  $("#direct").setAttribute("aria-checked", String(!!network.Direct));
  $("#system").setAttribute("aria-checked", String(!network.Direct));
  $("#policy").textContent = network.Direct ? (network.Policy || "") : "";
  drawNetwork();
  syncSubmitState();
}

for (const key of ["direct", "system"]) $("#" + key).onclick = () => action(key);
tunInput.addEventListener("input", refreshNetwork);

forceBtn.onclick = async () => {
  forceBtn.disabled = true;
  try {
    const target = network.RouteOrigin || tunInput.value || current;
    await mygo.call("Launcher.Route", target, network.RouteIP ? "" : selected);
  } catch {
    $("#problem").textContent = "操作失败";
    forceBtn.disabled = false;
  }
};

repairBtn.onclick = async () => {
  repairBtn.disabled = true;
  try {
    await mygo.call("Launcher.RepairRoute");
  } catch {
    $("#problem").textContent = "操作失败";
    repairBtn.disabled = false;
  }
};

for (const el of document.querySelectorAll("[data-copy]")) {
  const text = document.createElement("span"), label = el.textContent;
  let back;
  text.textContent = label;
  const reset = () => {
    delete el.dataset.copied;
    el.innerHTML = icon(copyPath, 13);
    text.textContent = label;
    el.append(text);
  };
  reset();
  el.onclick = async () => {
    try {
      await mygo.call("Launcher.Copy", el.value);
      el.dataset.copied = "true";
      el.innerHTML = icon(checkPath, 13);
      text.textContent = "已复制";
      el.append(text);
    } catch {
      delete el.dataset.copied;
      text.textContent = "失败";
    }
    clearTimeout(back);
    back = setTimeout(reset, 1350);
  };
}

let listed = "";
mygo.on("bookmarks", state => {
  railShown = !!state.Rail;
  pending = state.Pending || "";
  const targetOrigin = state.Network?.RouteOrigin || state.Current || state.Servers?.[0] || "";
  const targetChanged = targetOrigin && tunInput.value !== targetOrigin && !editingTarget;
  current = state.Current || "";
  if (targetChanged) {
    tunInput.value = targetOrigin;
    clearTimeout(timer);
    revision++;
    selected = "";
    preview = {};
    previewFor = "";
  }
  setView(state.View || "add");

  if (state.Error !== answered) answered = "";
  const error = answered ? "" : (state.Error || "");
  say(error, !!error);
  if (error) addrInput.value = addrInput.value || current;

  const items = state.ServerItems?.length
    ? state.ServerItems
    : (state.Servers || []).map(u => ({origin: u, name: u.replace(/^https?:\/\//, ""), host: u.replace(/^https?:\/\//, "")}));
  const next = JSON.stringify([current, items]);
  if (next !== listed) {
    listed = next;
    $("#list").replaceChildren(...items.map(serverRow));
  }

  updateNetwork(state.Network);
  if (view === "local" && (targetChanged || (tunInput.value.trim() && previewFor !== tunInput.value.trim()))) refreshNetwork();
  shortcut($("#toggle"), state.Shortcuts?.Toggle, state.Toggle);
  shortcut($("#hold"), state.Shortcuts?.Hold, state.Hold);
});

mygo.on("desktop-update", state => {
  const label = state.Button || "检查更新";
  const act = state.Action || "";
  const disabled = !act || !!network.Busy;
  $("#version").textContent = state.Version || "";
  $("#update-state").textContent = state.Message || "";
  for (const btn of [updateBtn, addUpdateBtn]) {
    btn.textContent = label;
    btn.dataset.action = act;
    btn.disabled = disabled;
  }
  syncUpdatePill();
});
updateBtn.onclick = () => action("update", updateBtn.dataset.action);
addUpdateBtn.onclick = () => action("update", addUpdateBtn.dataset.action);

document.addEventListener("keydown", e => {
  if (recording) return;
  if (e.key === "Escape" && (current || (view === "local" && !railShown))) {
    e.preventDefault();
    action("back");
    return;
  }
  if ((e.key === "w" || e.key === "W") && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && current) {
    e.preventDefault();
    action("back");
    return;
  }
  if ((e.key === "Tab" || e.code === "Tab") && e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    action("step", e.shiftKey ? "prev" : "next");
  }
}, true);

const mediaDark = matchMedia("(prefers-color-scheme: dark)");
let serverDark = typeof window._wails?.dark === "boolean" ? window._wails.dark : null;
function applyTheme() {
  const dark = serverDark !== null ? serverDark : mediaDark.matches;
  document.documentElement.dataset.dark = String(dark);
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.content = dark ? "dark" : "light";
}
mygo.on("appearance", dark => {
  serverDark = !!dark;
  applyTheme();
});
addEventListener("ir-app", e => {
  if (typeof e.detail?.dark === "boolean") {
    serverDark = e.detail.dark;
    applyTheme();
  }
});
mediaDark.addEventListener("change", applyTheme);
applyTheme();
