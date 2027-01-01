export interface User {
  id: string;
  name: string;
  seed: string;
  avatar?: string;
  role?: "admin" | "member";
  admin?: boolean;
  master?: boolean;
  all?: boolean;
  channels?: string[];
  gagged?: boolean;
}

export function can(user: User, action: "admin" | "member" | "see" | "talk", channel?: string) {
  const admin = user.master || (user.admin ?? user.role === "admin");
  if (action === "admin") return admin;
  if (action === "talk") return !user.gagged;
  if (admin || (user.all ?? true)) return true;
  return action === "see" && !!channel && !!user.channels?.includes(channel);
}

export interface LoginRequest {
  id: string;
  name: string;
  ip: string;
  device: string;
  status: "pending" | "approved" | "rejected" | "expired";
  created_at: number;
  expires_at: number;
}

export interface Requests {
  open: boolean;
  requests: LoginRequest[];
}

export interface Account extends User {
  sessions: { id: string; device: string; created_at: number; last_seen: number; current: boolean }[];
}

export interface Controls {
  mic: boolean;
  snd: boolean;
  temp: boolean;
}

export interface Member extends User, Controls {
  channel_id: string;
  away: boolean;
  reconnecting?: boolean;
  route_id: string;
  ms: number;
}

export interface Channel {
  id: string;
  guild_id: string;
  parent_id: string;
  name: string;
  type: 2 | 3;
  position: number;
  max_users: number;
  bitrate_kbps: number;
  desc: string;
  avatar?: string;
  route_id: string;
  locked: boolean;
  afk: boolean;
  voice_trail: { on: boolean; except: string[] };
}

export function records(channel: Channel, id: string) {
  const { on, except } = channel.voice_trail;
  return on !== (except ?? []).includes(id);
}

export interface Log {
  id: number;
  channel_id: string;
  user_id: string;
  user_name: string;
  kind: "chat" | "join" | "leave" | "move" | "trail";
  text: string;
  meta: Record<string, unknown>;
  user_avatar?: string;
  image_url?: string;
  image_width?: number;
  image_height?: number;
  reply_to?: number;
  created_at: number;
}

export interface Settings {
  bitrate_cap_kbps: number;
  default_route_id: string;
  routes: { id: string; name: string; enabled: boolean; livekit_url: string }[];
  voice_agent_enabled: boolean;
  server_name?: string;
  face?: string;
  sound_pack?: string;
  sounds?: Record<string, string>;
  /** How long the voices' tracks stay on the server; 0: only on the pages in the call. */
  timeline_retention_hours?: number;
}

/** The loudest of each bar, 0–255 in base64, by who spoke; next: there are more of them. */
export interface TimelinePage {
  from: number;
  to: number;
  bins: number;
  tracks: Record<string, string>;
  next?: string;
}

/** Sounds the server has for what the page says by ear; files: their addresses, by what they are for. */
export interface SoundPack {
  id: string;
  name: string;
  files: Record<string, string>;
}

export interface UpdateState {
  current: string;
  build_id: string;
  latest?: string;
  notes?: string;
  available: boolean;
  source: boolean;
  beta: boolean;
  size?: number;
  got?: number;
  checkedAt?: number;
  phase: "idle" | "checking" | "downloading" | "restarting" | "failed";
  error?: string;
  engine_restart_pending: boolean;
}

export interface Snapshot {
  build_id: string;
  me: User;
  channels: Channel[];
  members: Member[];
  settings: Settings;
  logs: Record<string, Log[]>;
  /** The call one is in is on no other device that is still connected. */
  call_free?: boolean;
}

export interface Ticket {
  channel: Channel;
  effective_kbps: number;
  room_name: string;
  livekit_url: string;
  token: string;
}

type Event =
  | { op: "snapshot"; data: Snapshot }
  | { op: "auth.request.added" | "auth.request.updated"; data: LoginRequest }
  | { op: "auth.gate.updated"; data: { open: boolean } }
  | { op: "auth.members.updated" }
  | { op: "auth.user.updated"; data: User }
  | { op: "channels.updated"; data: Channel[] }
  | { op: "presence.updated"; data: Member[] | Member }
  | { op: "log.appended"; data: Log }
  | { op: "log.deleted"; data: { channel_id: string; id: number } }
  | { op: "force.move"; data: { channel_id: string; by_name: string } }
  | { op: "update.changed"; data: UpdateState }
  | { op: "settings.updated"; data: Settings }
  | { op: "pong"; ts: number };

export class Fault extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const request = <T>(path: string, data?: object, timeout?: number) =>
  call<T>(
    path,
    data && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) },
    timeout,
  );
/** A picture sent as it is; none: the one there is taken away. */
const picture = <T>(path: string, body?: Blob, method = body ? "PUT" : "DELETE") =>
  call<T>("internal/" + path, { method, body, headers: body && { "Content-Type": body.type } }, 60_000);

/** How far the server's clock is ahead of this one, in ms: nothing while the two may agree. */
export const clock = { ahead: 0 };
let slow = -Infinity,
  fast = Infinity;
// The server says its time in whole seconds: every answer narrows down where its clock can be.
function tell(date: string | null, asked: number) {
  const at = Date.parse(date ?? "");
  if (!at) return;
  const low = at - Date.now(),
    high = at + 1000 - asked;
  [slow, fast] = low > fast || high < slow ? [low, high] : [Math.max(slow, low), Math.min(fast, high)];
  clock.ahead = Math.round(Math.max(slow, Math.min(0, fast)));
}

async function call<T>(path: string, init?: RequestInit, timeout = 12000): Promise<T> {
  const asked = Date.now();
  const response = await fetch("/v1/" + path, { signal: AbortSignal.timeout(timeout), ...init });
  tell(response.headers.get("Date"), asked);
  const result = await response.json();
  if (!response.ok || (result.error && result.message)) throw new Fault(result.error, result.message);
  return result;
}

type Edit = Partial<
  Pick<Channel, "name" | "parent_id" | "max_users" | "bitrate_kbps" | "position" | "desc" | "afk">
> & { password?: string; clear_password?: boolean };

const voice = <T = void>(name: string, body: object = {}) => request<T>("internal/voice." + name, body);
export const api = {
  updateState: () => request<UpdateState>("internal/update"),
  checkUpdate: (beta?: boolean) => request<UpdateState>("internal/update/check", { beta }, 35_000),
  installUpdate: () => request<UpdateState>("internal/update", { force: false }, 11 * 60_000),
  restartMedia: () => request<UpdateState>("internal/media.restart", {}, 35_000),
  apply: (name: string, verifier: string) =>
    request<Pick<LoginRequest, "id" | "name" | "status" | "expires_at">>("internal/auth.apply", { name, verifier }),
  poll: (id: string, secret: string) =>
    request<{ status: LoginRequest["status"]; user?: User }>("internal/auth.poll", { id, secret }),
  claim: (token: string, name: string) => request<{ user: User }>("internal/auth.claim", { token, name }),
  link: (token: string) => request<{ id: string; name: string; avatar: string }>("internal/auth.link", { token }),
  redeem: (token: string, name: string) => request<{ user: User }>("internal/auth.redeem", { token, name }),
  login: (name: string, password: string) => request<{ user: User }>("internal/auth.login", { name, password }),
  issue: (who: { user_id: string } | { invite: true }) =>
    request<{ token: string; expires_at: number }>("internal/auth.link.issue", who),
  hasPassword: () => request<{ set: boolean }>("internal/auth.password"),
  password: (password: string) => request("internal/auth.password", { password }),
  requests: () => request<Requests>("internal/auth.requests"),
  approve: (id: string, allow: boolean, user_id?: string) => request("internal/auth.approve", { id, allow, user_id }),
  gate: (open: boolean) => request("internal/auth.gate", { open }),
  members: () => request<{ members: Account[] }>("internal/members"),
  role: (user_id: string, admin: boolean) => request("internal/members.role", { user_id, admin }),
  revoke: (user_id: string, session_id: string) => request("internal/members.revoke", { user_id, session_id }),
  me: () => request<User>("internal/me"),
  rename: (name: string) => request<{ user: User }>("internal/me.update", { name }),
  avatar: (image?: Blob) => picture<{ user: User }>("me.avatar", image),
  face: (image?: Blob) => picture<{ face: string }>("face", image),
  channelFace: (id: string, image?: Blob) => picture<Channel>(`channels/${encodeURIComponent(id)}/avatar`, image),
  logout: () => request("internal/session.logout", {}),
  guilds: () => request<{ data: { id: string; name: string }[] }>("guild.list", {}),
  channels: (guild_id: string) => request<{ data: Channel[] }>("channel.list", { guild_id }),
  create: (guild_id: string, data: Edit & { type: 2 | 3; name: string }) =>
    request<Channel>("channel.create", { guild_id, data }),
  update: (channel_id: string, data: Edit) => request<Channel>("channel.update", { channel_id, data }),
  delete: (channel_id: string) => request("channel.delete", { channel_id }),
  logs: (channel_id: string) => voice<{ channel_id: string; logs: Log[] }>("logs", { channel_id }),
  join: (channel_id: string, password: string, route_id: string) =>
    voice<Ticket>("join", { channel_id, password, route_id }),
  refresh: (channel_id: string) => voice<Ticket>("token.refresh", { channel_id }),
  leave: () => voice("leave"),
  kick: (user_id: string) => voice("kick", { user_id }),
  gag: (user_id: string, gagged: boolean) => voice("gag", { user_id, gagged }),
  move: (user_id: string, target_channel_id: string) => voice("move", { user_id, target_channel_id }),
  mute: ({ mic, snd, temp }: Controls) => voice("mute", { mic, snd, temp }),
  trail: (channel_id: string, change: { on: boolean } | { toggle_user_id: string }) =>
    voice("trail.set", { channel_id, ...change }),
  timeline: (channel_id: string, from: number, to: number, bins: number, cursor = "") =>
    request<TimelinePage>(
      "internal/voice.timeline?" +
        new URLSearchParams({ channel_id, from: `${from}`, to: `${to}`, bins: `${bins}`, ...(cursor && { cursor }) }),
    ),
  report: (channel_id: string, from: number, peaks: string) => voice("timeline", { channel_id, from, peaks }),
  chat: (channel_id: string, message: { text: string; image_url?: string; reply_to?: number }) =>
    voice<Log>("chat.send", { channel_id, ...message }),
  withdraw: (channel_id: string, id: number) => voice("chat.delete", { channel_id, id }),
  upload: (channel_id: string, image: Blob) =>
    picture<{ url: string }>("voice.upload?channel_id=" + encodeURIComponent(channel_id), image, "POST"),
  settings: () => voice<Settings>("settings.get"),
  sounds: () => request<{ packs: SoundPack[]; dir: string }>("internal/sounds"),
  useSounds: (id: string) => request<Settings>("internal/sounds.use", { id }),
  putSounds: (id: string, body?: Blob) =>
    call<{ pack: SoundPack; ignored: { file: string; reason: string }[] }>(
      "internal/sounds/" + encodeURIComponent(id),
      { method: body ? "PUT" : "DELETE", body, headers: body && { "Content-Type": "application/zip" } },
      100_000,
    ),
  configure: (settings: Partial<Settings>) => voice<Settings>("settings.update", settings),
};

export function subscribe(
  receive: (event: Exclude<Event, { op: "pong" }>) => void,
  status: (ms: number | null) => void,
  verify: () => Promise<void>,
) {
  let ws: WebSocket,
    retry = 0,
    timer = 0,
    heartbeat = 0,
    closed = false,
    reconnecting = false,
    pending = 0,
    sentAt = 0,
    lastTick = Date.now();
  const pongTimeoutMs = 20_000;
  function sendPing(force = false) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (!force && pending) return;
    pending = sentAt = now;
    ws.send(JSON.stringify({ op: "ping", ts: pending }));
  }
  function connect() {
    clearTimeout(timer);
    timer = 0;
    const url = new URL("/v1/internal/voice.ws", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(url);
    pending = 0;
    sentAt = 0;
    lastTick = Date.now();
    function ping() {
      if (ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      // Background tabs throttle intervals; waking up late must not tear down a healthy socket.
      const wokeLate = now - lastTick > 12_000;
      lastTick = now;
      if (pending) {
        if (!document.hidden && !wokeLate && now - sentAt > pongTimeoutMs) return ws.close();
        if (wokeLate && !document.hidden) sendPing(true);
        return;
      }
      sendPing();
    }
    ws.onopen = () => {
      reconnecting = false;
      sendPing(true);
      heartbeat = window.setInterval(ping, 5000);
    };
    ws.onmessage = (e) => {
      if (closed) return;
      const event: Event = JSON.parse(e.data);
      if (event.op === "pong") {
        if (pending && event.ts !== pending) return;
        const ms = Math.max(0, Date.now() - event.ts);
        pending = 0;
        status(ms);
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: "rtt", ms }));
      } else {
        if (event.op === "snapshot") retry = 0;
        receive(event);
      }
    };
    ws.onclose = () => {
      clearInterval(heartbeat);
      if (closed) return;
      status(null);
      timer = window.setTimeout(
        async () => {
          timer = 0;
          await verify();
          if (!closed && ws.readyState === WebSocket.CLOSED) connect();
        },
        Math.min(5000, 400 * 2 ** retry++),
      );
    };
  }
  function wake() {
    if (closed || document.hidden) return;
    lastTick = Date.now();
    if (ws.readyState === WebSocket.OPEN) {
      sendPing(true);
      return;
    }
    if (ws.readyState === WebSocket.CLOSED && !reconnecting) {
      reconnecting = true;
      clearTimeout(timer);
      timer = 0;
      retry = 0;
      void verify().finally(() => {
        reconnecting = false;
        if (!closed && ws.readyState === WebSocket.CLOSED) connect();
      });
    }
  }
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);
  window.addEventListener("pageshow", wake);
  connect();
  return () => {
    closed = true;
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("online", wake);
    window.removeEventListener("pageshow", wake);
    clearInterval(heartbeat);
    clearTimeout(timer);
    ws.close();
  };
}
