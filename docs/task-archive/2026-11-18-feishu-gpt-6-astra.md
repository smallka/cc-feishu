# 飞书机器人切换到 gpt-6-astra

- 状态：completed
- 目标：将生产 `cc-feishu-ts` 的模型切换为 `gpt-6-astra` 并验证回复。
- 范围：机器人实例的 `.env` 和该应用的 PM2 进程。
- 预期验证：重启后确认飞书长连接就绪，用同一运行环境验证回复卡片正文，并核实真实回合的模型。

## 验证结果

- 生产机器人的 `.env` 已设置 `CODEX_MODEL=gpt-6-astra`。PM2 重启 `cc-feishu-ts` 后 PID 为 54996，状态为 `online`，飞书 SDK 于 08:02:23（香港时间）记录 `ws client ready`。
- 使用重启后的 PM2 环境、生产构建和同一 Codex 登录身份，将一条测试消息送入机器人的消息处理入口。08:02:35，回复卡片正文与预期的 `FEISHU_REPLY_OK` 完全一致，Codex 回合记录也确认实际模型为 `gpt-6-astra`。
- 测试在飞书 SDK 的发送接口捕获了卡片；真实飞书聊天内的投递尚未验证。
