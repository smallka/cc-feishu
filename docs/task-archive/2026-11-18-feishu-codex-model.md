# 飞书机器人切换 Codex 模型

- 状态：completed
- 目标：仅为本机飞书机器人指定 `gpt-6.1-astra`，验证模型能否正常回复。
- 范围：机器人配置、生产 Codex 调用和 PM2 中的 `cc-feishu-ts` 实例。
- 预期验证：构建和测试通过，用实际登录身份核对回复内容与回合模型，检查部署后的 PM2 状态和飞书连接。

## 验证结果

- 为机器人增加实例级 `CODEX_MODEL` 设置，通过 app-server 的 `thread/start` 和 `thread/resume` 传入模型。`npm run verify` 构建及 33 个单元测试文件全部通过。
- 验证使用 `cc-feishu-ts` 的 PM2 环境、生产构建、Volta Codex CLI 0.165.0 和实际登录身份。从消息处理入口输入一条测试消息，在本地捕获发给飞书 SDK 的消息内容。
- 07:40 使用 `gpt-6.1-astra` 时，Codex 返回 `The 'gpt-6.1-astra' model is not supported when using Codex with a ChatGPT account.`。会话记录中的回合模型与请求一致。
- 同一入口分别用 `gpt-6.1-sol` 和 `gpt-6-astra` 得到了与预期完全一致的回复卡片正文 `FEISHU_REPLY_OK`。两者均在该 CLI 的模型列表中。
- 生产实例按请求设置为 `gpt-6.1-astra`。07:42:37 PM2 重启 `cc-feishu-ts`，新 PID 30780 为 `online`，07:42:38 飞书 SDK 报告 `ws client ready`。
- 当前状态：指定模型被服务端拒绝，生产实例仍无法用它生成正常回复。验证期间的测试消息未投递到真实飞书聊天。
