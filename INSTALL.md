# 安装与配置指南

## 前置条件

- Node.js 18+
- 飞书应用已启用机器人与事件订阅
- 所需 Agent 已可用
  - 使用 Codex 时，需要本机可执行 `codex`
  - 使用 Claude 时，需要本机可执行 `claude`
  - 使用 AGY 时，需要本机可执行 `agy`（Antigravity CLI）并已完成 Google 账号登录

## 安装步骤

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境变量

复制模板：

```bash
cp .env.example .env
```

编辑 `.env`：

```env
FEISHU_APP_ID=cli_xxxxxxxxxx
FEISHU_APP_SECRET=xxxxxxxxxxxxxx
FEISHU_ALLOWED_OPEN_IDS=ou_xxxxxxxxxx
AGENT_PROVIDER=codex
AGENT_WORK_ROOT=C:\work
SINGLE_INSTANCE_PORT=8652
NODE_ENV=development
LOG_LEVEL=info
```

说明：

- 消息处理超时策略使用内置默认值，不通过环境变量开放配置。
- 单连接启动锁的重试时长和重试间隔使用内置默认值，不通过环境变量开放配置。

### 3. 飞书开放平台配置

访问 [飞书开放平台](https://open.feishu.cn)。

#### 3.1 启用机器人

- 进入应用管理
- 启用机器人能力

#### 3.2 配置事件订阅

- 进入“事件与回调”
- 选择“使用长连接接收事件回调”（WebSocket 模式）
- 订阅 `im.message.receive_v1`

#### 3.3 配置权限

至少需要以下权限：

- `im:message`
- `im:message:send_as_bot`

#### 3.4 发布应用

- 发布应用
- 确保应用在目标企业内可用

#### 3.5 将机器人加入群聊

- 创建群聊并将机器人加入目标群

## 启动方式

### 开发模式

```bash
npm run dev
```

### 生产模式

```bash
npm run build
npm start
```

### 独立开发环境与飞书 E2E

每个飞书应用（`FEISHU_APP_ID`）同时只允许一条活跃长连接。推荐使用独立系统环境隔离开发态与生产态（例如在 WSL 2 原生文件系统目录运行开发 Bot，并在 `/etc/wsl.conf` 设置 `[interop] appendWindowsPath=false` 防止穿透宿主机工具链），一个环境只维护一套 `.env`、一套默认 `lark-cli` 和一个独立 Bot。

真实飞书收发验证是显式 opt-in 脚本，不会被 `npm test` 自动执行。先在当前开发环境初始化默认 `lark-cli` 并登录用户身份：

```bash
printf "%s" "<FEISHU_APP_SECRET>" | lark-cli config init --app-id "<FEISHU_APP_ID>" --app-secret-stdin --brand feishu
lark-cli auth login --scope "im:message im:message.send_as_user im:message.group_msg:get_as_user contact:user.base:readonly"
lark-cli auth status --verify --json
```

将 `auth status --verify --json` 输出里的 `identities.user.openId` 加入当前目录 `.env` 的 `FEISHU_ALLOWED_OPEN_IDS`，并配置测试群 ID：

```env
FEISHU_E2E_CHAT_ID=oc_xxx
```

确认开发 Bot 已启动并加入该测试群后，运行对应 E2E 脚本：

```bash
npm run test:e2e:feishu
npm run test:e2e:feishu-codex-prompt
npm run test:e2e:feishu-codex-ppt-upload
```

说明：

- `test:e2e:feishu` 会向 `FEISHU_E2E_CHAT_ID` 发送一条真实可见的 `/stat`，并确认回复包含 `Provider:`。
- `test:e2e:feishu-codex-prompt` 会发送 `/new` 和短提示词探针，验证新 Codex 会话吃到飞书交互上下文。
- 可用 `FEISHU_E2E_TIMEOUT_MS`（默认 `60000`）和 `FEISHU_CODEX_PROMPT_E2E_TIMEOUT_MS`（默认 `180000`）调整超时时间。
- 如需手工使用 `lark-cli im +messages-send --as user --file ...` 发送文件，可增量授权：`lark-cli auth login --scope "im:resource"`。

### 使用 PM2 托管

推荐在常驻运行时使用项目根目录下的 `ecosystem.config.js`：

```powershell
New-Item -ItemType Directory -Force logs
npm run build
pm2 start ecosystem.config.js
pm2 save
```

常用命令：

```powershell
pm2 status
pm2 logs cc-feishu-ts
pm2 restart cc-feishu-ts
pm2 stop cc-feishu-ts
```

说明：

- `ecosystem.config.js` 已固定工作目录为项目根目录，自动加载根目录 `.env`。
- 默认日志落到 `logs/pm2-out.log` 和 `logs/pm2-error.log`。
- 若在 Windows 下使用 `codex` provider，建议在 `.env` 中显式配置 `CODEX_CMD`，避免因运行用户不同导致找不到 Codex CLI。
- 若在 Windows 下使用 `agy` provider，程序会自动探测 `PATH` 与默认安装路径 `%LOCALAPPDATA%\agy\bin\agy.exe`；若 PM2 运行用户与安装用户不同，建议在 `.env` 中显式配置 `AGY_CMD` 指向 `agy.exe` 绝对路径，并确认该用户已完成 `agy` Google OAuth 登录。
- 若在 Windows 11 下遇到 PM2 的 `spawn wmic ENOENT`，可参考 `docs/pm2-win11-pidusage-fix.md`。

## 单连接启动锁

应用在启动时会先获取本地端口锁，再初始化 WebSocket 连接，防止同一台机器上误启多个进程同时持有飞书长连接。

- 可配置变量：`SINGLE_INSTANCE_PORT`（默认 `8652`）
- 内置参数：总等待时长 `5000ms`，重试间隔 `300ms`
- 第一个进程正常启动；第二个进程重试超时后自动退出

## 环境变量说明

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `FEISHU_APP_ID` | 飞书应用 ID | 必填 |
| `FEISHU_APP_SECRET` | 飞书应用密钥 | 必填 |
| `FEISHU_ALLOWED_OPEN_IDS` | 允许操作机器人的 `open_id` 白名单（英文逗号分隔） | 空（拒绝所有用户） |
| `AGENT_PROVIDER` | Agent 类型，可选 `codex` / `claude` / `agy` | `codex` |
| `AGENT_WORK_ROOT` | 默认工作目录 | 当前进程目录 |
| `AGENT_IDLE_TTL_MS` | 空闲 Agent 自动回收时间（毫秒） | `14400000`（4 小时） |
| `AGENT_SESSION_DAY_CUTOFF_HOUR` | 工作日会话切分小时（0-23） | `5` |
| `AGENT_STALLED_TASK_HEARTBEAT_THRESHOLDS_MS` | 连续无内部活动时的保底心跳递增阈值（毫秒，逗号分隔） | `120000,300000,600000` |
| `AGENT_STALLED_TASK_HEARTBEAT_INTERVAL_MS` | 达到最后阈值后的重复心跳间隔（毫秒） | `600000` |
| `CHAT_BINDINGS_FILE` | 群目录绑定与群级会话状态（provider/模型/模式/思考强度/sessionId）持久化文件路径（相对路径按启动目录解析） | `data/chat-bindings.json` |
| `CLAUDE_MODEL` | Claude 模型名 | `claude-opus-4-6` |
| `CODEX_MODEL` | 飞书机器人新建和恢复 Codex 会话时使用的模型 | 沿用 Codex 默认值 |
| `CODEX_CMD` | 显式指定 Codex 可执行文件路径 | `codex` |
| `CODEX_DEVELOPER_INSTRUCTIONS` | Codex 新会话基础 developer instructions；设为空白可禁用默认飞书 Bot 上下文 | 内置飞书 Bot 上下文 |
| `AGY_MODEL` | 飞书机器人新建 AGY（`agy`）会话时指定的模型 ID 或模型族（可通过 `agy models` 查看） | 沿用 `agy` 默认值 |
| `AGY_CMD` | 显式指定 Antigravity CLI（`agy`）可执行文件路径 | `PATH` / `~/.local/bin/agy` / `%LOCALAPPDATA%\agy\bin\agy.exe` |
| `AGY_SYSTEM_INSTRUCTIONS` | AGY 新会话与恢复会话追加的飞书系统指令；设为空白可禁用默认飞书 Bot 上下文 | 内置飞书 Bot 上下文 |
| `SINGLE_INSTANCE_PORT` | 本地启动锁端口 | `8652` |
| `NODE_ENV` | 运行环境 | `development` |
| `LOG_LEVEL` | 日志级别 | `info` |

## 常见问题

### WebSocket 连接失败

请检查：

1. `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET` 是否正确
2. 飞书开放平台是否启用了 WebSocket 模式
3. 本机网络是否正常

### 第二个进程启动失败

请检查：

1. 当前机器上是否已经有一个实例在运行
2. `SINGLE_INSTANCE_PORT` 是否被其他程序占用

### 收不到消息

请检查：

1. 是否订阅了 `im.message.receive_v1`
2. 应用权限是否包含 `im:message`
3. 机器人是否已加入目标群聊

### 发送消息失败

请检查：

1. 应用权限是否包含 `im:message:send_as_bot`
2. 机器人是否在目标群聊中
3. 日志中是否有详细错误信息

### AGY 常用能力与鉴权排查

切换到 `agy` provider 后，飞书内除基础命令外还支持：

- `/model`（展示结构化模型族菜单，或 `/model <modelId>` 精确切换）
- `/think`（别名 `/effort`）切换思考强度（如 `low` / `medium` / `high` / `xhigh`）
- `/mode` 切换执行模式（`default` / `accept-edits` / `plan`）
- `/stat` 查看当前模型、思考强度、执行模式、上下文窗口占用率与 Token 用量
- 原生斜杠命令透传（如 `/compact`、`/plan <需求>`、`/goal`、`/grill-me`、`/learn` 等）
- 飞书富文本 `post` 图文混排与多图消息、单图消息与文件消息

若飞书返回 `AGY 未登录或鉴权已失效`：

1. 在运行机器人的同一系统用户下执行 `agy`（或 `agy acp --login`）完成 Google OAuth 登录
2. 执行 `agy models` 确认能正常返回模型列表
3. 若 Windows 下通过 PM2 托管，确认 `AGY_CMD` 指向正确的 `agy.exe` 路径（如 `%LOCALAPPDATA%\agy\bin\agy.exe`）

## 验证安装

启动成功后，应能看到应用启动日志，并且在飞书群里发送消息后机器人能正常回复。
