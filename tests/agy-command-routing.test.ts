import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';
process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin';
process.env.AGY_MODEL = 'gemini-4-neon-high';

const {
  AgyAuthError,
} = require('../src/agy/errors') as typeof import('../src/agy/errors');
const {
  clearAgyModelCatalogCache,
} = require('../src/agy/session-history') as typeof import('../src/agy/session-history');
const {
  handleMessageCommand,
  isPassthroughAgentSlashCommand,
} = require('../src/bot/message-command-router') as typeof import('../src/bot/message-command-router');
const { chatManager } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');
const menuContext = (require('../src/bot/menu-context') as typeof import('../src/bot/menu-context')).default;
const messageService = (require('../src/services/message.service') as typeof import('../src/services/message.service')).default;

function createTask(chatId: string, text: string) {
  return {
    text,
    messageType: 'text',
    message: {
      message_id: `om_${chatId}_${text.replace(/\W+/g, '_') || 'plain'}`,
      chat_id: chatId,
    },
  };
}

async function main(): Promise<void> {
  const chatId = 'oc_agy_router_test';
  const originalSendTextMessage = messageService.sendTextMessage.bind(messageService);
  const originalSendCardMessage = messageService.sendCardMessage.bind(messageService);
  const originalAddReaction = messageService.addReaction.bind(messageService);
  const originalRemoveReaction = messageService.removeReaction.bind(messageService);
  const originalGetAvailableModels = chatManager.getAvailableModels.bind(chatManager);
  const originalGetModelFamilyOptions = chatManager.getModelFamilyOptions.bind(chatManager);
  const originalGetSessionSnapshot = chatManager.getSessionSnapshot.bind(chatManager);
  const originalGetRecentDirectories = chatManager.getRecentDirectories.bind(chatManager);
  const originalSendMessage = chatManager.sendMessage.bind(chatManager);

  try {
    clearAgyModelCatalogCache();
    const textMessages: string[] = [];
    const cardMessages: string[] = [];
    const forwardedPrompts: string[] = [];

    messageService.sendTextMessage = (async (_chatId: string, text: string) => {
      textMessages.push(text);
    }) as typeof messageService.sendTextMessage;
    messageService.sendCardMessage = (async (_chatId: string, markdown: string) => {
      cardMessages.push(markdown);
    }) as typeof messageService.sendCardMessage;
    messageService.addReaction = (async () => 'react_1') as typeof messageService.addReaction;
    messageService.removeReaction = (async () => undefined) as typeof messageService.removeReaction;
    chatManager.sendMessage = (async (_chatId: string, text: string) => {
      forwardedPrompts.push(text);
    }) as typeof chatManager.sendMessage;

    const fakeModels = Array.from({ length: 12 }, (_, index) => ({
      modelId: index === 11 ? 'claude-sonnet-5-5' : `gemini-4-model-${index + 1}`,
      name: index === 11 ? 'Claude Sonnet 5.5' : `Gemini 4 Model ${index + 1}`,
    }));
    let fakeFamilies: Array<{ value: string; name: string }> = [];
    let snapshotCallCount = 0;
    let snapshotMode: 'one' | 'empty' | 'auth_error' = 'one';
    let recentDirsAuthError = false;

    chatManager.getAvailableModels = (async () => fakeModels) as typeof chatManager.getAvailableModels;
    chatManager.getModelFamilyOptions = (async () => fakeFamilies) as typeof chatManager.getModelFamilyOptions;
    chatManager.getSessionSnapshot = (async () => {
      snapshotCallCount += 1;
      if (snapshotMode === 'auth_error') {
        throw new AgyAuthError();
      }
      if (snapshotMode === 'empty') {
        return { sessions: [], total: 0 };
      }
      return {
        sessions: [
          {
            sessionId: 'agy-sess-100',
            cwd: process.cwd(),
            filePath: '',
            firstMessage: 'recent agy session',
            mtimeMs: Date.now() - 5_000,
          },
        ],
        total: 1,
      };
    }) as typeof chatManager.getSessionSnapshot;
    chatManager.getRecentDirectories = (async () => {
      if (recentDirsAuthError) {
        throw new AgyAuthError();
      }
      return [{ cwd: process.cwd(), mtimeMs: Date.now() - 5_000 }];
    }) as typeof chatManager.getRecentDirectories;

    // 1. /model, /mode, /think, and /compact on codex are rejected cleanly
    await handleMessageCommand(createTask(chatId, '/model'), { getActiveTaskStatus: () => null });
    assert.match(textMessages.at(-1) ?? '', /暂不支持 \/model/);

    await handleMessageCommand(createTask(chatId, '/mode'), { getActiveTaskStatus: () => null });
    assert.match(textMessages.at(-1) ?? '', /暂不支持 \/mode/);

    await handleMessageCommand(createTask(chatId, '/think'), { getActiveTaskStatus: () => null });
    assert.match(textMessages.at(-1) ?? '', /暂不支持 \/think/);

    assert.equal(isPassthroughAgentSlashCommand(chatId, '/compact'), false);
    await handleMessageCommand(createTask(chatId, '/compact'), { getActiveTaskStatus: () => null });
    assert.match(textMessages.at(-1) ?? '', /未知命令: \/compact/);

    // 2. /agent lists Claude, Codex, and AGY
    const menuResult = await handleMessageCommand(createTask(chatId, '/agent'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(menuResult.kind, 'command');
    const agentMenuCard = cardMessages.at(-1) ?? '';
    assert.match(agentMenuCard, /\*\*1\.\*\* Claude/);
    assert.match(agentMenuCard, /\*\*2\.\*\* Codex/);
    assert.match(agentMenuCard, /\*\*3\.\*\* AGY（模型: gemini-4-neon-high）/);

    // 3. Selecting "3" switches chat provider to agy
    const switchResult = await handleMessageCommand(createTask(chatId, '3'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(switchResult.kind, 'command');
    assert.equal(chatManager.getProvider(chatId), 'agy');
    assert.equal(chatManager.supportsSessionResume(chatId), true);
    assert.equal(chatManager.supportsModelSelection(chatId), true);
    assert.equal(chatManager.supportsModeSelection(chatId), true);
    assert.equal(chatManager.supportsThoughtLevel(chatId), true);
    assert.equal(chatManager.supportsNativeSlashCommands(chatId), true);

    // 4. /help lists /model, /think, /mode, /resume, and native slash command passthrough for agy
    await handleMessageCommand(createTask(chatId, '/help'), { getActiveTaskStatus: () => null });
    const helpText = textMessages.at(-1) ?? '';
    assert.match(helpText, /\/model - 选择模型/);
    assert.match(helpText, /\/think - 切换思考强度/);
    assert.match(helpText, /\/mode - 切换执行模式/);
    assert.match(helpText, /\/resume - 列出可恢复的 sessions/);
    assert.match(helpText, /原生命令透传:.*\/compact/);

    // 5. /resume single snapshot query + empty + auth error handling
    snapshotCallCount = 0;
    await handleMessageCommand(createTask(chatId, '/resume'), { getActiveTaskStatus: () => null });
    assert.equal(snapshotCallCount, 1);
    assert.match(cardMessages.at(-1) ?? '', /恢复会话（最近 1 条）/);

    snapshotMode = 'empty';
    snapshotCallCount = 0;
    await handleMessageCommand(createTask(chatId, '/resume'), { getActiveTaskStatus: () => null });
    assert.equal(snapshotCallCount, 1);
    assert.match(cardMessages.at(-1) ?? '', /暂无 session 记录/);

    snapshotMode = 'auth_error';
    await handleMessageCommand(createTask(chatId, '/resume'), { getActiveTaskStatus: () => null });
    assert.match(textMessages.at(-1) ?? '', /获取会话列表失败:.*AGY 未登录或鉴权已失效/);

    recentDirsAuthError = true;
    await handleMessageCommand(createTask(chatId, '/cd'), { getActiveTaskStatus: () => null });
    assert.match(textMessages.at(-1) ?? '', /获取最近目录失败:.*AGY 未登录或鉴权已失效/);

    snapshotMode = 'one';
    recentDirsAuthError = false;

    // 6. /cd opens recent directories menu for agy
    await handleMessageCommand(createTask(chatId, '/cd'), { getActiveTaskStatus: () => null });
    assert.match(cardMessages.at(-1) ?? '', /切换目录（最近 1 个）/);

    // 7a. /model flat fallback (when modelFamilies is empty) lists all 12 models and supports 1~12
    await handleMessageCommand(createTask(chatId, '/model'), { getActiveTaskStatus: () => null });
    const modelMenuCard = cardMessages.at(-1) ?? '';
    assert.match(modelMenuCard, /选择模型（共 12 个）/);
    assert.match(modelMenuCard, /\*\*12\.\*\* Claude Sonnet 5\.5（`claude-sonnet-5-5`）/);

    await handleMessageCommand(createTask(chatId, '99'), { getActiveTaskStatus: () => null });
    assert.equal(textMessages.at(-1), '无效编号，请回复 1~12 或 0。');

    await handleMessageCommand(createTask(chatId, '12'), { getActiveTaskStatus: () => null });
    assert.equal(chatManager.getCurrentModel(chatId), 'claude-sonnet-5-5');

    // 7b. /model concise model-family menu (when configOptions families exist)
    fakeFamilies = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    ];
    await handleMessageCommand(createTask(chatId, '/model'), { getActiveTaskStatus: () => null });
    const familyMenuCard = cardMessages.at(-1) ?? '';
    assert.match(familyMenuCard, /选择模型（共 2 个）/);
    assert.match(familyMenuCard, /\/think/);
    assert.match(familyMenuCard, /\*\*1\.\*\* Gemini 4 Neon（`gemini-4-neon`）/);

    await handleMessageCommand(createTask(chatId, '2'), { getActiveTaskStatus: () => null });
    assert.equal(chatManager.getCurrentModel(chatId), 'gemini-4-carbon');
    assert.match(textMessages.at(-1) ?? '', /已切换模型: gemini-4-carbon/);

    // 8. /mode menu & direct /mode plan
    await handleMessageCommand(createTask(chatId, '/mode'), { getActiveTaskStatus: () => null });
    assert.match(cardMessages.at(-1) ?? '', /选择执行模式/);
    assert.match(cardMessages.at(-1) ?? '', /Plan/);

    await handleMessageCommand(createTask(chatId, '3'), { getActiveTaskStatus: () => null });
    assert.equal(chatManager.getCurrentMode(chatId), 'plan');
    assert.match(textMessages.at(-1) ?? '', /已切换执行模式: plan/);

    await handleMessageCommand(createTask(chatId, '/mode accept-edits'), { getActiveTaskStatus: () => null });
    assert.equal(chatManager.getCurrentMode(chatId), 'accept-edits');

    // 9. /think & /effort menu and direct switch
    await handleMessageCommand(createTask(chatId, '/think'), { getActiveTaskStatus: () => null });
    assert.match(cardMessages.at(-1) ?? '', /选择思考强度/);

    await handleMessageCommand(createTask(chatId, '3'), { getActiveTaskStatus: () => null });
    assert.equal(chatManager.getCurrentThoughtLevel(chatId), 'high');
    assert.match(textMessages.at(-1) ?? '', /已切换思考强度: high/);

    await handleMessageCommand(createTask(chatId, '/effort xhigh'), { getActiveTaskStatus: () => null });
    assert.equal(chatManager.getCurrentThoughtLevel(chatId), 'xhigh');

    // 10. /stat displays model, thought level, mode, and active agent usage when present
    await handleMessageCommand(createTask(chatId, '/stat'), { getActiveTaskStatus: () => null });
    const statText = textMessages.at(-1) ?? '';
    assert.match(statText, /Provider: agy/);
    assert.match(statText, /模型: gemini-4-carbon/);
    assert.match(statText, /思考强度: xhigh/);
    assert.match(statText, /执行模式: accept-edits/);

    // Simulate active agent with usage snapshot for /stat coverage
    (chatManager as any).agents.set(chatId, {
      getAgentId: () => 'fake-usage-agy',
      getCwd: () => process.cwd(),
      getSessionId: () => 'sess-usage-1234567890',
      getStartTime: () => Date.now() - 5_000,
      isAlive: () => true,
      isInitialized: () => true,
      getCurrentModel: () => 'gemini-4-carbon-xhigh',
      getCurrentMode: () => 'accept-edits',
      getCurrentThoughtLevel: () => 'xhigh',
      getUsage: () => ({
        contextUsed: 12000,
        contextSize: 1048576,
        lastInputTokens: 800,
        lastOutputTokens: 400,
        lastTotalTokens: 1200,
        totalTokens: 3600,
      }),
      destroy: async () => undefined,
    });
    await handleMessageCommand(createTask(chatId, '/stat'), { getActiveTaskStatus: () => null });
    const liveStatText = textMessages.at(-1) ?? '';
    assert.match(liveStatText, /上下文占用: 12,000 \/ 1,048,576 \(1\.1%\)/);
    assert.match(liveStatText, /Token 用量: 本轮 1,200 \(输入 800 \/ 输出 400\)，累计 3,600/);
    (chatManager as any).agents.delete(chatId);

    // 11. /agent reflects dynamic model
    await handleMessageCommand(createTask(chatId, '/agent'), { getActiveTaskStatus: () => null });
    assert.match(cardMessages.at(-1) ?? '', /当前 agent: AGY（模型: gemini-4-carbon）/);

    // 12. AGY native slash commands pass through to agent; unknown commands still rejected
    assert.equal(isPassthroughAgentSlashCommand(chatId, '/compact'), true);
    assert.equal(isPassthroughAgentSlashCommand(chatId, '/plan 设计新模块'), true);
    assert.equal(isPassthroughAgentSlashCommand(chatId, '/nonexistent_cmd'), false);

    const compactResult = await handleMessageCommand(createTask(chatId, '/compact'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(compactResult.kind, 'agent_message');
    assert.equal(forwardedPrompts.at(-1), '/compact');

    const planResult = await handleMessageCommand(createTask(chatId, '/plan 设计新模块'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(planResult.kind, 'agent_message');
    assert.equal(forwardedPrompts.at(-1), '/plan 设计新模块');

    const unknownResult = await handleMessageCommand(createTask(chatId, '/nonexistent_cmd'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(unknownResult.kind, 'command');
    assert.match(textMessages.at(-1) ?? '', /未知命令: \/nonexistent_cmd/);

    console.log('agy-command-routing.test.ts passed');
  } finally {
    menuContext.clear(chatId);
    clearAgyModelCatalogCache();
    await chatManager.switchProvider(chatId, 'codex');
    chatManager.getAvailableModels = originalGetAvailableModels as typeof chatManager.getAvailableModels;
    chatManager.getModelFamilyOptions = originalGetModelFamilyOptions as typeof chatManager.getModelFamilyOptions;
    chatManager.getSessionSnapshot = originalGetSessionSnapshot as typeof chatManager.getSessionSnapshot;
    chatManager.getRecentDirectories = originalGetRecentDirectories as typeof chatManager.getRecentDirectories;
    chatManager.sendMessage = originalSendMessage as typeof chatManager.sendMessage;
    messageService.sendTextMessage = originalSendTextMessage as typeof messageService.sendTextMessage;
    messageService.sendCardMessage = originalSendCardMessage as typeof messageService.sendCardMessage;
    messageService.addReaction = originalAddReaction as typeof messageService.addReaction;
    messageService.removeReaction = originalRemoveReaction as typeof messageService.removeReaction;
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
