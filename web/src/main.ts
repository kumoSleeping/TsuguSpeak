import { api, can, Fault, subscribe, type Snapshot, type Settings } from "./api";
import { $, dismiss, notice, phone } from "./ui";
import { History } from "./history";
import { Login } from "./login";
import { Directory } from "./members";
import { Model } from "./model";
import { View } from "./view";
import { Voice } from "./voice";
import { Panels } from "./panels";
import { gestures } from "./gestures";
import { Updates } from "./updates";
import { caps } from "./settings";

interface Bridge {
  Invoke?: (message: string) => void;
  invoke?: (message: string) => void;
}
function painted() {
  const bridge = (window as Window & { _wails?: Bridge })._wails;
  if (bridge?.Invoke) bridge.Invoke("painted");
  else bridge?.invoke?.("ir:painted");
}
requestAnimationFrame(painted);

const m = new Model();
const history = new History(m, api, () => view.messages(), fail);
const voice = new Voice(m, api, {
  look,
  fail,
  update: () => view.draw(),
  network: () => view.network(),
  devices: (list) => panels.devicesList(list),
  password: (id, wrong) => panels.password(m.channel(id)!, wrong),
  close: () => {
    dismiss();
    m.page = "";
    history.prune();
    $("#app").classList.remove("in");
    view.draw();
  },
});
const view = new View(m, voice.audio);
const login = new Login(api, () => void start());
const directory = new Directory(m, api, () => view.directory(), fail);
const updates = new Updates(m, api, () => view.updates(), fail);
const panels = new Panels(m, view, voice.audio, api, {
  look,
  fail,
  join: (id, password, route) => void voice.join(id, password, route),
  move: (id, to) => voice.move(id, to),
  leave: () => voice.leave(),
  ptt: (on) => voice.ptt(on),
  logout: () =>
    void api
      .logout()
      .then(() => location.reload())
      .catch(fail),
});

function fail(error: unknown) {
  if (error instanceof Fault && error.code === "unauthorized") {
    if (!$("#app").hidden) {
      voice.stop();
      location.reload();
    } else {
      login.prompt();
    }
    return;
  }
  notice(error instanceof Fault ? error.message : "连接失败，请重试");
  if ($("#app").hidden && $("#session").hidden) $("#retry").hidden = false;
}

function snapshot(state: Snapshot) {
  $("#welcome").hidden = true;
  $("#app").hidden = false;
  const logs = m.data?.me.id === state.me.id ? m.data.logs : {};
  m.data = state;
  m.data.members ??= [];
  directory.reset();
  updates.snapshot();
  history.reset(logs);
  voice.sync(true);
  view.draw();
  history.load(m.view);
}

let unsubscribe: (() => void) | undefined;
async function start() {
  unsubscribe?.();
  $("#retry").hidden = true;
  const button = $<HTMLButtonElement>("#session button");
  button.disabled = true;
  try {
    await api.me();
    login.signedIn();
    unsubscribe = subscribe(
      (event) => {
        switch (event.op) {
          case "snapshot":
            return snapshot(event.data);
          case "auth.request.added":
          case "auth.request.updated":
            return directory.request(event.data, event.op === "auth.request.added");
          case "auth.gate.updated":
            return directory.gate(event.data.open);
          case "auth.members.updated":
            return void directory.refresh();
          case "auth.user.updated": {
            const next = event.data;
            if (next.id !== m.user.id) return;
            m.data.me = next;
            const p = m.member(next.id);
            if (p) Object.assign(p, next);
            directory.reset();
            updates.snapshot();
            dismiss();
            break;
          }
          case "update.changed":
            return updates.changed(event.data);
          case "channels.updated":
            m.data.channels = event.data;
            break;
          case "settings.updated":
            m.data.settings = event.data;
            if (!m.settings.routes.some((r) => r.enabled && r.id === m.route)) m.route = "";
            break;
          case "presence.updated": {
            const data = event.data;
            if (Array.isArray(data)) m.data.members = data;
            else {
              const current = m.member(data.id);
              if (current) Object.assign(current, data);
              else m.members.push(data);
            }
            break;
          }
          case "log.appended":
            return history.append(event.data);
          case "force.move": {
            const { channel_id, by_name } = event.data;
            if (!channel_id) {
              voice.leave(true);
              notice(`${by_name} 已将你移出频道`);
            } else {
              void voice.join(channel_id, "", "", true);
              notice(`${by_name} 已将你移至 ${m.channel(channel_id)?.name ?? "新频道"}`);
            }
            return;
          }
        }
        history.prune();
        voice.sync();
        view.draw();
        if (event.op === "channels.updated") history.load(m.view);
      },
      (ms) => {
        m.ms = ms;
        view.signal();
        if (ms === null && !m.data) notice("连接中断，正在重试");
      },
      async () => {
        try {
          const user = await api.me();
          if (m.data && user.id !== m.user.id) {
            unsubscribe?.();
            voice.stop();
            location.reload();
          }
        } catch (err) {
          if (err instanceof Fault && err.code === "unauthorized") {
            unsubscribe?.();
            fail(err);
          }
        }
      },
    );
  } catch (err) {
    fail(err);
  } finally {
    button.disabled = false;
  }
}
window.addEventListener("pagehide", () => {
  unsubscribe?.();
  voice.stop();
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted) location.reload();
});
$("#retry").onclick = () => void start();

function look(id: string) {
  m.page = "";
  m.view = id;
  m.pane = "call";
  if (phone.matches) $("#app").classList.add("in");
  view.draw();
  history.load(id);
}
function pane(next: "call" | "chat") {
  if (!m.joined || m.page) return;
  m.pane = next;
  view.draw();
  if (next === "chat") view.messages(true);
  if (!matchMedia("(prefers-reduced-motion:reduce)").matches)
    for (const el of $("#room").children)
      if (!el.matches(".bar"))
        el.animate([{ transform: `translateX(${next === "chat" ? 28 : -28}px)` }, { transform: "none" }], {
          duration: 200,
          easing: "cubic-bezier(.25,.85,.35,1)",
        });
}
phone.onchange = () => {
  if (!m.data) return;
  if (phone.matches && m.joined) $("#app").classList.add("in");
  view.draw();
  view.messages(true);
};

function configure(patch: Partial<Settings>) {
  void api
    .configure(patch)
    .then((settings) => {
      m.data.settings = settings;
      view.draw();
    })
    .catch(fail);
}

function openPage(page: string) {
  if (!can(m.user, "admin")) return;
  dismiss();
  m.page = page;
  if (page === "members") void directory.refresh();
  if (phone.matches) $("#app").classList.add("in");
  view.draw();
}

function action(key: string, b: HTMLElement) {
  switch (key) {
    case "reload":
      return location.reload();
    case "updates":
      return openPage("update");
    case "back":
      if (!m.page && m.pane === "chat" && m.joined) return pane("call");
      $("#app").classList.remove("in");
      return;
    case "chat":
    case "call":
      return pane(key);
    case "take":
      return void voice.adopt(true);
    case "reconnect":
      return voice.reconnect();
    case "resume":
      return void voice.audio.resume();
    case "mic":
      return voice.mic();
    case "snd":
      return voice.sound();
    case "leave":
      return voice.leave();
    case "audio":
      return panels.devices(b);
    case "set":
      if (!can(m.user, "admin")) return;
      m.page = m.page ? "" : "net";
      $("#app").classList.remove("in");
      view.draw();
      if (m.page)
        void api
          .settings()
          .then((s) => {
            m.data.settings = s;
            view.draw();
          })
          .catch(fail);
  }
}

$("#app").onclick = (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.do) return action(d.do, b);
  if (b.classList.contains("talk")) return voice.mic();
  if (b.id === "sig") return panels.routes(b);
  if (b.id === "facts") return panels.facts(b);
  if (b.id === "add") return panels.add(b);
  if (d.page) return openPage(d.page);
  if (m.page === "members") return void directory.click(b);
  if (m.page === "update") return updates.run(d.update ?? d.sw ?? "");
  if (m.page) {
    if (d.sw === "agent") return configure({ voice_agent_enabled: !m.settings.voice_agent_enabled });
    if (d.sw)
      return configure({ routes: m.settings.routes.map((r) => (r.id === d.sw ? { ...r, enabled: !r.enabled } : r)) });
    if (d.index) return configure({ bitrate_cap_kbps: caps[+d.index] });
    return;
  }
  if (d.cat) {
    if (m.folded.has(d.cat)) m.folded.delete(d.cat);
    else m.folded.add(d.cat);
    view.draw();
  }
  if (d.ch) look(d.ch);
  if (d.who) panels.member(b, m.member(d.who)!);
};
$("#app").oncontextmenu = (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b) return;
  const { ch, cat, who } = b.dataset;
  if (ch || cat || who || b.classList.contains("talk")) e.preventDefault();
  if (ch || cat) panels.menu(b, m.channel((ch || cat)!)!, e);
  if (who) panels.member(b, m.member(who)!);
};
$("#room").onchange = (e) => {
  const el = e.target as HTMLSelectElement;
  if (el.dataset.bind) m.bindings.set(el.dataset.bind, el.value);
};
$("#room").oninput = (e) => {
  const input = e.target as HTMLInputElement;
  if (input.id !== "txt") return;
  m.drafts.set(m.view, input.value);
  $<HTMLButtonElement>(".send").disabled = !input.value.trim();
};
$("#room").onsubmit = (e) => {
  e.preventDefault();
  if ((e.target as HTMLElement).id === "enter") return void voice.join(m.view);
  const input = $<HTMLInputElement>("#txt"),
    id = m.view,
    value = input.value;
  if (!value.trim()) return;
  if ([...value.trim()].length > 1000) return notice("消息不能超过 1000 字");
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
  void api
    .chat(id, value.trim())
    .then((item) => {
      history.append(item);
      if (id === m.view) view.messages(true);
    })
    .catch((err) => {
      if (!m.drafts.get(id)) {
        m.drafts.set(id, value);
        if (input.isConnected) {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      fail(err);
    });
};

gestures({
  temporary: (on) => voice.temporary(on),
  muted: () => !!m.data && !!m.room && !m.me.mic,
  ptt: () => m.ptt && !!m.room,
  toggle: () => {
    if (m.data) voice.mic();
  },
  sound: () => {
    if (m.data) voice.sound();
  },
  chat: () => pane("chat"),
  enter: (id) => void voice.join(id),
  move: (id, to) => voice.move(id, to),
  unlock: () => {
    if (m.data && (m.room || !m.page)) voice.audio.unlock();
  },
});
login.start();
