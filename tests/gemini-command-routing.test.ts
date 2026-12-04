import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';
process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin';
process.env.GEMINI_MODEL = 'gemini-4-neon-high';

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
  const chatId = 'oc_gemini_router_test';
  const originalSendTextMessage = messageService.sendTextMessage.bind(messageService);
  const originalSendCardMessage = messageService.sendCardMessage.bind(messageService);

  try {
    const textMessages: string[] = [];
    const cardMessages: string[] = [];

    messageService.sendTextMessage = (async (_chatId: string, text: string) => {
      textMessages.push(text);
    }) as typeof messageService.sendTextMessage;
    messageService.sendCardMessage = (async (_chatId: string, markdown: string) => {
      cardMessages.push(markdown);
    }) as typeof messageService.sendCardMessage;

    // 1. /agent lists Claude, Codex, and Gemini
    const menuResult = await handleMessageCommand(createTask(chatId, '/agent'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(menuResult.kind, 'command');
    const agentMenuCard = cardMessages.at(-1) ?? '';
    assert.match(agentMenuCard, /\*\*1\.\*\* Claude/);
    assert.match(agentMenuCard, /\*\*2\.\*\* Codex/);
    assert.match(agentMenuCard, /\*\*3\.\*\* Gemini（模型: gemini-4-neon-high）/);

    // 2. Selecting "3" switches chat provider to gemini and notes /resume is unsupported
    const switchResult = await handleMessageCommand(createTask(chatId, '3'), {
      getActiveTaskStatus: () => null,
    });
    assert.equal(switchResult.kind, 'command');
    assert.equal(chatManager.getProvider(chatId), 'gemini');
    assert.equal(chatManager.supportsSessionResume(chatId), false);
    const switchNotice = textMessages.at(-1) ?? '';
    assert.match(switchNotice, /已切换 agent: gemini/);
    assert.match(switchNotice, /模型: gemini-4-neon-high/);
    assert.match(switchNotice, /该 agent 暂不支持 \/resume。/);

    // 3. /help reflects /resume unsupported for gemini
    await handleMessageCommand(createTask(chatId, '/help'), {
      getActiveTaskStatus: () => null,
    });
    assert.match(textMessages.at(-1) ?? '', /\/resume - 当前 agent 暂不支持/);

    // 4. /resume informs user cleanly
    await handleMessageCommand(createTask(chatId, '/resume'), {
      getActiveTaskStatus: () => null,
    });
    assert.match(textMessages.at(-1) ?? '', /当前 provider: gemini/);
    assert.match(textMessages.at(-1) ?? '', /暂不支持 \/resume/);

    // 5. /cd (no args) returns no directory records for gemini instead of leaking Claude/Codex dirs
    await handleMessageCommand(createTask(chatId, '/cd'), {
      getActiveTaskStatus: () => null,
    });
    assert.match(textMessages.at(-1) ?? '', /暂无 session 目录记录/);

    // 6. /stat displays Provider: gemini
    await handleMessageCommand(createTask(chatId, '/stat'), {
      getActiveTaskStatus: () => null,
    });
    assert.match(textMessages.at(-1) ?? '', /Provider: gemini/);

    console.log('gemini-command-routing.test.ts passed');
  } finally {
    menuContext.clear(chatId);
    await chatManager.switchProvider(chatId, 'codex');
    messageService.sendTextMessage = originalSendTextMessage as typeof messageService.sendTextMessage;
    messageService.sendCardMessage = originalSendCardMessage as typeof messageService.sendCardMessage;
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
