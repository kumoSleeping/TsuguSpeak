const $ = id => document.querySelector(id);
const icon = (paths, size) => `<svg class="i" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const wave = '<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>';
const cross = '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>';
const input = $("#address");
let home = false, pending = "", current = "", answered = "";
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
let listed = "";
mygo.on("bookmarks", state => {
  const connecting = !!pending, opened = !home && state.Home;
  home = state.Home;
  pending = state.Pending;
  if ((state.Current !== current || (opened && state.Current)) && !pending && !state.Error) {
    current = state.Current;
    input.value = current;
  }
  if (pending) input.value = pending;
  const network = state.Network;
  input.readOnly = !!pending || network.Busy;
  $("#submit").disabled = network.Busy;
  $("#submit").textContent = pending ? "取消" : "连接";
  // An error the address was changed for is not said again.
  if (pending || state.Error !== answered) answered = "";
  const error = answered ? "" : state.Error;
  say(error || (pending ? "连接中" : ""), !!error);
  // Rows stay as they are, and keep their focus, while only the rest changes.
  const servers = state.Servers || [], next = JSON.stringify([current, servers]);
  if (next !== listed) {
    listed = next;
    $("#list").replaceChildren(...servers.map(row));
  }
  if (!pending && connecting) { input.focus(); input.select(); }
});
$("form").onsubmit = e => {
  e.preventDefault();
  if (pending) action("cancel");
  else if (input.value.trim()) action("open", input.value);
  else input.focus();
};

document.addEventListener("keydown", e => {
  if (e.key === "Escape" && pending) action("cancel");
});
input.addEventListener("input", () => {
  if (input.getAttribute("aria-invalid") === "true") {
    answered = $("#status").textContent;
    say("");
  }
});
mygo.on("add-server", () => {
  input.value = "";
  say("");
  input.focus();
});

document.addEventListener("keydown", e => {
  if ((e.key !== "Tab" && e.code !== "Tab") || !e.ctrlKey || e.altKey || e.metaKey) return;
  e.preventDefault();
  action("step", e.shiftKey ? "prev" : "next");
}, true);

const theme = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() { document.documentElement.dataset.dark = String(theme.matches); }
theme.addEventListener("change", applyTheme);
applyTheme();
