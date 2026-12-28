const $ = id => document.querySelector(id);
const icon = (paths, size) => `<svg class="i" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const wave = '<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>';
const cross = '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>';
const copy = '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>';
const cog = '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/>';

const input = $("#address"), panel = $("#panel"), gear = $("#gear"), force = $("#force");
let home = false, pending = "", current = "", network = {}, preview = {}, selected = "", revision = 0, timer, answered = "";
gear.innerHTML = icon(cog, 18);

function say(text, error = false) {
  $("#status").className = error ? "error" : "";
  $("#status").textContent = text;
  input.setAttribute("aria-invalid", String(error));
}
function action(op, value = "") {
  mygo.call("Launcher.Action", op, value).catch(() => say("操作失败", true));
}

function row(url) {
  const el = document.createElement("div");
  el.className = "row";
  el.role = "listitem";
  el.innerHTML = `<button class="open">${icon(wave, 18)}<span></span></button><button class="forget" title="移除">${icon(cross, 15)}</button>`;
  const [open, forget] = el.children;
  open.children[1].textContent = url.replace(/^https:\/\//, "");
  if (url === current) open.insertAdjacentHTML("beforeend", "<small>当前</small>");
  open.onclick = () => action("open", url);
  forget.setAttribute("aria-label", "移除 " + url);
  forget.onclick = () => action("forget", url);
  return el;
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

let listed = "";
mygo.on("bookmarks", state => {
  const connecting = !!pending, previous = input.value, opened = !home && state.Home;
  home = state.Home;
  pending = state.Pending;
  if ((state.Current !== current || (opened && state.Current)) && !pending && !state.Error) {
    current = state.Current;
    input.value = current;
  }
  if (pending) input.value = pending;
  updateNetwork(state.Network);
  input.readOnly = !!pending || network.Busy;
  $("#submit").disabled = network.Busy;
  $("#submit").textContent = pending ? "取消" : "连接";
  // An error the address was changed for is not said again.
  if (pending || state.Error !== answered) answered = "";
  const error = answered ? "" : state.Error;
  say(error || (pending ? "连接中" : ""), !!error);
  if (opened || connecting !== !!pending || input.value !== previous) refreshNetwork();
  // Rows stay as they are, and keep their focus, while only the rest changes.
  const servers = state.Servers || [], next = JSON.stringify([current, servers]);
  if (next !== listed) {
    listed = next;
    $("#list").replaceChildren(...servers.map(row));
  }
  if (!home) stopRecording();
  shortcut($("#toggle"), state.Shortcuts.Toggle, state.Toggle);
  shortcut($("#hold"), state.Shortcuts.Hold, state.Hold);
  if (!pending && connecting) { input.focus(); input.select(); }
});
$("form").onsubmit = e => {
  e.preventDefault();
  if (pending) action("cancel");
  else if (input.value.trim()) action("open", input.value);
  else input.focus();
};

function show(on) {
  if (panel.inert !== on) return;
  if (!on) {
    stopRecording();
    keyError.textContent = "";
  }
  panel.inert = !on;
  gear.setAttribute("aria-expanded", String(on));
  refreshNetwork();
}
gear.onclick = () => show(panel.inert);
document.addEventListener("pointerdown", e => {
  if (!panel.contains(e.target) && !gear.contains(e.target)) show(false);
});
document.addEventListener("keydown", e => {
  if (e.key !== "Escape") return;
  if (!panel.inert) { show(false); gear.focus(); }
  else if (pending) action("cancel");
});

function drawNetwork() {
  const active = !!network.RouteIP, choices = $("#choices");
  gear.classList.toggle("on", active);
  $("#problem").textContent = network.Problem || (active ? "" : preview.Problem) || "";
  $("#route").textContent = network.Busy ? "处理中" : active ? network.RouteIP : preview.Busy ? "解析中" : selected || (input.value.trim() ? "" : "未填服务器");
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
  if (home && !panel.inert && raw && !pending) {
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
  const problem = state.Problem && state.Problem !== network.Problem;
  network = state;
  update.disabled = !update.dataset.action || state.Busy;
  $("#direct").setAttribute("aria-checked", String(network.Direct));
  $("#system").setAttribute("aria-checked", String(!network.Direct));
  // What a direct connection does not cover differs by system: said only once it is chosen.
  $("#policy").textContent = network.Direct ? network.Policy : "";
  if (problem) show(true);
  drawNetwork();
}
for (const key of ["direct", "system"]) $("#" + key).onclick = () => action(key);
input.addEventListener("input", () => {
  if (input.getAttribute("aria-invalid") === "true") {
    answered = $("#status").textContent;
    say("");
  }
  refreshNetwork();
});
mygo.on("network-open", () => show(true));
const update = $("#update");
mygo.on("desktop-update", state => {
  $("#version").textContent = state.Version;
  $("#update-state").textContent = state.Message;
  update.textContent = state.Button;
  update.dataset.action = state.Action;
  update.disabled = !state.Action || network.Busy;
});
update.onclick = () => action("update", update.dataset.action);
mygo.on("update-open", () => {
  show(true);
  panel.scrollTop = 0;
});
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
