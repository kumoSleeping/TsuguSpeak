# TsuguSpeak v1 技术规格与协作分工（SPEC）

> 定位：独立部署的现代 TeamSpeak 风格语音服务器（主节点：硅云香港 1C2G / 3 Mbps 出口），采用 **TS 交互骨架 + Ir 视觉皮肤 + Satori/Ir 风格协议**，Go 单二进制离线内嵌 `livekit-server`。
>
> **v1 范围裁定（kumo #100）：先做真实语音与完整交互，登录与 Ir OAuth 授权暂缓**——首版使用免登录昵称会话占位，保留清晰的身份扩展点供 Phase 2 接入 Ir 轻量身份授权（#78）。

---

## 1. Ir 设计规范、依赖注入、复用与小体积红线（#27 / #31 / #114）

完整对齐 Iridium 仓库的 `AGENTS.md` 与 `docs/前端设计规范.md` 工程理念：

1. **单路径与依赖注入（Dependency Injection）**：
   - 本地/远端、内嵌/外部媒体、免登录/未来 Ir 授权、语音 Agent 开关，**只允许在装配点（`cmd/tsuguspeak/main.go`）通过接口注入选型**，严禁在 HTTP/WS handler 中写 `if mode == ...` / `if enabled` 分支蔓延。
   - 核心注入接口（均为小接口，单测可直接注入内存/桩实现）：
     - `store.Store`：持久化频道树、设置、房间日志与会话（实现：`SQLiteStore`）。
     - `auth.Provider`：身份解析与会话建立（v1 注入 `NickProvider`；Phase 2 注入 `IrOAuthProvider`，不改业务 handler）。
     - `media.Backend`：房间 Token 签发、媒体地址解析与生命周期管理（实现：`EmbeddedLiveKit`、`ExternalLiveKit`、`DisabledMedia`）。
     - `agent.Provider`：语音 Agent 发现与拉入（v1 注入 `NullProvider`；后续注入 `LinkVoiceProvider`）。
   - **统一错误注册（`internal/fault`）**：所有业务错误注册为具名 `Kind`（如 `WrongPassword`、`ChannelFull`、`NotFound`、`Unauthorized`、`BadInput`），由统一出口映射 HTTP 状态码与 `{"error":"<code>","message":"..."}`；前端按 `error` 码分支，禁止靠猜 HTTP 状态码判断原因。
2. **复用理念**：
   - 新增路由、字段或函数前先看已有实现能否扩展，不造平行接口。
   - 后端直接沿用与 Iridium 相同的轻量纯 Go 依赖（Go 1.27，零 CGo）：**仅允许标准库 + `modernc.org/sqlite` + `github.com/coder/websocket`**。
   - **严禁** `import github.com/livekit/livekit-server` 或 `github.com/livekit/protocol`（避免拖入 Redis/Twirp/Prometheus/Docker 等重依赖）。LiveKit Access Token 用标准库手写 HS256 JWT（~50 行）。
   - 协议复用 Satori 资源形态（`guild.list`、`channel.*`）与 Ir `/v1/internal/*` 风格；头像算法与 Ir `pattern.tsx`（及 `design/index.html`）完全一致。
3. **小体积与前端设计规范**：
   - 前端 `web/package.json` 极简：仅引入 `livekit-client` + Vite + TypeScript（按需），禁止引入 React 之外/之内的重型 UI 组件库，保持与 `design/index.html` 同级的超轻量单页体积（`pnpm build` 输出 gzip 体积，严格控体积）。
   - 遵循 `Iridium/docs/前端设计规范.md` 核心约束：
     - **竖屏布局判定**：以视口尺寸判定（宽 `< 520px`，或宽 `< 768px` 且竖长），不以 `pointer: coarse` 决定布局结构；
     - **文案洁癖**：界面、提示、日志里**不用“人”字**（改用「成员」「全体成员」「全部」「自己」或直接写数字，例如 `5 / 8`、`2 项不记录`），并列项用留空代替 `·`；
     - **动画克制**：只做连续性过渡（如行位移动画与滚动锚定），不加装饰性闪烁；
   - 语言规范：文档用简短中文；代码、标识符、注释、commit 信息用英文。
4. **真单二进制（#29 / #31 方案 A）**：
   - 生产构建通过 `-tags embed_livekit` 将压缩版 `livekit-server`（`v1.14.1` `linux/amd64`，~20.1 MB `tar.gz`）通过 `go:embed` 打进 `tsuguspeak` 单二进制；运行时按版本与 SHA-256 校验解压到 `<data-dir>/bin/` 并作为子进程拉起与守护。
   - 开发构建（默认无 tag）不要求提前下载 20 MB 压缩包，支持 `--livekit-bin` 或 `--livekit-mode external|disabled`，确保 `go test ./...` 和本地开发秒编。
5. **3M 香港出口保护**：
   - 后端签发的 LiveKit JWT **强制仅允许音频源**（`canPublishSources: ["microphone"]`，禁摄像头/屏幕共享）。
   - 全局默认码率上限 `bitrate_cap_kbps = 32`（Opus 单声道 + `dtx: true` + `red: false`），单流线速约 45–52 kbps，支持 12–15 位成员在线、3 位同时发言。
6. **不修改 Iridium 主线代码**，且禁止 `git stash`。本阶段所有改动严格限定在 `/home/iridium/kumo/TsuguSpeak` 内。

---

## 2. 仓库目录与严格文件归属（防冲突）

```text
/home/iridium/kumo/TsuguSpeak/
├── SPEC.md                        # 本规格（Yoshimi 维护）
├── .gitignore                     # Yoshimi 维护
├── design/                        # Rio 前端视觉原型（只读参考，禁止 Codex 修改）
│   ├── index.html                 # 视觉与交互唯一基准
│   └── login.html                 # Phase 2 登录页参考
├── go.mod / go.sum                # 【Backend Codex 负责】
├── Makefile                       # 【Backend Codex 负责】
├── scripts/
│   └── fetch-livekit.sh           # 【Backend Codex 负责】拉取并校验 livekit-server tar.gz
├── cmd/tsuguspeak/
│   └── main.go                    # 【Backend Codex 负责】CLI 入口、配置、优雅退出
├── internal/
│   ├── fault/                     # 【Backend Codex 负责】统一错误 Kind 注册与 HTTP 映射
│   ├── access/                    # 【Backend Codex 负责】单点判权入口（access.Check）与防爆破限速
│   ├── config/                    # 【Backend Codex 负责】配置与环境变量
│   ├── auth/                      # 【Backend Codex 负责】auth.Provider 接口 + v1 NickProvider
│   ├── store/                     # 【Backend Codex 负责】store.Store 接口 + SQLiteStore 迁移与默认种子
│   ├── media/                     # 【Backend Codex 负责】media.Backend 接口 + HS256 JWT + Embedded/External/Disabled LiveKit + 主动踢人对账
│   ├── agent/                     # 【Backend Codex 负责】agent.Provider 接口 + v1 NullProvider（预留语音 Agent 注入）
│   ├── hub/                       # 【Backend Codex 负责】实时麦位/在线状态、WS 广播、RTT 心跳
│   └── api/                       # 【Backend Codex 负责】HTTP/Satori/Voice/Ir-APP 路由（纯接口依赖注入，无模式分支）
└── web/
    ├── embed.go                   # 【共享契约，Backend 建占位后不动】//go:embed all:dist
    ├── dist/.gitkeep              # 占位，确保未 build 前端时 go build 也能通过
    ├── package.json               # 【Frontend Codex 负责】
    ├── vite.config.ts             # 【Frontend Codex 负责】输出到 web/dist
    ├── index.html                 # 【Frontend Codex 负责】
    └── src/                       # 【Frontend Codex 负责】TS/CSS/LiveKit 音频/声轨/UI
```

**并行边界约定**：
- **Backend Codex** 只改：`go.mod`、`go.sum`、`Makefile`、`scripts/`、`cmd/`、`internal/`、`web/embed.go`（初始占位）、`web/dist/.gitkeep`。
- **Frontend Codex** 只改：`web/package.json`、`web/pnpm-lock.yaml`、`web/tsconfig.json`、`web/vite.config.ts`、`web/index.html`、`web/src/`（以及构建生成的 `web/dist/`，不提交到 git）。
- **Ikuma（Voice Agent Codex）**：独立验证 StarFX Codex 原生实时语音连通性，不碰上述业务目录。
- **Rio**：视觉基准参考与验收；`design/` 目录对 Codex 只读。

---

## 3. 核心数据模型（与 `design/index.html` 对齐）

### 3.1 频道与分类（Satori `channel` 资源风格）
- `type = 2`：分类（Category），例如「开黑」「干活」「其他」；顶层无名分类允许 `parent_id = ""`。
- `type = 3`：语音频道（Voice），挂在分类下（`parent_id` 为分类 ID，或 `""` 表示顶层）。

```json
{
  "id": "one",
  "guild_id": "default",
  "parent_id": "play",
  "name": "一队",
  "type": 3,
  "position": 10,
  "max_users": 8,
  "bitrate_kbps": 40,
  "route_id": "hk",
  "locked": false,
  "afk": false,
  "desc": "五排优先，缺人从大厅拉",
  "voice_trail": {
    "on": true,
    "except": ["u_lizi"]
  }
}
```

- `voice_trail.on`（`bool`）：频道默认是否记录声轨（含新加入者）。
- `voice_trail.except`（`[]string`）：例外用户 ID 列表。实际是否记录某人：`effective = on != contains(except, user_id)`。
- 密码仅由服务端/管理成员设置，采用 Go 标准库 `crypto/pbkdf2`（SHA-256、600000 次、16 字节随机盐、常数时间比对，零新增依赖），绝不返回前端，**管理成员也看不到原密码**（#141）；前端只看到 `locked: boolean`。
- **管理成员免密自由进锁房**（#141）；仅非管理层级进入锁定频道需输入密码。防爆破照 Ir 规范：**先查次数再算哈希**（避免 1 核被 PBKDF2 打满），同客户端（IPv6 按 `/64`）及同成员 10 分钟内错 20 次返回 `429 too_many` 并封 10 分钟；输对后记录 `(channel_id, user_id, pass_ver)`，换密码（`pass_ver++`）前不再重复询问。

### 3.2 成员与麦位状态（Presence）
```json
{
  "id": "u_a1b2c3d4",
  "name": "kumo",
  "seed": "u_a1b2c3d4",
  "channel_id": "one",
  "mic": true,
  "snd": true,
  "temp": false,
  "away": false,
  "ms": 38,
  "route_id": "hk",
  "role": "admin"
}
```
- `channel_id == ""` 表示在线但未进入任何语音频道。
- 头像采用与 `design/index.html`（及 Ir `pattern.tsx`）一致的 FNV-1a 5×5 对称像素图，种子为 `seed`。

### 3.3 房间日志与聊天（Room Log）
```json
{
  "id": 101,
  "channel_id": "one",
  "kind": "chat",
  "user_id": "u_a1b2c3d4",
  "user_name": "kumo",
  "text": "那就定香港，人齐了开",
  "meta": {},
  "created_at": 1798448400
}
```
- `kind` 取值：`"chat"`（房间文字聊天）、`"join"`、`"leave"`、`"move"`、`"trail"`（例如 `kumo 关闭了 栗子 的声轨记录`）。
- 连续同一人对同一目标切换声轨记录时，按 `design/index.html` 习惯可合并/抵消或保留清晰记录。

### 3.4 线路（Routes）与服务器设置
```json
{
  "bitrate_cap_kbps": 32,
  "default_route_id": "hk",
  "routes": [
    {"id": "hk", "name": "香港直连", "livekit_url": "", "enabled": true},
    {"id": "sf", "name": "经 starfx 中继", "livekit_url": "", "enabled": false}
  ],
  "voice_agent_enabled": false
}
```
- 当 `route.livekit_url == ""` 时，后端自动按当前请求的 Host/Scheme 推导默认 `ws(s)://<host>/livekit`（同域反代）或配置的 `--public-livekit-url`。

### 3.5 默认种子数据（首次空库初始化）
首次启动自动写入默认群组 `default`（名称 `TsuguSpeak`）和默认频道树（与 `design/index.html` 对应，便于开箱即用）：
- 顶层语音频道：`大厅`（`max_users: 30, bitrate_kbps: 32`）
- 分类 `开黑`：`一队`（`max_users: 8`）、`二队`（`max_users: 8`）
- 分类 `干活`：`TsuguSpeak 联调`（`max_users: 12`）、`自习室`（`max_users: 12`）
- 分类 `其他`：`挂机`（`max_users: 30, afk: true`）

---

## 4. 前后端 API 与 WebSocket 契约

所有 JSON POST 接口统一使用 `Content-Type: application/json`，错误返回 `{"error": "code", "message": "可读说明"}` 与对应 HTTP 状态码。

### 4.1 桌面壳兼容契约（仅样式与嵌入容器，不做 Ir 业务直连，#287）
1. `GET /_ir/health` -> `200 {"ok": true}`
2. `GET /v1/internal/face` -> 暂无独立图标时返 `404`（不返 JSON）
3. `GET /v1/internal/me` -> 已建会话返回当前用户信息（`200`），否则 `401`
4. `GET /v1/internal/serverlinks` -> `200 []`
5. 前端启动时若存在 `window._wails?.Invoke`，主动上报 `painted` 握手，防止桌面容器白屏等待。

### 4.2 独立身份与未来 Bot 接入边界（#235 / #287 / #291）
- **完全独立产品**：彻底移除对 Ir 的直接联动（不接 Ir 群组同步，不复用 Ir 账号登录）；仅完整沿用 Ir 的视觉风格、组件、动效、依赖注入与小体积理念。
- **未来 Agent 联动（#291）**：由外部 AI / Ir 侧未来新增出口，以类似 Bot 的标准接口连入 TsuguSpeak，不侵入 TsuguSpeak 业务主干。
- `POST /v1/internal/session`
  - 请求：`{"name": "kumo"}`（可重复调用修改昵称）
  - 响应：`200 {"user": {id, name, seed, role, admin, all, gagged}}`，同时下发 `Set-Cookie: tsuguspeak_sid=<token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`。
  - **严禁「首位进来的自动成为管理员」**（#156 安全修正，防公网被陌生人抢占管理员）：默认普通成员（`admin: false, all: true`），仅持有显式 `--admin-token`（后续为本机 `tsuguspeak master` 或独立管理员机制）才授予管理权限；所有判权必须收口到单一 `internal/access` 函数（参考 `design/权限.md`）。
- `POST /v1/internal/session.logout` -> 清除 Cookie。

### 4.3 Satori 风格频道树接口
- `POST /v1/guild.list` -> `{"data": [{"id": "default", "name": "TsuguSpeak"}]}`
- `POST /v1/channel.list` -> 请求 `{"guild_id": "default"}`，返回 `{"data": [Channel...]}`（按 `position` 排序）。
- `POST /v1/channel.create` -> 请求 `{"guild_id": "default", "data": {name, type, parent_id?, max_users?, bitrate_kbps?, password?, desc?, afk?}}`，返回创建的 `Channel`。
- `POST /v1/channel.update` -> 请求 `{"channel_id": "...", "data": {name?, parent_id?, position?, max_users?, bitrate_kbps?, password?, clear_password?, desc?}}`，返回更新后的 `Channel`。
- `POST /v1/channel.delete` -> 请求 `{"channel_id": "..."}`（若频道内有人，先将其移至大厅或移出频道），返回 `{"ok": true}`。

### 4.4 语音内部接口（`/v1/internal/voice.*`）
- `POST /v1/internal/voice.state` -> 返回完整初始快照：
  `{"me": User, "channels": [Channel], "members": [Presence], "settings": Settings, "logs": {"<channel_id>": [RoomLog]}}`
- `POST /v1/internal/voice.join`
  - 请求：`{"channel_id": "one", "password": "", "route_id": "hk"}`
  - 校验：人数上限、密码（错误返回 `403 {"error": "wrong_password"}`）。
  - 行为：若用户原在别的频道，先记 `move` 事件并移出；签发**短期（1 分钟）** LiveKit HS256 JWT（room = `ch_<channel_id>`，identity = `user.id`，name = `user.name`，仅允许 `microphone` 发布）。
  - **踢出/收回权限主动对账（#156 安全修正）**：自建 LiveKit 不会因停发令牌而作废旧令牌；踢出/移出/禁言时必须用纯 Go HTTP POST JSON 调用 LiveKit `RemoveParticipant` / `UpdateParticipant`（HS256 `roomAdmin: true`，零新增依赖），并配合 30 秒定时对账循环与 webhook 回调防旧令牌回连。
  - 响应：`{"livekit_url": "ws://...", "token": "<jwt>", "room_name": "ch_one", "effective_kbps": 32, "channel": Channel}`
- `POST /v1/internal/voice.token.refresh` -> 仅当前已在房成员可刷新短期 JWT，防被踢后长期复用旧 Token。
- `POST /v1/internal/voice.leave` -> 离开当前语音频道并广播。
- `POST /v1/internal/voice.move` -> 请求 `{"user_id": "...", "target_channel_id": "..."}`（供拖拽换房），更新服务端归属并通过 WS 向目标用户推 `force.move` 指令让其平滑切换到新 LiveKit 房间。
- `POST /v1/internal/voice.mute` -> 请求 `{"mic": true, "snd": true, "temp": false}`，同步并广播闭麦/闭耳/临时开麦状态。
- `POST /v1/internal/voice.trail.set` -> 请求 `{"channel_id": "one", "on": true}` 或 `{"channel_id": "one", "toggle_user_id": "u_xxx"}`，更新 `voice_trail`、写入 `kind: "trail"` 房间日志并广播。
- `POST /v1/internal/voice.chat.send` -> 请求 `{"channel_id": "one", "text": "..."}`（限制 1–1000 字符），入库（单频道保留最近 200 条）并广播。
- `POST /v1/internal/voice.settings.get` / `POST /v1/internal/voice.settings.update` -> 读写服务器设置（`bitrate_cap_kbps`、线路启用、实验开关等）。

### 4.5 实时状态流（WebSocket）
- `GET /v1/internal/voice.ws`（携带同源 Cookie 鉴权）。
- 客户端上行：
  - `{"op": "ping", "ts": 1798448400123}` -> 服务端立即回 `{"op": "pong", "ts": 1798448400123}`，客户端每 5 秒上报一次 `{"op": "rtt", "ms": 38}`。
- 服务端下行事件信封：`{"op": "<event>", "data": ...}`：
  - `snapshot`：刚连上时推送全量 `voice.state` 快照。
  - `channels.updated`：频道树变化（全量最新频道列表）。
  - `presence.updated`：全量或单人麦位状态变更。
  - `log.appended`：新增一条房间日志/聊天。
  - `force.move`：`{"channel_id": "...", "by_name": "..."}`，通知该客户端调用 `voice.join` 切换房间。
  - `settings.updated`：服务器设置变更。
- 断线清理：WS 断开后保留 10 秒宽限期（支持刷新/闪断无感重连），超时自动执行 `voice.leave` 释放麦位。

---

## 5. 前端实现要求（严格忠于 `design/index.html`）

1. **视觉与交互 1:1 继承 `design/index.html`**：
   - 完整保留浅色/深色主题变量、左侧 TS 频道树（人直接挂频道下、分类折叠露头像、双击进房、拖人换房、右键频道改名/新建/删除）、右侧「声轨 + 可拖动上下分栏线 + 房间聊天/日志」。
   - 保留 `#64` 与 `#66` 全部确认细节：头像右下角红麦标 + 红色静音字样、精简音量标（小喇叭+数字，100% 不显示）、独立于输入框右侧的麦克风键（单击开/闭麦，闭麦状态长按 ≥200ms 变绿临时开麦，松手或窗口失焦自动闭麦）、右上角胶囊点开按人勾选声轨记录与总开关。
   - 按 `#902` 移动端与电脑端统一采用**上下分栏同屏布局**（上方声轨、中间可拖分界线、下方聊天流与输入框，顶栏控制声音与离开，输入框旁保留麦克风键，不再拆成通话页与聊天页切换）。
   - 保留服务器设置弹窗（三/四标签页：Ir 联动占位、语音与带宽真实接后端、语音 Agent 实验开关占位）。
2. **首次进入免登录处理（#100）**：
   - 若 `GET /v1/internal/me` 返回 `401`，直接弹一个极简卡片「输入昵称进入语音频道」（无登录页、无密码），提交 `POST /v1/internal/session` 后直接进入主界面；之后刷新自动恢复会话。
3. **真实 LiveKit 音频管线**：
   - 使用 `livekit-client` 连接到 `voice.join` 返回的 `livekit_url` 与 `token`。
   - 音频发布默认开启浏览器 `echoCancellation`、`noiseSuppression`、`autoGainControl`，按后端下发的 `effective_kbps`（默认 32 kbps）配置 Opus `maxBitrate`、`dtx: true`、`red: false`。
   - 远端每名参与者的音频通过 Web Audio `GainNode` 播放，支持 **0–200% 逐人独立音量调节** 与 **单人屏蔽（Hush）** 与 **全局闭耳（Deafen）**。
   - 使用 `AnalyserNode` 实时采样本端和远端音频电平，驱动**真实声轨波形绘制**（受频道 `voice_trail` 开关约束：取消勾选时清除其波形并停止绘制，但头像绿环照常实时指示说话）。
   - 支持本地音频输入/输出设备切换、软件噪声门限（Gate）与快捷键（`M` 开闭麦、`D` 闭耳）。
   - 若在开发/无 LiveKit 环境或浏览器无麦克风权限时，给出清晰非阻断提示，频道树/聊天/状态同步仍可正常测试。

---

## 6. 后端内嵌 LiveKit 与单二进制运行方式

- 启动命令示例：
  ```bash
  ./tsuguspeak \
    --listen :8090 \
    --data-dir ./data \
    --livekit-mode embedded \
    --livekit-port 7880 \
    --livekit-rtc-tcp 7881 \
    --livekit-rtc-udp 7882 \
    --public-livekit-url wss://voice.example.com/livekit
  ```
- `--livekit-mode` 支持三种模式：
  - `embedded`（生产默认）：从 `go:embed` 解压 `livekit-server`（若无 `-tags embed_livekit` 则报错提示或回退到 `--livekit-bin`），自动生成 `<data-dir>/livekit.yaml` 与随机持久化 `api_key/api_secret`，托管子进程。
  - `external`：连接外部已运行的 `livekit-server`（通过 `--livekit-url` / `--livekit-key` / `--livekit-secret`）。
  - `disabled`：仅跑信令/频道树/聊天（方便 CI 与无媒体联调）。
- 反代友好：后端内置 `/livekit` WebSocket 反向代理到 `127.0.0.1:<livekit-port>`，部署时只需 Caddy 反代一个 443 端口给 `tsuguspeak` 即可同时承载网页、API、WS 和 LiveKit 信令（媒体 UDP 7882 / TCP 7881 直连 LiveKit）。

---

## 7. 验收标准（v1 阶段一）

1. **后端验收**：`go test -race ./...` 全绿，覆盖 SQLite 持久化、频道 CRUD、密码房、人数上限、`voice_trail` 规则与日志、JWT 禁视频校验、WS 广播与断线清理、LiveKit 配置生成。
2. **前端验收**：`pnpm build` 零错误产物嵌入 `tsuguspeak` 二进制；单二进制启动后，无头浏览器验证建会话、双击进房、房间聊天、可拖分栏、单击/长按开闭麦、声轨开关与日志、移动端通话/聊天切换，控制台零报错。
3. **端到端联调**：真机两浏览器同时进同一频道，能真实听到彼此语音、声轨随真实说话跳动、逐人调音量/闭麦生效、拖拽换房平滑切换 LiveKit 房间。
4. **香港部署验收**：单二进制部署到公网 VPS + Caddy HTTPS + `tc` 3M 语音优先 QoS，实测跨境多人真实通话。

## 8. 音声包

一个文件夹或 zip，格式参照 Ir 装扮包：一个 `pack.json`，加上按用途命名的声音。放几个就换几个，没放的用内置。

```
wood/
  pack.json      { "name": "木鱼" }
  mic_on.ogg
  mention.mp3
```

- `name` 必填，最多 16 字。文件名就是用途，扩展名 `ogg`、`mp3`、`wav`、`webm`。
- 用途：`mic_on` 开麦、`mic_off` 闭麦、`snd_on` 开听声、`snd_off` 关听声、`self_join` 进入、`self_leave` 离开、`peer_join` 成员进入、`peer_leave` 成员离开、`ptt_on` 按下说话、`ptt_off` 松开说话、`mention` 提及。
- 位置：`<data-dir>/sounds/packs/<id>/`，`<id>` 为小写字母、数字、`-`，最多 32 位。直接放进去，打开设置的服务器页即出现。
- 导入：设置的服务器页，由管理员导入 zip。浏览器先把每个声音去掉首尾静音、裁到 3 秒、压成 Opus，再上传。直接放进文件夹的不压缩。
- 上限：整包 2 MB，单个 300 KB。文件名不对、过大或内容不符的只跳过那一个，并说明原因。

| 接口 | |
|---|---|
| `GET /v1/internal/sounds` | 全部音声包，管理员 |
| `PUT` / `DELETE /v1/internal/sounds/{id}` | 导入（正文是 zip）、删除，管理员 |
| `POST /v1/internal/sounds.use {id}` | 选用，空为内置，管理员 |
| `GET /v1/internal/sounds/{id}/{file}?v=` | 一个声音，登录即可，长期缓存 |
