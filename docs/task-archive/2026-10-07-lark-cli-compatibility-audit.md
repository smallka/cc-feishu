# 飞书 CLI 1.0.97 兼容性核查

- 状态：completed
- 日期：2026-10-07

## 目标与范围

回答升级飞书 CLI 后，当前项目哪些位置确实需要适配。仅核查与记录，不修改运行代码，不执行真实消息发送或完整飞书 E2E。

## 验证方式

- 搜索当前源码、测试与安装文档的 CLI 调用和 JSON 字段读取。
- 对照已安装 1.0.97 的帮助、只读身份诊断和官方版本源码。
- 使用 dry-run 验证参数兼容性，使用 `--version` 验证 Windows 下实际命令路径。
- 区分新版本变化、已有环境问题和已经兼容的调用。

## 核查结果

### 需要调整

1. `tests/feishu-e2e-utils.ts:25`、`:200`：旧类型与解析读取顶层 `userOpenId`、`userName`、`tokenStatus`。1.0.97 的 `auth status` 使用 `identities.user.openId`、`identities.user.userName`、`identities.user.tokenStatus`。顶层 `identity` 仍存在。应集中归一化新旧字段，并检查用户身份的 `available` / `verified`，再返回测试使用的统一 AuthStatus。
   - 三个飞书 E2E 入口共用该工具；旧解析会丢失登录用户名称、open_id 和 token 状态，导致日志显示 unknown、无法按发送者排除用户自己的测试消息。
   - 官方源码 `cmd/auth/status.go` 确认成功登录时也不再添加上述旧顶层用户字段，不只是本机 token 过期的特殊输出。
2. `tests/feishu-e2e-utils.ts:79`：Windows 分支优先使用 `%APPDATA%/npm/node_modules/@larksuite/cli/scripts/run.js`。本机该文件真实存在，直接执行返回 1.0.9；终端的 Volta `lark-cli` 返回 1.0.97。需要统一实际 CLI 路径，避免测试静默调用旧安装。
3. `src/lark-cli/im-file-delivery-capability.ts:57`：降级能力检测直接 `spawn('lark-cli')`。本机 PATH 中是 Volta `.cmd` 包装，使用 Node 原样调用 `--version` 复现 `ENOENT`。这是已有的 Windows 启动问题，不是 1.0.97 导致的变化；宜与 E2E 的 CLI 启动路径统一。
   - 当前带应用凭据与 chat_id 的主路径在调用 CLI 前已返回，因此不影响正常机器人消息处理。
4. `INSTALL.md:136`：指导用户从 `auth status --verify` 顶层复制 `userOpenId` 的说明需同步改为 `identities.user.openId`，或使用仍返回 `userOpenId` 的 `auth list`。

### 已兼容或不受本次升级影响

- `tests/feishu-e2e-utils.ts:195` 的 `unwrapData()` 已接受直接对象和 `{ data: ... }`；发送、读取消息包装层无需因新增 `ok` / `identity` 字段而重写。
- `listRecentMessages()` 使用的 `--sort desc` 虽已不出现在新版帮助中，但真实 `--dry-run` 仍成功，且与 `--order desc` 生成相同排序参数。不能判定为已失效，改成 `--order` 只是维护改进。
- 新版消息列表参考仍定义 `messages`、`total`、`content`、`sender` 等现有读取字段。
- 机器人基础消息收发直接使用 `@larksuiteoapi/node-sdk`，不解析 CLI 的 JSON。

## 验证边界

- 本次未发送飞书消息，未修改用户登录状态或运行代码。
- 当前用户 token 过期是独立的登录问题；代码适配不能代替重新授权。
- 用户登录后的完整消息 E2E 仍需后续实际验证。

## 来源

- https://raw.githubusercontent.com/larksuite/cli/v1.0.97/cmd/auth/status.go
- 本机 `lark-cli 1.0.97` 命令帮助、`auth status --verify`、`auth list`、参数 dry-run。
- 本机 `lark-cli skills read lark-im/references/lark-im-chat-messages-list.md` 所载命令契约。
