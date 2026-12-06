import type { ActivityEvent } from '../src/agent/types';
import type { ChatBindingStore, PersistedChatStateInput } from '../src/bot/chat-binding-store';
import assert from 'assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

import type { ChatAgent, OnErrorCallback, OnResponseCallback, SendMessageOptions } from '../src/agent/types';
import type { CreateAgentOptions } from '../src/agent/factory';

const {
  ChatManager,
} = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');

type TimerEntry = {
  callback: () => void;
  delayMs: number;
  cleared: boolean;
};

class FakeAgent implements ChatAgent {
  responseCallback: OnResponseCallback | null = null;
  errorCallback: OnErrorCallback | null = null;
  destroyCalls = 0;
  running = false;
  alive = true;
  sessionId: string | undefined;

  constructor(
    private readonly agentId: string,
    private readonly cwd: string,
    sessionId: string | undefined,
    private readonly now: () => number,
  ) {
    this.sessionId = sessionId ?? `${agentId}-thread`;
  }

  async sendMessage(_text: string, _options?: SendMessageOptions): Promise<void> {
    return undefined;
  }

  interrupt(): boolean {
    return false;
  }

  async destroy(): Promise<void> {
    this.destroyCalls += 1;
    this.alive = false;
  }

  getAgentId(): string {
    return this.agentId;
  }

  getCwd(): string {
    return this.cwd;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  isInitialized(): boolean {
    return true;
  }

  isAlive(): boolean {
    return this.alive;
  }

  isRunning(): boolean {
    return this.running;
  }

  onResponse(callback: OnResponseCallback): void {
    this.responseCallback = callback;
  }

  onError(callback: OnErrorCallback): void {
    this.errorCallback = callback;
  }

  getStartTime(): number {
    return this.now();
  }
}

function createHarness(defaultProvider: 'claude' | 'codex' | 'agy' = 'codex') {
  let nowMs = 1_000;
  const timers: TimerEntry[] = [];
  const createdAgents: FakeAgent[] = [];
  const capturedOptions: CreateAgentOptions[] = [];

  const manager = new ChatManager({
    defaultCwd: 'C:\\work\\repo-alpha',
    defaultProvider,
    agentIdleTtlMs: 30_000,
    now: () => nowMs,
    sessionDecisionNotifier: async () => undefined,
    setTimeoutFn: (callback, delayMs) => {
      const entry = { callback, delayMs, cleared: false };
      timers.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (handle) => {
      (handle as unknown as TimerEntry).cleared = true;
    },
    agentFactory: (options) => {
      capturedOptions.push(options);
      const agent = new FakeAgent(
        `fake-${createdAgents.length + 1}`,
        options.cwd,
        options.resumeSessionId,
        () => nowMs,
      );
      createdAgents.push(agent);
      return agent;
    },
  });

  return {
    manager,
    timers,
    createdAgents,
    capturedOptions,
    advance(ms: number): void {
      nowMs += ms;
    },
    async fireTimer(index = timers.length - 1): Promise<void> {
      timers[index].callback();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

async function main(): Promise<void> {
  {
    const harness = createHarness();

    await harness.manager.sendMessage('oc_idle', 'hello');
    assert.equal(harness.createdAgents.length, 1);
    assert.equal(harness.timers.length, 1);
    assert.equal(harness.timers[0].delayMs, 30_000);

    harness.advance(30_000);
    await harness.fireTimer();

    assert.equal(harness.createdAgents[0].destroyCalls, 1);
    assert.match(harness.manager.getSessionInfo('oc_idle'), /当前没有活跃会话/);

    await harness.manager.sendMessage('oc_idle', 'after idle');
    assert.equal(harness.createdAgents.length, 2);
    assert.equal(harness.capturedOptions[1].resumeSessionId, undefined);
  }

  {
    const harness = createHarness();

    await harness.manager.sendMessage('oc_idle_continue', 'hello');
    harness.advance(30_000);
    await harness.fireTimer();

    await harness.manager.sendMessage('oc_idle_continue', '继续刚才的');

    assert.equal(harness.createdAgents.length, 2);
    assert.equal(harness.capturedOptions[1].resumeSessionId, 'fake-1-thread');
  }

  {
    const harness = createHarness();

    await harness.manager.sendMessage('oc_running', 'hello');
    harness.createdAgents[0].running = true;

    await harness.fireTimer();

    assert.equal(harness.createdAgents[0].destroyCalls, 0);
    assert.equal(harness.createdAgents.length, 1);
    assert.equal(harness.timers.length, 2, 'running agent should be checked again later');

    harness.createdAgents[0].running = false;
    await harness.fireTimer();

    assert.equal(harness.createdAgents[0].destroyCalls, 1);
  }

  {
    const harness = createHarness();

    await harness.manager.sendMessage('oc_reuse', 'first');
    await harness.manager.sendMessage('oc_reuse', 'second');

    assert.equal(harness.createdAgents.length, 1);
    assert.equal(harness.timers.length, 2);
    assert.equal(harness.timers[0].cleared, true);
    assert.equal(harness.timers[1].cleared, false);
  }

  {
    const harness = createHarness('claude');

    await harness.manager.sendMessage('oc_claude', 'hello');

    assert.equal(harness.createdAgents.length, 1);
    assert.equal(harness.timers.length, 0, 'claude agents should not use idle reclaim');
    assert.equal(harness.createdAgents[0].destroyCalls, 0);
  }

  {
    const harness = createHarness('agy');

    await harness.manager.switchModel('oc_agy_idle', 'gemini-4-neon-high');
    await harness.manager.sendMessage('oc_agy_idle', 'hello agy');
    assert.equal(harness.createdAgents.length, 1);
    assert.equal(harness.capturedOptions[0].modelOverride, 'gemini-4-neon-high');
    assert.equal(harness.timers.length, 1, 'agy ACP agents should schedule idle reclaim');
    assert.match(harness.manager.getSessionInfo('oc_agy_idle'), /空闲回收:/);

    harness.advance(30_000);
    await harness.fireTimer();

    assert.equal(harness.createdAgents[0].destroyCalls, 1);
    assert.match(harness.manager.getSessionInfo('oc_agy_idle'), /当前没有活跃会话/);

    await harness.manager.sendMessage('oc_agy_idle', '继续刚才的');
    assert.equal(harness.createdAgents.length, 2);
    assert.equal(harness.capturedOptions[1].provider, 'agy');
    assert.equal(harness.capturedOptions[1].resumeSessionId, 'fake-1-thread');
    assert.equal(harness.capturedOptions[1].modelOverride, 'gemini-4-neon-high');
  }

  console.log('chat-manager-idle-reclaim.test.ts passed');
}

void main().then(runBatch1ChatManagerRegression).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function runBatch1ChatManagerRegression(): Promise<void> {
  process.env.FEISHU_APP_ID = 'test-app-id';
  process.env.FEISHU_APP_SECRET = 'test-app-secret';

  const { ChatManager, chatManager } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');
  const { AgyInvalidModelError } = require('../src/agy/errors') as typeof import('../src/agy/errors');
  const { handleMessageCommand } = require('../src/bot/message-command-router') as typeof import('../src/bot/message-command-router');
  const messageService = (require('../src/services/message.service') as typeof import('../src/services/message.service')).default;

  function deferred() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  class FakeAgent implements ChatAgent {
    response: OnResponseCallback = () => {};
    error: OnErrorCallback = () => {};
    sendGate = deferred();
    destroyGate: ReturnType<typeof deferred> | undefined;
    started = deferred();
    destroying = deferred();
    reply: string | undefined;
    alive = true;
    onDestroy?: () => Promise<void>;
    constructor(readonly options: CreateAgentOptions, readonly id: string) {}
    async sendMessage(): Promise<void> {
      this.started.resolve();
      await this.sendGate.promise;
      if (this.reply !== undefined) await this.response(this.reply);
    }
    interrupt(): boolean { return true; }
    async destroy(): Promise<void> {
      this.destroying.resolve();
      await this.onDestroy?.();
      await this.destroyGate?.promise;
      this.alive = false;
    }
    getAgentId(): string { return this.id; }
    getCwd(): string { return this.options.cwd; }
    getSessionId(): string { return this.options.resumeSessionId ?? `${this.id}-session`; }
    isInitialized(): boolean { return true; }
    isAlive(): boolean { return this.alive; }
    getStartTime(): number { return new Date(2026, 4, 16, 10).getTime(); }
    onResponse(callback: OnResponseCallback): void { this.response = callback; }
    onError(callback: OnErrorCallback): void { this.error = callback; }
  }

  function harness() {
    const agents: FakeAgent[] = [];
    const persisted = new Map<string, PersistedChatStateInput>();
    const bindings = new Map<string, string>();
    let writes = 0;
    let now = new Date(2026, 4, 16, 10).getTime();
    const timers: Array<() => void> = [];
    const manager = new ChatManager({
      defaultCwd: process.cwd(), defaultProvider: 'agy', agentIdleTtlMs: 1000,
      now: () => now, sessionDecisionNotifier: async () => {},
      bindingStore: {
        get: (id: string) => bindings.has(id) ? { cwd: bindings.get(id)! } : null,
        set: (id: string, cwd: string) => { bindings.set(id, cwd); },
        getChatState: (id: string) => persisted.get(id) ?? null,
        setChatState: (id: string, value: PersistedChatStateInput) => { writes++; persisted.set(id, value); },
      } as unknown as ChatBindingStore,
      setTimeoutFn: callback => { timers.push(callback); return timers.length as unknown as ReturnType<typeof setTimeout>; },
      clearTimeoutFn: () => {},
      agentFactory: options => {
        const agent = new FakeAgent(options, `agent-${agents.length}`);
        agents.push(agent);
        return agent;
      },
    });
    return { manager, agents, persisted, timers, writes: () => writes,
      advance: () => { now += 1000; },
      data: () => (manager as any).chats.get('chat'),
    };
  }

  async function start(h: ReturnType<typeof harness>) {
    const turn = h.manager.sendMessage('chat', '普通任务');
    // Agent creation follows the awaited session decision.
    while (!h.agents.length) await new Promise<void>(resolve => setImmediate(resolve));
    await h.agents[0].started.promise;
    return { turn, agent: h.agents[0] };
  }

  async function testStaleTurns(): Promise<void> {
    for (const command of ['/new', '/cd', '/agent', '/resume']) {
      for (const failTurn of [false, true]) {
        const h = harness();
        const { turn, agent } = await start(h);
        const settled = turn.catch(error => { assert.ok(error instanceof AgyInvalidModelError); });
        agent.destroyGate = deferred();
        agent.onDestroy = async () => {
          await agent.response('销毁期间的旧回复');
          agent.error(new AgyInvalidModelError('shared-model'));
        };
        h.manager.resolveResumeTargetBySessionId = async () => ({ cwd: process.cwd(), sessionId: 'resumed' });
        const switching = command === '/new' ? h.manager.reset('chat')
          : command === '/cd' ? h.manager.switchCwd('chat', `${process.cwd()}/other`)
          : command === '/agent' ? h.manager.switchProvider('chat', 'codex')
          : h.manager.resumeSession('chat', 'resumed');
        await agent.destroying.promise;
        assert.equal((h.manager as any).agents.has('chat'), false, `${command}: detach before destroy`);
        agent.destroyGate.resolve();
        await switching;
        // The same model ID may belong to a newer provider/session.
        (h.manager as any).saveChatData('chat', { ...h.data(), modelOverride: 'shared-model' });
        const expected = { ...h.data() };
        const persisted = { ...h.persisted.get('chat') };
        const writes = h.writes();
        await agent.response('晚到的旧回复');
        agent.error(new Error('晚到的错误'));
        agent.error(new AgyInvalidModelError('shared-model'));
        if (failTurn) agent.sendGate.reject(new AgyInvalidModelError('shared-model'));
        else agent.sendGate.resolve();
        await settled;
        assert.deepEqual(h.data(), expected, `${command}: stale callbacks/finally must preserve new data`);
        assert.deepEqual(h.persisted.get('chat'), persisted);
        assert.equal(h.writes(), writes);
        assert.equal(h.timers.length, 0, 'stale finally must not schedule reclaim');
      }
    }

    // An old finally must not remove the new turn's activity callback or overwrite its session.
    const h = harness();
    const old = await start(h);
    await h.manager.reset('chat');
    const activities: Array<ActivityEvent | undefined> = [];
    const nextTurn = h.manager.sendMessage('chat', '新任务', { onActivity: event => { activities.push(event); } });
    while (h.agents.length < 2) await new Promise<void>(resolve => setImmediate(resolve));
    const next = h.agents[1];
    await next.started.promise;
    const expected = { ...h.data() };
    old.agent.sendGate.resolve();
    await old.turn;
    assert.deepEqual(h.data(), expected);
    await next.response('新回复');
    assert.equal(activities.at(-1)?.phase, 'sending_response');
    assert.equal(activities.at(-1)?.threadId, next.getSessionId());
    next.sendGate.resolve();
    await nextTurn;
    assert.equal((h.manager as any).activeActivities.size, 0);
  }

  async function testIdleReclaimRace(): Promise<void> {
    for (const failDestroy of [false, true]) {
      const h = harness();
      const { turn, agent } = await start(h);
      agent.sendGate.resolve();
      await turn;
      agent.destroyGate = deferred();
      agent.onDestroy = async () => {
        await agent.response('回收期间的旧回复');
        agent.error(new Error('旧错误'));
      };
      const reclaim = (h.manager as any).reclaimIdleAgent('chat', agent) as Promise<void>;
      await agent.destroying.promise;
      await h.manager.switchCwd('chat', `${process.cwd()}/new`);
      const newTurn = h.manager.sendMessage('chat', '新的任务');
      while (h.agents.length < 2) await new Promise<void>(resolve => setImmediate(resolve));
      const next = h.agents[1];
      await next.started.promise;
      const expected = { ...h.data() };
      if (failDestroy) agent.destroyGate.reject(new Error('destroy failed'));
      else agent.destroyGate.resolve();
      await reclaim;
      assert.deepEqual(h.data(), expected, 'idle completion must not overwrite a replacement');
      assert.equal((h.manager as any).agents.get('chat'), next);
      next.sendGate.resolve();
      await newTurn;
      const timerCount = (h.manager as any).idleTimers.size;
      await (h.manager as any).reclaimIdleAgent('chat', agent);
      assert.equal((h.manager as any).idleTimers.size, timerCount, 'stale timers must preserve the replacement timer');
    }
  }

  async function testReplacementDuringDestroy(): Promise<void> {
    const h = harness();
    const { turn, agent } = await start(h);
    agent.destroyGate = deferred();
    const destroying = (h.manager as any).destroyAgent('chat', 'test') as Promise<void>;
    await agent.destroying.promise;
    const replacement = (h.manager as any).getOrCreateAgent('chat') as FakeAgent;
    assert.notEqual(replacement, agent);
    const expected = { ...h.data() };
    agent.destroyGate.resolve(); await destroying;
    assert.equal((h.manager as any).agents.get('chat'), replacement, 'destroy completion must not delete its replacement');
    agent.sendGate.resolve(); await turn;
    assert.deepEqual(h.data(), expected);
  }

  async function testDeliveryOrder(): Promise<void> {
    for (const resumeFailed of [false, true]) {
      const h = harness();
      if (resumeFailed) {
        (h.manager as any).chats.set('chat', { cwd: process.cwd(), provider: 'codex', sessionId: 'previous',
          lastActiveAt: new Date(2026, 4, 16, 10).getTime() });
      }
      const noticeStarted = deferred();
      const noticeGate = deferred();
      const cardStarted = deferred();
      const cardGate = deferred();
      const events: string[] = [];
      const activities: Array<ActivityEvent | undefined> = [];
      messageService.sendTextMessage = async (_id, text) => {
        assert.match(text, resumeFailed ? /恢复失败，已创建新会话/ : /新会话已创建/);
        events.push('notice start'); noticeStarted.resolve();
        await noticeGate.promise; events.push('notice done');
      };
      messageService.sendCardMessage = async () => {
        events.push('card start'); cardStarted.resolve();
        await cardGate.promise; events.push('card done');
      };
      messageService.addReaction = async () => 'typing';
      messageService.removeReaction = async () => { events.push('remove typing'); };
      const originalSend = chatManager.sendMessage;
      chatManager.sendMessage = h.manager.sendMessage.bind(h.manager);
      try {
        const routed = handleMessageCommand({ text: '普通任务', messageType: 'text',
          message: { chat_id: 'chat', message_id: 'message' } }, {
          getActiveTaskStatus: () => null, onActivity: event => { activities.push(event); },
        });
        while (!h.agents.length) await new Promise<void>(resolve => setImmediate(resolve));
        const agent = h.agents[0];
        if (resumeFailed) agent.getSessionId = () => 'replacement-session';
        agent.reply = '最终回复'; agent.sendGate.resolve();
        await noticeStarted.promise;
        assert.deepEqual(events, ['notice start']);
        assert.equal(activities.at(-1)?.phase, 'sending_response');
        noticeGate.resolve(); await cardStarted.promise;
        assert.deepEqual(events, ['notice start', 'notice done', 'card start']);
        cardGate.resolve(); await routed;
        assert.deepEqual(events, ['notice start', 'notice done', 'card start', 'card done', 'remove typing']);
      } finally {
        chatManager.sendMessage = originalSend;
      }
    }

    // A switch while the notice is pending must suppress the obsolete response and state writes.
    const h = harness();
    const noticeStarted = deferred();
    const noticeGate = deferred();
    messageService.sendTextMessage = async () => { noticeStarted.resolve(); await noticeGate.promise; };
    let cards = 0;
    messageService.sendCardMessage = async () => { cards++; };
    const { turn, agent } = await start(h);
    agent.reply = '旧任务'; agent.sendGate.resolve();
    await noticeStarted.promise;
    await h.manager.reset('chat');
    const expected = { ...h.data() };
    noticeGate.resolve(); await turn;
    assert.equal(cards, 0);
    assert.deepEqual(h.data(), expected);
  }

  async function testDeliveryFailures(): Promise<void> {
    const h = harness();
    const texts: string[] = [];
    const cards: string[] = [];
    messageService.sendCardMessage = async (_id, text) => { cards.push(text); throw new Error('card failed'); };
    messageService.sendTextMessage = async (_id, text) => { texts.push(text); };
    await (h.manager as any).sendResponse('chat', '普通回复');
    assert.deepEqual(texts, ['普通回复']);
    assert.deepEqual(cards, ['普通回复']);

    for (const noticeFails of [false, true]) {
      texts.length = 0;
      messageService.sendTextMessage = async (_id, text) => {
        texts.push(text);
        if (text !== '回复发送失败，请稍后重试。' || noticeFails) throw new Error('text failed');
      };
      await (h.manager as any).sendResponse('chat', '回复内容');
      assert.deepEqual(texts, ['回复内容', '回复发送失败，请稍后重试。']);
    }

    messageService.sendCardMessage = async (_id, text) => { cards.push(text); };
    await (h.manager as any).sendResponse('chat', ' \n\t');
    assert.equal(cards.at(-1), '已完成处理，但模型未返回文本内容。');

    texts.length = 0;
    const original = 'a'.repeat(3999) + '😀' + 'b'.repeat(3997) + '🚀' + 'c'.repeat(4001);
    messageService.sendTextMessage = async (_id, text) => { texts.push(text); };
    await (h.manager as any).sendResponse('chat', original);
    assert.equal(texts.join(''), original);
    for (const chunk of texts) {
      assert.ok(chunk.length <= 4000);
      assert.doesNotMatch(chunk, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    }
    texts.length = 0;
    messageService.sendTextMessage = async (_id, text) => {
      texts.push(text);
      if (texts.length === 2) throw new Error('middle chunk failed');
    };
    await (h.manager as any).sendResponse('chat', original);
    assert.equal(texts.at(-1), '回复发送失败，请稍后重试。');
    assert.equal(texts.slice(0, -1).join(''), original, 'remaining chunks are still attempted');

    // Failure to deliver the session notice must still allow the response to be sent.
    messageService.sendTextMessage = async () => { throw new Error('notice failed'); };
    const turn = h.manager.sendMessage('chat', '任务');
    while (!h.agents.length) await new Promise<void>(resolve => setImmediate(resolve));
    h.agents[0].reply = 'notice failure response'; h.agents[0].sendGate.resolve();
    await turn;
    assert.equal(cards.at(-1), 'notice failure response');
  }

  async function main(): Promise<void> {
    const originals = { sendText: messageService.sendTextMessage, sendCard: messageService.sendCardMessage,
      add: messageService.addReaction, remove: messageService.removeReaction };
    const sent: string[] = [];
    try {
      messageService.sendTextMessage = async (_id, text) => { sent.push(text); };
      messageService.sendCardMessage = async (_id, text) => { sent.push(text); };
      await testStaleTurns();
      assert.equal(sent.some(text => /旧回复|旧错误|晚到|销毁期间/.test(text)), false);
      sent.length = 0;
      await testIdleReclaimRace();
      assert.deepEqual(sent, []);
      await testReplacementDuringDestroy();
      await testDeliveryOrder();
      await testDeliveryFailures();
      console.log('chat-manager-idle-reclaim.test.ts: Batch 1 regressions passed');
    } finally {
      messageService.sendTextMessage = originals.sendText;
      messageService.sendCardMessage = originals.sendCard;
      messageService.addReaction = originals.add;
      messageService.removeReaction = originals.remove;
    }
  }

  const watchdog = setTimeout(() => { console.error('ChatManager regressions timed out'); process.exit(1); }, 15_000);
  try { await main(); } finally { clearTimeout(watchdog); }
}
