const $ = id => document.querySelector(id);
const input = $("#address");
let pending = "";
function action(op, value = "") {
  mygo.call("Launcher.Action", op, value).catch(() => {
    $("#status").className = "error";
    $("#status").textContent = "操作失败，请重试";
  });
}
function shortcut(id, keys, title) {
  const target = $(id);
  target.replaceChildren();
  if (!keys) { target.hidden = true; return; }
  target.hidden = false;
  for (const key of keys.split("+")) {
    const el = document.createElement("kbd");
    el.textContent = key;
    target.append(el);
  }
  target.append(title);
}
function row(url) {
  const el = document.createElement("div");
  el.className = "row";
  el.innerHTML = '<button class="address"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 10v4m4.5-7v10M12 3v18m4.5-13v8M21 10v4"/></svg><span></span></button><button class="remove">×</button>';
  el.querySelector("span").textContent = url.replace(/^https:\/\//,"");
  const open = el.querySelector(".address");
  open.title = url;
  open.onclick = () => action("open", url);
  const forget = el.querySelector(".remove");
  forget.title = "移除最近连接";
  forget.setAttribute("aria-label", "移除 " + url);
  forget.onclick = () => action("forget", url);
  return el;
}
mygo.on("bookmarks", state => {
  pending = state.Pending;
  input.readOnly = !!pending;
  if (pending) input.value = pending;
  $("#submit").textContent = pending ? "取消" : "连接";
  $("#status").className = state.Error ? "error" : "";
  $("#status").textContent = state.Error || (pending ? "正在连接…" : "");
  const servers = state.Servers || [];
  $("section").hidden = !servers.length;
  $("#list").replaceChildren(...servers.map(row));
  shortcut("#toggle", state.Toggle, "开闭麦");
  shortcut("#hold", state.Hold, "按住说话");
  if (!pending) { input.focus(); input.select(); }
});
shortcut("#servers", navigator.platform.startsWith("Mac") ? "⌘+L" : "Ctrl+L", "服务器列表");
$("form").onsubmit = e => {
  e.preventDefault();
  if (pending) action("cancel");
  else if (input.value.trim()) action("open", input.value);
  else input.focus();
};
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && pending) action("cancel");
});
