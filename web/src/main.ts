import { api, can, Fault, subscribe, type Snapshot, type Settings } from "./api";
import { $, app, dismiss, notice, phone, setTheme, sure, themes } from "./ui";
import { History } from "./history";
import { Login } from "./login";
import { copy, jump } from "./chat";
import { Compose } from "./compose";
import { Directory } from "./members";
import { Model } from "./model";
import { View } from "./view";
import { Voice } from "./voice";
import { Panels } from "./panels";
import { gestures } from "./gestures";
import { view as enlarge } from "./picture";
import { Sounds } from "./sounds";
import { Updates } from "./updates";
import { boot, signedIn } from "./device/boot";
import { forget } from "./device/forget";
import { refresh } from "./device/state";
import { allowedPage, bitrates, cacheClick, retentions, settings, syncSettingsNav } from "./settings";
import { icon } from "./icon";
import { chrome } from "./chrome";
import { pipModes, setPipMode } from "./pip-meta";
import type { CallPip } from "./pip";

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
chrome();

const m = new Model();
// Drawn from what the tab kept until the server's first answer: seen, not yet used.
let kept = m.restore();
if (kept) m.data.logs = {};
const history = new History(m, api, () => view.messages(), fail);
const voice = new Voice(m, api, {
  look: (id) => {
    // Found in its room again after a reload: the page is where it was.
    if (!kept) look(id);
  },
  fail,
  update: () => {
    view.draw();
    pip?.sync();
  },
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
const compose = new Compose(
  m,
  api,
  (item) => {
    if (item.channel_id === m.view) view.stickBottom();
    history.append(item);
  },
  fail,
);
const view = new View(m, voice.audio, compose, api);
let pip: CallPip | undefined;
let pipLoading: Promise<CallPip> | undefined;
function loadPip() {
  return (pipLoading ??= import("./pip")
    .then(({ CallPip }) => {
      pip = new CallPip(m, voice.audio, {
        toggleMic: () => voice.mic(),
        leave: () => voice.leave(),
        onChange: () => view.setPipActive(Boolean(pip?.active)),
      });
      return pip;
    })
    .catch((err) => {
      pipLoading = undefined;
      throw err;
    }));
}
const login = new Login(api, () => void start());
const directory = new Directory(m, api, () => view.directory(), fail);
const updates = new Updates(
  m,
  api,
  () => {
    view.updates();
    panels.refreshVersion();
  },
  fail,
);
const sounds = new Sounds(m, api, voice.audio, () => view.draw(), fail);
const panels = new Panels(m, view, voice.audio, api, {
  look,
  openPage,
  checkUpdate: () => updates.run(m.update ? "check" : "read"),
  fail,
  join: (id, password, route) => void voice.join(id, password, route),
  move: (id, to) => voice.move(id, to),
  leave: () => voice.leave(),
  ptt: (on) => voice.ptt(on),
  quote: (id) => compose.answer(id),
  logout: () =>
    void api
      .logout()
      .then(() => restart())
      .catch(fail),
});

function fail(error: unknown) {
  if (error instanceof Fault && error.code === "unauthorized") {
    if (!$("#app").hidden) restart();
    else {
      void forget(false);
      login.prompt();
    }
    return;
  }
  // Said in the field itself.
  if (error instanceof Fault && error.code === "wrong_password") return;
  notice(error instanceof Fault ? error.message : "连接失败");
  if ($("#app").hidden && $("#session").hidden) $("#welcome").hidden = $("#retry").hidden = false;
}

/** Begin again as no one: nothing of this page is kept. */
let restarting = false;
function restart(notify = true) {
  if (restarting) return;
  restarting = true;
  unsubscribe?.();
  pip?.close();
  voice.stop();
  dismiss();
  $("#app").hidden = true;
  m.data = undefined!;
  void forget(notify).then(() => location.reload());
}

function snapshot(state: Snapshot) {
  $("#welcome").hidden = true;
  $("#app").hidden = $("#app").inert = false;
  const logs = m.data?.me.id === state.me.id ? m.data.logs : {};
  m.data = state;
  m.data.members ??= [];
  directory.reset();
  updates.snapshot();
  history.reset(logs);
  voice.sync(true);
  kept = false;
  view.draw();
  history.load(m.view);
}

let unsubscribe: (() => void) | undefined;
function start() {
  unsubscribe?.();
  $("#retry").hidden = true;
  let authed = false;
  let verifying: Promise<void> | undefined;
  const verify = () =>
    (verifying ??= api
      .me()
      .then((user) => {
        authed = true;
        if (m.data && user.id !== m.user.id) restart();
      })
      .catch((err) => {
        if (err instanceof Fault && err.code === "unauthorized") {
          unsubscribe?.();
          unsubscribe = undefined;
          fail(err);
          return;
        }
        if (!authed) fail(err);
      })
      .finally(() => {
        verifying = undefined;
      }));
  unsubscribe = subscribe(
    (event) => {
      if (event.op !== "snapshot" && !m.data) return;
      switch (event.op) {
        case "snapshot":
          if (m.data && event.data.me.id !== m.user.id) return restart();
          authed = true;
          signedIn(event.data.me.id);
          login.signedIn();
          snapshot(event.data);
          return;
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
          for (const p of Array.isArray(data) ? data : [data])
            if (p.id === m.user.id) p.channel_id = voice.settle(p.channel_id);
          if (Array.isArray(data)) m.data.members = data;
          else {
            const current = m.member(data.id);
            if (current) Object.assign(current, data);
            else m.members.push(data);
          }
          break;
        }
        case "log.appended":
          if ((document.hidden || !document.hasFocus()) && m.named(event.data)) voice.audio.cue("mention");
          return history.append(event.data);
        case "log.deleted":
          return history.remove(event.data.channel_id, event.data.id);
        case "force.move": {
          const { channel_id, by_name } = event.data;
          if (!channel_id) {
            voice.leave(true);
            notice(`${by_name} 将你移出了频道`);
          } else {
            void voice.join(channel_id, "", "", true);
            notice(`${by_name} 将你移至了 ${m.channel(channel_id)?.name ?? "其他频道"}`);
          }
          return;
        }
      }
      history.prune();
      voice.sync();
      view.draw();
      pip?.sync();
      if (event.op === "channels.updated") history.load(m.view);
    },
    (ms) => {
      m.ms = ms;
      const lost = ms === null && !!m.data;
      const changed = m.wsLost !== lost;
      m.wsLost = lost;
      view.signal();
      if (changed) {
        view.draw();
        pip?.sync();
      }
      if (ms === null) {
        if (!authed) void verify();
        else if (!m.data) notice("连接中断，重试中");
      }
    },
    verify,
  );
}
window.addEventListener("pagehide", () => {
  // History is kept only in the managed cache, never in the tab snapshot.
  if (m.data) {
    const logs = m.data.logs;
    m.data.logs = {};
    m.save($("#app").classList.contains("in"));
    m.data.logs = logs;
  }
  unsubscribe?.();
  pip?.close();
  voice.stop();
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted) location.reload();
});
$("#retry").onclick = () => void start();

/** The server's name, as Ir's: whatever is open is put away, the call goes on. */
function home() {
  dismiss();
  m.page = "";
  m.home = true;
  $("#app").classList.remove("in");
  view.draw();
}
function look(id: string) {
  m.page = "";
  m.home = false;
  m.view = id;
  if (phone.matches) $("#app").classList.add("in");
  view.draw();
  history.load(id);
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
  if (!allowedPage(m, page)) return;
  if (page === "cache") void refresh();
  dismiss();
  m.page = page;
  if (page === "members") void directory.refresh();
  if (page === "server") sounds.load();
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
      $("#app").classList.remove("in");
      syncSettingsNav(m);
      return;
    case "even":
      voice.audio.even();
      return view.draw();
    case "join-here":
      return void voice.join(m.view);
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
    case "pip":
      return void loadPip()
        .then((p) => p.toggle())
        .catch(fail);
    case "audio":
      return panels.devices(b);
    case "set":
      dismiss();
      m.page = m.page ? "" : can(m.user, "admin") ? "members" : "look";
      if (m.page) void refresh();
      if (m.page === "members" && !phone.matches) void directory.refresh();
      $("#app").classList.remove("in");
      view.draw();
      if (m.page && can(m.user, "admin"))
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
  if (d.pic) return enlarge(d.pic);
  if (d.to) return jump(d.to);
  if ("copy" in d) {
    return void copy(b.previousElementSibling!.textContent!, () => {
      b.innerHTML = icon("check", 14);
      window.setTimeout(() => (b.innerHTML = icon("copy", 14)), 1500);
    });
  }
  if (d.duck) {
    voice.audio.duckOne(d.duck);
    return view.draw();
  }
  if (b.id === "home") return home();
  if (b.id === "server-face" || "facePick" in d) return panels.server($("#server-face") ?? b);
  if (b.id === "sig") return panels.routes(b);
  if (b.id === "facts") return panels.facts(b);
  if (b.id === "add") return panels.add(b);
  if (d.page) return openPage(d.page);
  if (m.page === "cache") return cacheClick(b);
  if (m.page === "server" && sounds.click(b)) return;
  if (m.page === "members") return void directory.click(b);
  if (m.page === "update") {
    if (d.update === "engine" && !sure(b, "通话会中断，确认重启")) return;
    return updates.run(d.update ?? d.sw ?? "");
  }
  if (m.page) {
    if (d.sw === "cues") return panels.toggleCues();
    if (d.sw === "agent") return configure({ voice_agent_enabled: !m.settings.voice_agent_enabled });
    if (d.sw)
      return configure({ routes: m.settings.routes.map((r) => (r.id === d.sw ? { ...r, enabled: !r.enabled } : r)) });
    if (d.index) {
      const seg = b.closest<HTMLElement>("[data-seg]")?.dataset.seg;
      if (seg === "theme") {
        setTheme(themes[+d.index]);
        view.tracks.bind();
        view.draw();
        return;
      }
      if (seg === "pip") {
        const next = pipModes[+d.index];
        if (pip) pip.applyMode(next);
        else setPipMode(next);
        view.draw();
        return;
      }
      if (seg === "keep") {
        const hours = retentions[+d.index],
          had = m.settings.timeline_retention_hours ?? 0;
        // Kept for less long, what is older is gone.
        if (hours === had || (hours < had && !sure(b, "删去更早"))) return;
        return configure({ timeline_retention_hours: hours });
      }
      if (seg === "cap") return configure({ bitrate_cap_kbps: bitrates[+d.index] });
    }
    return;
  }
  if (d.jumpCall) {
    look(d.jumpCall);
    view.draw();
    return;
  }
  if (d.ch) {
    look(d.ch);
    // Straight in, its microphone off; a call going on is left only when asked.
    const ch = m.channel(d.ch)!;
    if (!m.room && (!ch.max_users || m.participants(d.ch).length < ch.max_users)) void voice.join(d.ch);
    return;
  }
  if (d.who) panels.member(b, m.member(d.who)!);
};
$("#app").onchange = (e) => {
  const input = e.target as HTMLInputElement;
  if (input.id !== "server-name") return;
  const server_name = input.value.trim();
  if (server_name) configure({ server_name });
  else input.value = m.settings.server_name || app;
};
$("#app").oncontextmenu = (e) => {
  const line = (e.target as HTMLElement).closest<HTMLElement>(".m");
  // Words chosen, or an address, keep the browser's own menu.
  if (line) {
    if (getSelection()?.toString() || (e.target as Element).closest("a")) return;
    e.preventDefault();
    return panels.message(line, e);
  }
  const duck = (e.target as HTMLElement).closest<HTMLElement>("[data-duck]");
  if (duck) {
    e.preventDefault();
    voice.audio.focusOne(duck.dataset.duck!);
    return view.draw();
  }
  const wave = (e.target as HTMLElement).closest(".lane");
  if (wave) e.preventDefault();
  const b = wave ? $("[data-who]", wave.parentElement!) : (e.target as HTMLElement).closest("button");
  if (!b) return;
  const { ch, cat, who } = b.dataset;
  if (ch || cat || who || b.classList.contains("talk")) e.preventDefault();
  if (ch || cat) panels.menu(b, m.channel((ch || cat)!)!, e);
  if (who) panels.member(b, m.member(who)!);
};
$("#room").onsubmit = (e) => {
  e.preventDefault();
  if ((e.target as HTMLElement).id === "enter") void voice.join(m.view);
};
// Safari lays its keyboard over the page: the page ends where the keyboard begins.
const seen = window.visualViewport;
seen?.addEventListener("resize", () => {
  const covered = seen.scale === 1 && innerHeight - seen.height > 120;
  $("#app").style.height = covered ? seen.height + "px" : "";
  if (covered) scrollTo(0, 0);
});

gestures({
  temporary: (on) => voice.temporary(on),
  muted: () => !!m.data && !!m.room && !m.me.mic,
  ptt: () => m.ptt && !!m.room,
  enter: (id) => void voice.join(id),
  move: (id, to) => voice.move(id, to),
  unlock: () => {
    if (m.data && (m.room || !m.page)) voice.audio.unlock();
  },
  openAudio: () => {
    if (!m.data || $("#pop")) return;
    const anchor =
      ($("#app").classList.contains("in")
        ? document.querySelector<HTMLElement>(".bar [data-do=audio]")
        : document.querySelector<HTMLElement>("#self")) ?? $("#me");
    panels.devices(anchor);
  },
});
boot(m, history, () => {
  if (m.data && m.page && allowedPage(m, m.page)) settings(m, voice.audio);
}, () => restart(false));

if (kept) {
  $("#app").inert = true;
  $("#app").classList.toggle("in", m.inside);
  $("#app").hidden = false;
  view.draw();
  view.messages(true);
}
login.start();
