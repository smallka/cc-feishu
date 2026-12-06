import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { MenuAction } from '../src/bot/menu-context';
import type { AgentProvider } from '../src/config';
import assert from 'assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';
process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin,ou_ops';

const { handleMessage } = require('../src/handlers/message.handler') as typeof import('../src/handlers/message.handler');
const { chatBindingStore } = require('../src/bot/chat-binding-store') as typeof import('../src/bot/chat-binding-store');
const { chatManager } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');
const menuContext = (require('../src/bot/menu-context') as typeof import('../src/bot/menu-context')).default;
const messageService = (require('../src/services/message.service') as typeof import('../src/services/message.service')).default;

interface MessageEvent {
  sender: {
    sender_id: {
      open_id: string;
    };
    sender_type: string;
  };
  message: {
    message_id: string;
    message_type: string;
    content: string;
    chat_id: string;
    chat_type: string;
  };
}

function createTextEvent(messageId: string, chatId: string, text: string): MessageEvent {
  return {
    sender: {
      sender_id: {
        open_id: 'ou_admin',
      },
      sender_type: 'user',
    },
    message: {
      message_id: messageId,
      message_type: 'text',
      content: JSON.stringify({ text }),
      chat_id: chatId,
      chat_type: 'group_chat',
    },
  };
}

async function main(): Promise<void> {
  const chatId = 'oc_control_immediate';
  const originalSendTextMessage = messageService.sendTextMessage.bind(messageService);
  const originalSendCardMessage = messageService.sendCardMessage.bind(messageService);
  const originalAddReaction = messageService.addReaction.bind(messageService);
  const originalRemoveReaction = messageService.removeReaction.bind(messageService);
  const originalSendMessage = chatManager.sendMessage.bind(chatManager);
  const originalSwitchCwd = chatManager.switchCwd.bind(chatManager);
  const originalSwitchProvider = chatManager.switchProvider.bind(chatManager);
  const originalGetProvider = chatManager.getProvider.bind(chatManager);
  const originalCanPassthroughSlashCommand = chatManager.canPassthroughSlashCommand;
  const originalGetSessionInfo = chatManager.getSessionInfo.bind(chatManager);
  const originalBindingGet = chatBindingStore.get.bind(chatBindingStore);

  try {
    const textMessages: string[] = [];
    const cardMessages: string[] = [];
    const sentPrompts: string[] = [];
    const switchedCwds: string[] = [];
    const switchedProviders: string[] = [];
    let removedReactionCount = 0;
    let resolveQueuedPrompt: (() => void) | null = null;
    let queuedPromptObserved = new Promise<void>((resolve) => {
      resolveQueuedPrompt = resolve;
    });
    let activeProvider: 'claude' | 'codex' | 'agy' = 'codex';
    chatManager.getProvider = (() => activeProvider) as typeof chatManager.getProvider;
    chatManager.canPassthroughSlashCommand = (_id, command) => activeProvider === 'agy' && command === 'compact';

    chatBindingStore.get = ((bindingChatId: string) => {
      if (bindingChatId === chatId) {
        return {
          cwd: process.cwd(),
          updatedAt: '2026-05-12T00:00:00.000Z',
        };
      }
      return originalBindingGet(bindingChatId);
    }) as typeof chatBindingStore.get;

    messageService.sendTextMessage = (async (_chatId: string, text: string) => {
      textMessages.push(text);
    }) as typeof messageService.sendTextMessage;
    messageService.sendCardMessage = (async (_chatId: string, markdown: string) => {
      cardMessages.push(markdown);
    }) as typeof messageService.sendCardMessage;
    messageService.addReaction = (async () => 'reaction-id') as typeof messageService.addReaction;
    messageService.removeReaction = (async () => { removedReactionCount++; }) as typeof messageService.removeReaction;
    chatManager.sendMessage = (async (_chatId: string, text: string) => {
      sentPrompts.push(text);
      resolveQueuedPrompt?.();
    }) as typeof chatManager.sendMessage;
    chatManager.switchCwd = (async (_chatId: string, cwd: string) => {
      switchedCwds.push(cwd);
    }) as typeof chatManager.switchCwd;
    chatManager.switchProvider = (async (_chatId: string, provider: 'claude' | 'codex' | 'agy') => {
      switchedProviders.push(provider);
      return { changed: true, cwd: 'C:\\work' };
    }) as typeof chatManager.switchProvider;
    chatManager.getSessionInfo = (() => '当前没有活跃会话\nProvider: codex\n工作目录: C:\\work') as typeof chatManager.getSessionInfo;

    await handleMessage(createTextEvent('om_control_help', chatId, '/help') as never);
    assert.equal(sentPrompts.length, 0, '/help should not enter the agent queue');
    assert.match(textMessages.at(-1) ?? '', /可用命令/);

    await handleMessage(createTextEvent('om_control_agent', chatId, '/agent') as never);
    assert.equal(sentPrompts.length, 0, '/agent should not enter the agent queue');
    assert.match(cardMessages.at(-1) ?? '', /选择 Agent/);

    await handleMessage(createTextEvent('om_control_menu', chatId, '1') as never);
    assert.equal(menuContext.get(chatId), null);
    assert.deepEqual(switchedProviders, ['claude']);
    assert.equal(sentPrompts.length, 0, 'menu selection should not enter the agent queue');

    await handleMessage(createTextEvent('om_control_plain', chatId, '继续实现') as never);
    await queuedPromptObserved;
    assert.deepEqual(sentPrompts, ['继续实现']);

    // AGY native slash command (e.g. /compact) must go through the workload queue rather than being intercepted
    activeProvider = 'agy';
    queuedPromptObserved = new Promise<void>((resolve) => {
      resolveQueuedPrompt = resolve;
    });
    await handleMessage(createTextEvent('om_control_agy_compact', chatId, '/compact') as never);
    await queuedPromptObserved;
    assert.deepEqual(sentPrompts, ['继续实现', '/compact']);
    while (removedReactionCount < 2) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    console.log('control-routing-immediate.test.ts passed');
  } finally {
    chatManager.getProvider = originalGetProvider as typeof chatManager.getProvider;
    chatManager.canPassthroughSlashCommand = originalCanPassthroughSlashCommand;
    messageService.sendTextMessage = originalSendTextMessage as typeof messageService.sendTextMessage;
    messageService.sendCardMessage = originalSendCardMessage as typeof messageService.sendCardMessage;
    messageService.addReaction = originalAddReaction as typeof messageService.addReaction;
    messageService.removeReaction = originalRemoveReaction as typeof messageService.removeReaction;
    chatManager.sendMessage = originalSendMessage as typeof chatManager.sendMessage;
    chatManager.switchCwd = originalSwitchCwd as typeof chatManager.switchCwd;
    chatManager.switchProvider = originalSwitchProvider as typeof chatManager.switchProvider;
    chatManager.getSessionInfo = originalGetSessionInfo as typeof chatManager.getSessionInfo;
    chatBindingStore.get = originalBindingGet as typeof chatBindingStore.get;
    menuContext.clear(chatId);
  }
}

const controlWatchdog = setTimeout(() => { console.error('Control routing tests timed out'); process.exit(1); }, 30_000);
main().then(runBatch1ControlRegression).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => clearTimeout(controlWatchdog));

async function runBatch1ControlRegression(): Promise<void> {
  process.env.FEISHU_APP_ID = 'test-app-id';
  process.env.FEISHU_APP_SECRET = 'test-app-secret';
  process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin';
  const root = mkdtempSync(join(__dirname, '.batch1-control-'));
  const target = join(root, 'target');
  mkdirSync(target);
  const regressionConfig = (require('../src/config') as typeof import('../src/config')).default;
  const previousWorkRoot = regressionConfig.agent.workRoot;
  regressionConfig.agent.workRoot = root;

  const { handleMessage, stopMessageHandling } = require('../src/handlers/message.handler') as typeof import('../src/handlers/message.handler');
  const { chatManager } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');
  const { chatBindingStore } = require('../src/bot/chat-binding-store') as typeof import('../src/bot/chat-binding-store');
  const menu = (require('../src/bot/menu-context') as typeof import('../src/bot/menu-context')).default;
  const messageService = (require('../src/services/message.service') as typeof import('../src/services/message.service')).default;

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(yes => { resolve = yes; });
    return { promise, resolve };
  }
  let messageId = 0;
  function event(chatId: string, text: string): MessageEvent {
    return { sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin' } }, message: {
      chat_id: chatId, chat_type: 'p2p', message_id: `batch1-${messageId++}`, message_type: 'text', content: JSON.stringify({ text }),
    } };
  }
  async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
  }

  async function main(): Promise<void> {
    const originalManager = {
      sendMessage: chatManager.sendMessage, interrupt: chatManager.interrupt, reset: chatManager.reset,
      switchCwd: chatManager.switchCwd, switchProvider: chatManager.switchProvider, resumeSession: chatManager.resumeSession,
      getCurrentCwd: chatManager.getCurrentCwd, getProvider: chatManager.getProvider,
      supportsSessionResume: chatManager.supportsSessionResume, listSessions: chatManager.listSessions,
      getSessionSnapshot: chatManager.getSessionSnapshot, resolveResumeTargetBySessionId: chatManager.resolveResumeTargetBySessionId,
    };
    const originalService = { sendTextMessage: messageService.sendTextMessage, sendCardMessage: messageService.sendCardMessage,
      addReaction: messageService.addReaction, removeReaction: messageService.removeReaction };
    const originalGet = chatBindingStore.get;
    const cwds = new Map<string, string>();
    const providers = new Map<string, AgentProvider>();
    const texts: string[] = [];
    const calls: string[] = [];
    const prompts: string[] = [];
    let sendImpl: (id: string, text: string) => Promise<void> = async () => {};
    let interruptImpl: () => Promise<void> = async () => {};
    try {
      chatBindingStore.get = () => null;
      chatManager.getCurrentCwd = id => cwds.get(id) ?? root;
      chatManager.getProvider = id => providers.get(id ?? '') ?? 'codex';
      chatManager.supportsSessionResume = () => true;
      chatManager.listSessions = async () => 'sessions';
      chatManager.getSessionSnapshot = async () => ({ sessions: [{ sessionId: 'saved', cwd: target,
        filePath: 'saved.jsonl', mtimeMs: Date.now(), firstMessage: 'saved task' }], total: 1 });
      chatManager.resolveResumeTargetBySessionId = async () => ({ cwd: target, sessionId: 'saved' });
      chatManager.sendMessage = async (id, text) => { prompts.push(`${id}:${text}`); await sendImpl(id, text); };
      chatManager.interrupt = async () => { calls.push('interrupt'); await interruptImpl(); return 'success'; };
      chatManager.reset = async () => { calls.push('reset'); return root; };
      chatManager.switchCwd = async (id, cwd) => { calls.push('cwd'); cwds.set(id, cwd); };
      chatManager.switchProvider = async (id, provider) => {
        calls.push('provider'); providers.set(id, provider); return { changed: true, cwd: root };
      };
      chatManager.resumeSession = async () => { calls.push('resume'); return 'resumed'; };
      messageService.sendTextMessage = async (_id, text) => { texts.push(text); };
      messageService.sendCardMessage = async () => {};
      messageService.addReaction = async () => 'typing';
      messageService.removeReaction = async () => {};

      const cases: Array<{ command?: string; action?: MenuAction; expected: string[] }> = [
        { command: '/new', expected: ['interrupt', 'reset'] },
        { command: `/cd ${target}`, expected: ['interrupt', 'cwd'] },
        { command: '/resume saved', expected: ['interrupt', 'cwd', 'resume'] },
        { command: '/resume 1', expected: ['interrupt', 'cwd', 'resume'] },
        { action: { type: 'switch_cwd', cwd: target }, expected: ['interrupt', 'cwd'] },
        { action: { type: 'create_cwd', cwd: join(root, 'created') }, expected: ['interrupt', 'cwd'] },
        { action: { type: 'resume_session', cwd: target, sessionId: 'saved' }, expected: ['interrupt', 'cwd', 'resume'] },
        // /agent opens the provider menu; selecting it performs the immediate switch.
        { command: '/agent', expected: ['interrupt', 'provider'] },
      ];
      for (const [index, entry] of cases.entries()) {
        const id = `switch-${index}`;
        const started = deferred();
        const active = deferred();
        const interrupted = deferred();
        const interruptGate = deferred();
        sendImpl = async (chatId, text) => { if (chatId === id && text === 'active') { started.resolve(); await active.promise; } };
        interruptImpl = async () => { interrupted.resolve(); await interruptGate.promise; };
        await handleMessage(event(id, 'active')); await started.promise;
        await handleMessage(event(id, 'queued'));
        calls.length = 0;
        if (entry.action) menu.set(id, { kind: 'cwd', title: 'test', items: [{ index: 1, label: 'select', action: entry.action }] });
        if (entry.command === '/agent') await handleMessage(event(id, '/agent'));
        const switching = handleMessage(event(id, entry.action || entry.command === '/agent' ? '1' : entry.command!));
        await interrupted.promise;
        assert.deepEqual(calls, ['interrupt'], 'session mutation must await best-effort interruption');
        interruptGate.resolve(); await switching;
        assert.deepEqual(calls, entry.expected);
        active.resolve(); await flush();
        assert.equal(prompts.includes(`${id}:queued`), false, 'session switch must clear queued work');
      }

      // A failed interrupt is best effort and must not prevent switching or queue cleanup.
      interruptImpl = async () => { throw new Error('interrupt failed'); };
      calls.length = 0;
      await handleMessage(event('failed-interrupt', `/cd ${target}`));
      assert.deepEqual(calls, ['interrupt', 'cwd']);
      interruptImpl = async () => {};

      for (const action of [undefined, { type: 'switch_cwd', cwd: root }, { type: 'switch_provider', provider: 'codex' }] as const) {
        const id = `noop-${messageId}`;
        const started = deferred(); const active = deferred();
        sendImpl = async (chatId, text) => { if (chatId === id && text === 'active') { started.resolve(); await active.promise; } };
        await handleMessage(event(id, 'active')); await started.promise;
        await handleMessage(event(id, 'preserved'));
        calls.length = 0;
        if (action) menu.set(id, { kind: 'cwd', title: 'test', items: [{ index: 1, label: 'same', action }] });
        await handleMessage(event(id, action ? '1' : `/cd ${root}`));
        assert.equal(calls.includes('interrupt'), false, 'unchanged cwd/provider must preserve active/queued work');
        active.resolve(); await flush();
        assert.ok(prompts.includes(`${id}:preserved`));
      }

      // A resume in the same cwd still switches session and needs preparation.
      cwds.set('resume-same', target);
      calls.length = 0;
      await handleMessage(event('resume-same', '/resume saved'));
      assert.deepEqual(calls, ['interrupt', 'cwd', 'resume']);

      sendImpl = async () => {};
      function expired(id: string) {
        const context = menu.set(id, { kind: 'agent', title: 'expired', items: [{ index: 1, label: 'old',
          action: { type: 'switch_provider', provider: 'claude' } }] });
        context.expiresAt = Date.now() - 1;
      }
      expired('expired-digit');
      assert.equal(menu.hasPending('expired-digit'), true, 'pending check must not consume expired menus');
      const promptCount = prompts.length;
      calls.length = 0;
      await handleMessage(event('expired-digit', '1')); await flush();
      assert.equal(texts.at(-1), '上一个菜单已过期，请重新输入命令。');
      assert.equal(prompts.length, promptCount);
      assert.deepEqual(calls, []);
      assert.equal(menu.hasPending('expired-digit'), false);

      expired('expired-text');
      const noticeCount = texts.length;
      await handleMessage(event('expired-text', '你好')); await flush();
      assert.ok(prompts.includes('expired-text:你好'));
      assert.equal(texts.length, noticeCount, 'non-digit text must not produce an expiry reply');
      assert.equal(menu.hasPending('expired-text'), false);
      await handleMessage(event('no-menu', '1')); await flush();
      assert.ok(prompts.includes('no-menu:1'));

      expired('get-expired');
      assert.equal(menu.get('get-expired'), null, 'get keeps its expiry behavior');
      assert.equal(menu.hasPending('get-expired'), false);
      menu.set('cleared', { kind: 'cwd', title: 'clear', items: [] }); menu.clear('cleared');
      assert.equal(menu.get('cleared'), null);
      await stopMessageHandling();
      console.log('control-routing-immediate.test.ts: Batch 1 regressions passed');
    } finally {
      Object.assign(chatManager, originalManager);
      Object.assign(messageService, originalService);
      chatBindingStore.get = originalGet;
      rmSync(root, { recursive: true, force: true });
    }
  }

  const watchdog = setTimeout(() => { console.error('Control handler regressions timed out'); process.exit(1); }, 15_000);
  try { await main(); } finally { clearTimeout(watchdog); regressionConfig.agent.workRoot = previousWorkRoot; }
}
