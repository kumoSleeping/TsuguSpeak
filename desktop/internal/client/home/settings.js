const $ = id => document.querySelector(id);
const icon = (paths, size) => `<svg class="i" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const copy = '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>';
const input = $("#address"), force = $("#force"), update = $("#update");
let pending = "", current, network = {}, preview = {}, selected = "", revision = 0, timer;
function action(op, value = "") {
  mygo.call("Launcher.Action", op, value).catch(() => { $("#problem").textContent = "操作失败"; });
}
const keyError = $("#key-error");
let recording, binding = false;
function shortcut(line, saved, actual) {
  const button = line.querySelector(".record");
  button.dataset.saved = saved;
  button.dataset.actual = actual;
  line.querySelector(".clear").disabled = !saved;
  if (recording === button) return;
  button.removeAttribute("data-listening");
  button.title = "点击录入快捷键";
  button.textContent = saved ? "" : "点击录入快捷键";
  if (!saved) return;
  for (const key of (actual || saved).split("+")) {
    const el = document.createElement("kbd");
    el.textContent = key;
    button.append(el);
  }
  if (!actual) {
    button.append("未生效");
    button.title = "系统未注册，点击重新录入";
  }
}

function stopRecording() {
  if (!recording) return;
  const button = recording;
  recording = undefined;
  button.onkeyup = null;
  action("record", "off");
  shortcut(button.parentElement, button.dataset.saved, button.dataset.actual);
}
async function bindKey(line, acc) {
  if (binding) return;
  stopRecording();
  keyError.textContent = "";
  binding = true;
  try {
    await mygo.call("Launcher.Bind", line.id, acc);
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
  if (e.repeat || e.isComposing || /^(Control|Alt|Meta|Shift)$/.test(e.key)) return;
  const key = e.code.replace(/^(Key|Digit|Arrow)/, "");
  const keys = [];
  if (e.ctrlKey) keys.push("Ctrl");
  if (e.altKey) keys.push("Alt");
  if (e.shiftKey) keys.push("Shift");
  if (e.metaKey) keys.push("Super");
  keys.push(key);
  const button = recording;
  // Register after release so the recording itself cannot activate the shortcut.
  button.textContent = keys.join(" + ");
  button.onkeyup = up => {
    if (up.code !== e.code || recording !== button) return;
    up.preventDefault();
    bindKey(button.parentElement, keys.join("+"));
  };
}

for (const line of [$("#toggle"), $("#hold")]) {
  const button = line.querySelector(".record");
  button.onclick = () => {
    if (binding || recording === button) return stopRecording();
    stopRecording();
    keyError.textContent = "";
    button.focus();
    recording = button;
    button.dataset.listening = "";
    button.textContent = "请按键　Esc 取消";
    action("record", "on");
  };
  button.onblur = stopRecording;
  button.onkeydown = e => { if (recording === button) readKey(e); };
  line.querySelector(".clear").onclick = () => bindKey(line, "");
}
window.addEventListener("blur", stopRecording);
mygo.on("shortcut-pressed", key => {
  if (recording) bindKey(recording.parentElement, key);
});

mygo.on("bookmarks", state => {
  const changed = current !== state.Current || pending !== state.Pending;
  pending = state.Pending;
  if (state.Current !== current) {
    current = state.Current;
    input.value = current;
  }
  updateNetwork(state.Network);
  if (changed) refreshNetwork();
  shortcut($("#toggle"), state.Shortcuts.Toggle, state.Toggle);
  shortcut($("#hold"), state.Shortcuts.Hold, state.Hold);
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape") action("close-settings");
});
function drawNetwork() {
  const active = !!network.RouteIP, choices = $("#choices");
  $("#problem").textContent = network.Problem || (active ? "" : preview.Problem) || "";
  $("#route").textContent = network.Busy ? "处理中" : active ? network.RouteIP : preview.Busy ? "解析中" : selected || (input.value.trim() ? (preview.Problem ? "" : "仅限公网 IPv4") : "未填服务器");
  const ips = !active && preview.IPs?.length > 1 ? preview.IPs : [];
  choices.replaceChildren(...ips.map(ip => {
    const el = document.createElement("button");
    el.type = "button";
    el.role = "radio";
    el.setAttribute("aria-checked", String(ip === selected));
    el.textContent = ip;
    el.onclick = () => { selected = ip; drawNetwork(); };
    return el;
  }));
  force.setAttribute("aria-checked", String(active));
  force.disabled = !!pending || network.Busy || (!active && !selected);
  for (const el of document.querySelectorAll("[data-copy]")) {
    el.value = (el.dataset.copy === "Process" ? network.Process : preview[el.dataset.copy]) || "";
    el.disabled = !el.value;
  }
}
function refreshNetwork() {
  const key = ++revision;
  clearTimeout(timer);
  selected = "";
  preview = {};
  const raw = input.value.trim();
  if (raw && !pending) {
    preview.Busy = true;
    timer = setTimeout(async () => {
      let result;
      try { result = await mygo.call("Launcher.Preview", raw); }
      catch { result = {Problem: "解析失败"}; }
      if (key !== revision) return;
      preview = result;
      selected = preview.IPs?.[0] || "";
      drawNetwork();
    }, 240);
  }
  drawNetwork();
}
function updateNetwork(state) {
  network = state;
  update.disabled = !update.dataset.action || state.Busy;
  $("#direct").setAttribute("aria-checked", String(network.Direct));
  $("#system").setAttribute("aria-checked", String(!network.Direct));
  // What a direct connection does not cover differs by system: said only once it is chosen.
  $("#policy").textContent = network.Direct ? network.Policy : "";
  drawNetwork();
}
for (const key of ["direct", "system"]) $("#" + key).onclick = () => action(key);
input.addEventListener("input", refreshNetwork);
mygo.on("desktop-update", state => {
  $("#version").textContent = state.Version;
  $("#update-state").textContent = state.Message;
  update.textContent = state.Button;
  update.dataset.action = state.Action;
  update.disabled = !state.Action || network.Busy;
});
update.onclick = () => action("update", update.dataset.action);
force.onclick = async () => {
  force.disabled = true;
  try {
    await mygo.call("Launcher.Route", input.value, network.RouteIP ? "" : selected);
  } catch {
    $("#problem").textContent = "操作失败";
    force.disabled = false;
  }
};
for (const el of document.querySelectorAll("[data-copy]")) {
  const text = document.createElement("span"), label = el.textContent;
  let back;
  text.textContent = label;
  el.innerHTML = icon(copy, 14);
  el.append(text);
  el.onclick = async () => {
    try {
      await mygo.call("Launcher.Copy", el.value);
      text.textContent = "已复制";
    } catch { text.textContent = "复制失败"; }
    clearTimeout(back);
    back = setTimeout(() => { text.textContent = label; }, 1350);
  };
}

mygo.on("appearance", dark => {
  document.documentElement.dataset.dark = String(dark);
});
