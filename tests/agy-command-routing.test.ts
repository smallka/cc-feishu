import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';
process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin';
process.env.AGY_MODEL = 'gemini-4-neon-high';

const {
  AgyAuthError,
} = require('../src/agy/errors') as typeof import('../src/agy/errors');
const {
  handleMessageCommand,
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
  const originalGetAvailableModels = chatManager.getAvailableModels.bind(chatManager);
  const originalGetSessionSnapshot = chatManager.getSessionSnapshot.bind(chatManager);
  const originalGetRecentDirectories = chatManager.getRecentDirectories.bind(chatManager);

  try {
    const textMessages: string[] = [];
    const cardMessages: string[] = [];

    messageService.sendTextMessage = (async (_chatId: string, text: string) => {
      textMessages.push(text);
    }) as typeof messageService.sendTextMessage;
    messageService.sendCardMessage = (async (_chatId: string, markdown: string) => {
      cardMessages.push(markdown);
    }) as typeof messageService.sendCardMessage;

    const fakeModels = Array.from({ length: 12 }, (_, index) => ({
      modelId: index === 11 ? 'claude-sonnet-5-5' : `gemini-4-model-${index + 1}`,
      name: index === 11 ? 'Claude Sonnet 5.5' : `Gemini 4 Model ${index + 1}`,
    }));
    let snapshotCallCount = 0;
    let snapshotMode: 'one' | 'empty' | 'auth_error' = 'one';
    let recentDirsAuthError = false;

    chatManager.getAvailableModels = (async () => fakeModels) as typeof chatManager.getAvailableModels;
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

    // 1. /model on codex is rejected cleanly
    await handleMessageCommand(createTask(chatId, '/model'), {
      getActiveTaskStatus: () => null,
    });
    assert.match(textMessages.at(-1) ?? '', /暂不支持 \/model/);

    // 2. /agent lists Claude, Codex, and AGY
    const menuResult = await handleMessageCommand(createTask(chatId, '/agent'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(menuResult.kind, 'command');
    const agentMenuCard = cardMessages.at(-1) ?? '';
    assert.match(agentMenuCard, /\*\*1\.\*\* Claude/);
    assert.match(agentMenuCard, /\*\*2\.\*\* Codex/);
    assert.match(agentMenuCard, /\*\*3\.\*\* AGY（模型: gemini-4-neon-high）/);

    // 3. Selecting "3" switches chat provider to agy (now supports /resume and /model)
    const switchResult = await handleMessageCommand(createTask(chatId, '3'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(switchResult.kind, 'command');
    assert.equal(chatManager.getProvider(chatId), 'agy');
    assert.equal(chatManager.supportsSessionResume(chatId), true);
    assert.equal(chatManager.supportsModelSelection(chatId), true);
    const switchNotice = textMessages.at(-1) ?? '';
    assert.match(switchNotice, /已切换 agent: agy/);
    assert.match(switchNotice, /模型: gemini-4-neon-high/);
    assert.doesNotMatch(switchNotice, /暂不支持 \/resume/);

    // 4. /help lists both /model and /resume for agy
    await handleMessageCommand(createTask(chatId, '/help'), {
      getActiveTaskStatus: () => null,
    });
    const helpText = textMessages.at(-1) ?? '';
    assert.match(helpText, /\/model - 选择模型/);
    assert.match(helpText, /\/resume - 列出可恢复的 sessions/);

    // 5. /resume opens session menu for agy in a single snapshot query
    snapshotCallCount = 0;
    await handleMessageCommand(createTask(chatId, '/resume'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(snapshotCallCount, 1, '/resume should query session snapshot once');
    assert.match(cardMessages.at(-1) ?? '', /恢复会话（最近 1 条）/);
    assert.match(cardMessages.at(-1) ?? '', /recent agy session/);

    // 5b. Empty /resume also queries snapshot strictly once (no fallback double-fetch)
    snapshotMode = 'empty';
    snapshotCallCount = 0;
    await handleMessageCommand(createTask(chatId, '/resume'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(snapshotCallCount, 1, 'empty /resume should not re-fetch via listSessions');
    assert.match(cardMessages.at(-1) ?? '', /暂无 session 记录/);

    // 5c. Auth error on /resume and /cd surfaces clear login error instead of "暂无记录"
    snapshotMode = 'auth_error';
    await handleMessageCommand(createTask(chatId, '/resume'), {
      getActiveTaskStatus: () => null,
    });
    assert.match(textMessages.at(-1) ?? '', /获取会话列表失败:.*AGY 未登录或鉴权已失效/);

    recentDirsAuthError = true;
    await handleMessageCommand(createTask(chatId, '/cd'), {
      getActiveTaskStatus: () => null,
    });
    assert.match(textMessages.at(-1) ?? '', /获取最近目录失败:.*AGY 未登录或鉴权已失效/);

    snapshotMode = 'one';
    recentDirsAuthError = false;

    // 6. /cd opens recent directories menu for agy
    await handleMessageCommand(createTask(chatId, '/cd'), {
      getActiveTaskStatus: () => null,
    });
    assert.match(cardMessages.at(-1) ?? '', /切换目录（最近 1 个）/);

    // 7. /model lists all 12 models, invalid multi-digit shows range 1~12, selecting "12" switches model
    await handleMessageCommand(createTask(chatId, '/model'), {
      getActiveTaskStatus: () => null,
    });
    const modelMenuCard = cardMessages.at(-1) ?? '';
    assert.match(modelMenuCard, /选择模型（共 12 个）/);
    assert.match(modelMenuCard, /\*\*12\.\*\* Claude Sonnet 5\.5（`claude-sonnet-5-5`）/);

    await handleMessageCommand(createTask(chatId, '99'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(textMessages.at(-1), '无效编号，请回复 1~12 或 0。');

    await handleMessageCommand(createTask(chatId, '12'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(chatManager.getCurrentModel(chatId), 'claude-sonnet-5-5');
    assert.match(textMessages.at(-1) ?? '', /已切换模型: claude-sonnet-5-5/);

    // 8. Direct /model <modelId> updates current model and reflects in both /stat and /agent
    await handleMessageCommand(createTask(chatId, '/model gemini-4-carbon-high'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(chatManager.getCurrentModel(chatId), 'gemini-4-carbon-high');
    assert.match(textMessages.at(-1) ?? '', /已切换模型: gemini-4-carbon-high/);

    await handleMessageCommand(createTask(chatId, '/stat'), {
      getActiveTaskStatus: () => null,
    });
    const statText = textMessages.at(-1) ?? '';
    assert.match(statText, /Provider: agy/);
    assert.match(statText, /模型: gemini-4-carbon-high/);

    await handleMessageCommand(createTask(chatId, '/agent'), {
      getActiveTaskStatus: () => null,
    });
    const updatedAgentMenuCard = cardMessages.at(-1) ?? '';
    assert.match(updatedAgentMenuCard, /当前 agent: AGY（模型: gemini-4-carbon-high）/);
    assert.match(updatedAgentMenuCard, /\*\*3\.\*\* AGY（当前，模型: gemini-4-carbon-high）/);

    console.log('agy-command-routing.test.ts passed');
  } finally {
    menuContext.clear(chatId);
    await chatManager.switchProvider(chatId, 'codex');
    chatManager.getAvailableModels = originalGetAvailableModels as typeof chatManager.getAvailableModels;
    chatManager.getSessionSnapshot = originalGetSessionSnapshot as typeof chatManager.getSessionSnapshot;
    chatManager.getRecentDirectories = originalGetRecentDirectories as typeof chatManager.getRecentDirectories;
    messageService.sendTextMessage = originalSendTextMessage as typeof messageService.sendTextMessage;
    messageService.sendCardMessage = originalSendCardMessage as typeof messageService.sendCardMessage;
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
