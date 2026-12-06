import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';
process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin';

import type { ActivityEvent, ChatAgent, OnErrorCallback, OnResponseCallback, SendMessageOptions } from '../src/agent/types';
import type { CreateAgentOptions } from '../src/agent/factory';
import type { ChatBinding, ChatBindingStore, PersistedChatState, PersistedChatStateInput } from '../src/bot/chat-binding-store';

const sandboxRoot = mkdtempSync(path.join(tmpdir(), 'cc-feishu-batch1-reg-'));
process.env.AGENT_WORK_ROOT = sandboxRoot;

const config = (require('../src/config') as typeof import('../src/config')).default;
const { ChatManager, chatManager, splitTextIntoChunks } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');
const { ChatWorkloadQueue } = require('../src/bot/chat-workload-queue') as typeof import('../src/bot/chat-workload-queue');
const { MenuContextStore } = require('../src/bot/menu-context') as typeof import('../src/bot/menu-context');
const menuContext = (require('../src/bot/menu-context') as typeof import('../src/bot/menu-context')).default;
const { ChatBindingStore: RealChatBindingStore, chatBindingStore } = require('../src/bot/chat-binding-store') as typeof import('../src/bot/chat-binding-store');
const { handleMessage, stopMessageHandling } = require('../src/handlers/message.handler') as typeof import('../src/handlers/message.handler');
const chatService = (require('../src/services/chat.service') as typeof import('../src/services/chat.service')).default;
const feishuClient = (require('../src/bot/client') as typeof import('../src/bot/client')).default;
const messageServiceModule = require('../src/services/message.service') as typeof import('../src/services/message.service');
const messageService = messageServiceModule.default;
const { FeishuApiError } = messageServiceModule;
const { CLIBridge } = require('../src/claude/bridge') as typeof import('../src/claude/bridge');
const { CLILauncher } = require('../src/claude/launcher') as typeof import('../src/claude/launcher');
const { Agent: ClaudeAgent } = require('../src/claude/agent') as typeof import('../src/claude/agent');
const { CodexAgent } = require('../src/codex/agent') as typeof import('../src/codex/agent');
const { AgyAgent } = require('../src/agy/agent') as typeof import('../src/agy/agent');

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createEvent(
  messageId: string,
  chatId: string,
  text: string,
  options: { chatType?: string; messageType?: 'text' | 'post'; rawContent?: string } = {},
) {
  return {
    sender: {
      sender_id: { open_id: 'ou_admin' },
      sender_type: 'user',
    },
    message: {
      message_id: messageId,
      message_type: options.messageType ?? 'text',
      content: options.rawContent ?? JSON.stringify({ text }),
      chat_id: chatId,
      chat_type: options.chatType ?? 'group_chat',
    },
  };
}

class ControllableAgent implements ChatAgent {
  responseCb: OnResponseCallback | null = null;
  errorCb: OnErrorCallback | null = null;
  alive = true;
  running = false;
  interruptCalls = 0;
  destroyCalls = 0;
  sentMessages: Array<{ text: string; options?: SendMessageOptions }> = [];
  onSendMessage?: (text: string, options?: SendMessageOptions) => Promise<void>;
  onDestroy?: () => Promise<void>;
  onSetModel?: (modelId: string) => Promise<void>;
  onSetMode?: (modeId: string) => Promise<void>;
  onSetThoughtLevel?: (level: string) => Promise<void>;
  currentModel?: string;
  currentMode?: string;
  currentThoughtLevel?: string;

  constructor(
    readonly agentId: string,
    readonly options: CreateAgentOptions,
    private readonly nowFn: () => number,
  ) {
    this.currentModel = options.modelOverride;
    this.currentMode = options.modeOverride ?? 'default';
    this.currentThoughtLevel = options.thoughtLevelOverride;
  }

  async sendMessage(text: string, options?: SendMessageOptions): Promise<void> {
    this.running = true;
    this.sentMessages.push({ text, options });
    try {
      if (this.onSendMessage) {
        await this.onSendMessage(text, options);
      }
    } finally {
      this.running = false;
    }
  }

  interrupt(): boolean {
    this.interruptCalls += 1;
    return true;
  }

  async destroy(): Promise<void> {
    this.destroyCalls += 1;
    if (this.onDestroy) {
      await this.onDestroy();
    }
    this.alive = false;
  }

  getAgentId(): string { return this.agentId; }
  getCwd(): string { return this.options.cwd; }
  getSessionId(): string | undefined { return this.options.resumeSessionId ?? `${this.agentId}-session`; }
  isInitialized(): boolean { return true; }
  isAlive(): boolean { return this.alive; }
  isRunning(): boolean { return this.running; }
  getStartTime(): number { return this.nowFn(); }
  getCurrentModel(): string | undefined { return this.currentModel; }
  getCurrentMode(): string | undefined { return this.currentMode; }
  getCurrentThoughtLevel(): string | undefined { return this.currentThoughtLevel; }
  async getAvailableModes() {
    return [
      { modeId: 'default', name: 'Default' },
      { modeId: 'plan', name: 'Plan' },
    ];
  }
  async getAvailableThoughtLevels() {
    return [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ];
  }
  async setModel(modelId: string): Promise<void> {
    if (this.onSetModel) {
      await this.onSetModel(modelId);
    }
    this.currentModel = modelId;
  }
  async setMode(modeId: string): Promise<void> {
    if (this.onSetMode) {
      await this.onSetMode(modeId);
    }
    this.currentMode = modeId;
  }
  async setThoughtLevel(level: string): Promise<void> {
    if (this.onSetThoughtLevel) {
      await this.onSetThoughtLevel(level);
    }
    this.currentThoughtLevel = level;
  }
  onResponse(cb: OnResponseCallback): void { this.responseCb = cb; }
  onError(cb: OnErrorCallback): void { this.errorCb = cb; }
}

function createMemoryBindingStore(): {
  store: ChatBindingStore;
  bindings: Map<string, ChatBinding>;
  states: Map<string, PersistedChatState>;
} {
  const bindings = new Map<string, ChatBinding>();
  const states = new Map<string, PersistedChatState>();
  const store = {
    get(chatId: string): ChatBinding | null {
      return bindings.get(chatId) ?? null;
    },
    set(chatId: string, cwd: string): ChatBinding {
      const binding = { cwd, updatedAt: '2026-12-06T00:00:00.000Z' };
      bindings.set(chatId, binding);
      return binding;
    },
    getChatState(chatId: string): PersistedChatState | null {
      return states.get(chatId) ?? null;
    },
    setChatState(chatId: string, input: PersistedChatStateInput): PersistedChatState {
      const state: PersistedChatState = { ...input, updatedAt: '2026-12-06T00:00:00.000Z' };
      states.set(chatId, state);
      return state;
    },
  } as unknown as ChatBindingStore;
  return { store, bindings, states };
}

async function testChatManagerConcurrencyAndDelivery(): Promise<void> {
  const origSendText = messageService.sendTextMessage.bind(messageService);
  const origSendCard = messageService.sendCardMessage.bind(messageService);

  try {
    // 1. Stale AGY /model, /mode, /think RPC completing after /agent switch must NOT overwrite Codex provider
    {
      const mem = createMemoryBindingStore();
      const agents: ControllableAgent[] = [];
      let nowMs = new Date('2026-12-06T10:00:00+08:00').getTime();
      const setModelEntered = createDeferred();
      const releaseSetModel = createDeferred();

      const manager = new ChatManager({
        bindingStore: mem.store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'agy',
        now: () => nowMs,
        deliveryTimeoutMs: 50,
        chunkDelayMs: 0,
        rateLimitRetryBaseDelayMs: 1,
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent(`a${agents.length + 1}`, opts, () => nowMs);
          if (agents.length === 0) {
            agent.onSetModel = async () => {
              setModelEntered.resolve();
              await releaseSetModel.promise;
            };
          }
          agents.push(agent);
          return agent;
        },
      });

      messageService.sendTextMessage = (async () => {}) as typeof messageService.sendTextMessage;
      messageService.sendCardMessage = (async () => {}) as typeof messageService.sendCardMessage;

      // Bootstrap live AGY agent
      await manager.sendMessage('oc_agy_race', 'hello');
      assert.equal(agents.length, 1);

      // Start slow /model switch on AGY
      const modelSwitchPromise = manager.switchModel('oc_agy_race', 'gemini-4-neon-xhigh');
      await setModelEntered.promise;

      // Switch provider to codex while setModel is in flight
      const switchRes = await manager.switchProvider('oc_agy_race', 'codex');
      assert.equal(switchRes.changed, true);
      assert.equal(manager.getProvider('oc_agy_race'), 'codex');

      // Now let the stale AGY setModel resolve
      releaseSetModel.resolve();
      await assert.rejects(modelSwitchPromise, /会话已切换/);
      assert.equal(manager.getProvider('oc_agy_race'), 'codex', 'stale AGY setModel must not revert provider');
      assert.equal(mem.states.get('oc_agy_race')?.provider, 'codex');
    }

    // 2. Old task suspended in sessionDecisionNotifier + /new arrives -> old task must NOT create an agent
    {
      const mem = createMemoryBindingStore();
      const agents: ControllableAgent[] = [];
      const notifierEntered = createDeferred();
      const releaseNotifier = createDeferred();

      const manager = new ChatManager({
        bindingStore: mem.store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        deliveryTimeoutMs: 100,
        chunkDelayMs: 0,
        sessionDecisionNotifier: async () => {
          notifierEntered.resolve();
          await releaseNotifier.promise;
        },
        agentFactory: (opts) => {
          const agent = new ControllableAgent(`a${agents.length + 1}`, opts, () => Date.now());
          agents.push(agent);
          return agent;
        },
      });

      const gen0 = manager.getControlGeneration('oc_decision_race');
      const staleSend = manager.sendMessage('oc_decision_race', 'stale prompt', {
        expectedControlGeneration: gen0,
      });
      await notifierEntered.promise;

      await manager.reset('oc_decision_race');
      releaseNotifier.resolve();
      await staleSend;

      assert.equal(agents.length, 0, 'stale sendMessage suspended in applySessionDecision must not create agent after /new');
    }

    // 3. Unbound private chat /cd . persists binding without destroying active agent
    {
      const mem = createMemoryBindingStore();
      const agents: ControllableAgent[] = [];
      const manager = new ChatManager({
        bindingStore: mem.store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent(`a${agents.length + 1}`, opts, () => Date.now());
          agents.push(agent);
          return agent;
        },
      });

      await manager.sendMessage('oc_p2p_same_cwd', 'hi');
      assert.equal(agents.length, 1);
      assert.equal(mem.bindings.has('oc_p2p_same_cwd'), false);

      await manager.switchCwd('oc_p2p_same_cwd', sandboxRoot);
      assert.equal(mem.bindings.get('oc_p2p_same_cwd')?.cwd, sandboxRoot);
      assert.equal(agents[0].destroyCalls, 0, 'binding same effective cwd must NOT destroy active agent');
      assert.equal(manager.getControlGeneration('oc_p2p_same_cwd'), 0);
    }

    // 4. Atomic /resume: when target does NOT exist, beforeCommit is NOT called and active agent/cwd stay intact
    {
      const dirA = path.join(sandboxRoot, 'resume-dir-a');
      mkdirSync(dirA, { recursive: true });
      const mem = createMemoryBindingStore();
      const agents: ControllableAgent[] = [];
      let beforeCommitCalls = 0;

      const manager = new ChatManager({
        bindingStore: mem.store,
        defaultCwd: dirA,
        defaultProvider: 'agy',
        sessionDecisionNotifier: async () => {},
        agySessionListProvider: async () => [
          {
            sessionId: 'valid-sess',
            cwd: dirA,
            filePath: '',
            firstMessage: 'hello',
            mtimeMs: Date.now(),
          },
        ],
        agentFactory: (opts) => {
          const agent = new ControllableAgent(`a${agents.length + 1}`, opts, () => Date.now());
          agents.push(agent);
          return agent;
        },
      });

      await manager.sendMessage('oc_atomic_resume', 'hi');
      const missingResult = await manager.resumeSession('oc_atomic_resume', 'missing-sess', {
        expectedCwd: dirA,
        beforeCommit: () => {
          beforeCommitCalls += 1;
          return 2;
        },
      });
      assert.match(missingResult, /会话不存在/);
      assert.equal(beforeCommitCalls, 0, 'failed resume must not clear queue or interrupt');
      assert.equal(agents[0].destroyCalls, 0, 'failed resume must not destroy active agent');

      const okResult = await manager.resumeSession('oc_atomic_resume', 'valid-sess', {
        expectedCwd: dirA,
        beforeCommit: () => {
          beforeCommitCalls += 1;
          return 2;
        },
      });
      assert.match(okResult, /已切换到 session: valid-sess/);
      assert.match(okResult, /已清空 2 条排队消息/);
      assert.equal(beforeCommitCalls, 1);
      assert.equal(agents[0].destroyCalls, 1);
    }

    // 5. Ordered delivery, card fallback, rate-limit retry, delivery timeout, mid-chunk abort, surrogate pair chunking, failedDestroy retry
    {
      const emoji = '🚀';
      const chunks = splitTextIntoChunks(`${'a'.repeat(3999)}${emoji}tail`, 4000);
      assert.equal(chunks.length, 2);
      assert.equal(chunks[0], 'a'.repeat(3999), 'must not split high/low surrogate pair across chunks');
      assert.equal(chunks[1], `${emoji}tail`);

      const mem = createMemoryBindingStore();
      const agents: ControllableAgent[] = [];
      const events: string[] = [];
      const activities: ActivityEvent[] = [];
      let cardFailMode: 'none' | 'error' | 'timeout' = 'none';
      let textRateLimitCount = 0;

      const manager = new ChatManager({
        bindingStore: mem.store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        deliveryTimeoutMs: 40,
        chunkDelayMs: 0,
        rateLimitRetryBaseDelayMs: 1,
        maxRateLimitRetries: 2,
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent(`d${agents.length + 1}`, opts, () => Date.now());
          agents.push(agent);
          return agent;
        },
      });

      const noticeGate = createDeferred();
      messageService.sendTextMessage = (async (_chatId: string, text: string) => {
        if (text.startsWith('新会话已创建')) {
          events.push('notice-start');
          await noticeGate.promise;
          events.push('notice-end');
          return;
        }
        if (textRateLimitCount > 0) {
          textRateLimitCount -= 1;
          const err: any = new Error('Too Many Requests');
          err.response = { status: 429, data: { code: 99991400 } };
          throw err;
        }
        events.push(`text:${text.slice(0, 12)}`);
      }) as typeof messageService.sendTextMessage;

      messageService.sendCardMessage = (async (_chatId: string, md: string) => {
        if (cardFailMode === 'error') {
          throw new Error('card render rejected');
        }
        if (cardFailMode === 'timeout') {
          await new Promise<void>(() => {}); // hang forever -> deliveryTimeoutMs must break it
        }
        events.push(`card:${md}`);
      }) as typeof messageService.sendCardMessage;

      // 5a: Session notice completes strictly BEFORE response card
      const firstSend = manager.sendMessage('oc_deliv', 'first', {
        onActivity: (ev) => {
          if (ev) activities.push(ev);
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      agents[0].onSendMessage = async () => {
        await agents[0].responseCb?.('hello card');
      };
      // Wait: agents[0].sendMessage already ran synchronously on first turn without onSendMessage!
      await firstSend;
      // Trigger onResponse via a second agent on a fresh chat where onSendMessage is wired in factory:
      const mem2 = createMemoryBindingStore();
      const agents2: ControllableAgent[] = [];
      let nextReply = 'hello card';
      const manager2 = new ChatManager({
        bindingStore: mem2.store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        deliveryTimeoutMs: 40,
        chunkDelayMs: 0,
        rateLimitRetryBaseDelayMs: 1,
        maxRateLimitRetries: 2,
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent(`d2_${agents2.length + 1}`, opts, () => Date.now());
          agent.onSendMessage = async () => {
            await agent.responseCb?.(nextReply);
          };
          agents2.push(agent);
          return agent;
        },
      });

      events.length = 0;
      activities.length = 0;
      const send1 = manager2.sendMessage('oc_order', 'm1', {
        onActivity: (ev) => {
          if (ev) activities.push(ev);
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(events, ['notice-start']);
      noticeGate.resolve();
      await send1;
      assert.deepEqual(events, ['notice-start', 'notice-end', 'card:hello card']);
      assert.ok(activities.some((a) => a.phase === 'sending_response'));

      // 5b: Card fails -> falls back to plain text, with 429 retry succeeding
      events.length = 0;
      cardFailMode = 'error';
      textRateLimitCount = 1;
      nextReply = 'fallback body';
      await manager2.sendMessage('oc_order', 'm2');
      assert.deepEqual(events, ['text:fallback bod']);

      // 5c: Hanging card send times out (unknown outcome) without duplicating plain-text body or deadlocking queue
      events.length = 0;
      cardFailMode = 'timeout';
      nextReply = 'after timeout';
      await manager2.sendMessage('oc_order', 'm3');
      assert.deepEqual(events, ['text:回复发送超时，若未收到完']);

      // 5d: Mid-chunk session switch stops remaining chunks immediately
      events.length = 0;
      cardFailMode = 'none';
      const chunk1Done = createDeferred();
      const allowChunk1Finish = createDeferred();
      let chunkCalls = 0;
      messageService.sendTextMessage = (async (_chatId: string, text: string) => {
        chunkCalls += 1;
        events.push(`chunk#${chunkCalls}:${text.length}`);
        if (chunkCalls === 1) {
          chunk1Done.resolve();
          await allowChunk1Finish.promise;
        }
      }) as typeof messageService.sendTextMessage;

      nextReply = 'x'.repeat(8500); // 3 chunks
      const longSend = manager2.sendMessage('oc_order', 'm4');
      await chunk1Done.promise;
      await manager2.reset('oc_order'); // switch session mid-chunk 1
      allowChunk1Finish.resolve();
      await longSend;
      assert.equal(chunkCalls, 1, 'remaining chunks must abort once session switches mid-delivery');

      // 5e: Failed destroy is tracked and retried on manager.stop()
      let destroyAttempts = 0;
      agents2[0].onDestroy = async () => {
        destroyAttempts += 1;
        if (destroyAttempts === 1) {
          throw new Error('temporary kill failure');
        }
      };
      // Trigger a fresh agent whose destroy fails first time
      const mem3 = createMemoryBindingStore();
      let failAttempts = 0;
      const manager3 = new ChatManager({
        bindingStore: mem3.store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent('fail-destroy', opts, () => Date.now());
          agent.onDestroy = async () => {
            failAttempts += 1;
            if (failAttempts === 1) {
              throw new Error('transient destroy error');
            }
          };
          return agent;
        },
      });
      await manager3.sendMessage('oc_destroy_retry', 'hi');
      await manager3.reset('oc_destroy_retry');
      assert.equal(failAttempts, 1);
      await manager3.stop();
      assert.equal(failAttempts, 2, 'manager.stop() should retry previously failed agent.destroy()');
    }
  } finally {
    messageService.sendTextMessage = origSendText;
    messageService.sendCardMessage = origSendCard;
  }
}

async function testRealEntryInterleavingAndMenuAndAutoBind(): Promise<void> {
  const dirA = path.join(sandboxRoot, 'entry-a');
  const dirB = path.join(sandboxRoot, 'entry-b');
  const manualDir = path.join(sandboxRoot, 'manual-win');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(manualDir, { recursive: true });

  const origWorkRoot = config.agent.workRoot;
  const origBindingGet = chatBindingStore.get.bind(chatBindingStore);
  const origBindingSet = chatBindingStore.set.bind(chatBindingStore);
  const origBindingGetState = chatBindingStore.getChatState.bind(chatBindingStore);
  const origBindingSetState = chatBindingStore.setChatState.bind(chatBindingStore);
  const origChatName = chatService.getChatName.bind(chatService);
  const origSendText = messageService.sendTextMessage.bind(messageService);
  const origSendCard = messageService.sendCardMessage.bind(messageService);
  const origAddReaction = messageService.addReaction.bind(messageService);
  const origRemoveReaction = messageService.removeReaction.bind(messageService);
  const origAgentFactory = (chatManager as any).agentFactory;

  const bindings = new Map<string, ChatBinding>();
  const states = new Map<string, PersistedChatState>();

  try {
    config.agent.workRoot = sandboxRoot;
    chatBindingStore.get = ((chatId: string) => bindings.get(chatId) ?? null) as typeof chatBindingStore.get;
    chatBindingStore.set = ((chatId: string, cwd: string) => {
      const b = { cwd, updatedAt: '2026-12-06T00:00:00.000Z' };
      bindings.set(chatId, b);
      return b;
    }) as typeof chatBindingStore.set;
    chatBindingStore.getChatState = ((chatId: string) => states.get(chatId) ?? null) as typeof chatBindingStore.getChatState;
    chatBindingStore.setChatState = ((chatId: string, input: PersistedChatStateInput) => {
      const s: PersistedChatState = { ...input, updatedAt: '2026-12-06T00:00:00.000Z' };
      states.set(chatId, s);
      return s;
    }) as typeof chatBindingStore.setChatState;

    // 1. Real-entry: Message 1 suspended at addReaction('Typing') + /new runs -> Message 1 must NOT invoke agent
    {
      const chatId = 'oc_real_typing_race';
      bindings.set(chatId, { cwd: dirA, updatedAt: '2026-12-06T00:00:00.000Z' });
      const createdAgents: ControllableAgent[] = [];
      const reactionStarted = createDeferred();
      const releaseReaction = createDeferred();
      const reactionRemoved = createDeferred();
      const texts: string[] = [];

      (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
        const agent = new ControllableAgent(`rt_${createdAgents.length + 1}`, opts, () => Date.now());
        createdAgents.push(agent);
        return agent;
      };
      messageService.sendTextMessage = (async (_c: string, t: string) => { texts.push(t); }) as typeof messageService.sendTextMessage;
      messageService.sendCardMessage = (async () => {}) as typeof messageService.sendCardMessage;
      messageService.addReaction = (async () => {
        reactionStarted.resolve();
        await releaseReaction.promise;
        return 'rx-1';
      }) as typeof messageService.addReaction;
      messageService.removeReaction = (async () => {
        reactionRemoved.resolve();
      }) as typeof messageService.removeReaction;

      await handleMessage(createEvent('om_typing_1', chatId, 'run before reset') as never);
      await reactionStarted.promise;

      await handleMessage(createEvent('om_typing_reset', chatId, '/new') as never);
      releaseReaction.resolve();
      await reactionRemoved.promise;

      assert.equal(createdAgents.length, 0, 'message suspended at addReaction must not create agent after /new');
      assert.ok(texts.some((t) => t.includes('会话已重置')));
    }

    // 2. Real-entry: /cd dirB pauses queue during oldAgent.destroy() so incoming msg runs on dirB, not dirA
    {
      const chatId = 'oc_real_cd_pause';
      bindings.set(chatId, { cwd: dirA, updatedAt: '2026-12-06T00:00:00.000Z' });
      const createdAgents: ControllableAgent[] = [];
      const agent1Started = createDeferred();
      const agent1DestroyStarted = createDeferred();
      const releaseAgent1Destroy = createDeferred();
      const msg2Started = createDeferred();
      let msg2Cwd = '';

      (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
        const agent = new ControllableAgent(`cd_${createdAgents.length + 1}`, opts, () => Date.now());
        if (createdAgents.length === 0) {
          agent.onSendMessage = async () => {
            agent1Started.resolve();
          };
          agent.onDestroy = async () => {
            agent1DestroyStarted.resolve();
            await releaseAgent1Destroy.promise;
          };
        } else {
          agent.onSendMessage = async () => {
            msg2Cwd = agent.getCwd();
            msg2Started.resolve();
          };
        }
        createdAgents.push(agent);
        return agent;
      };
      messageService.sendTextMessage = (async () => {}) as typeof messageService.sendTextMessage;
      messageService.sendCardMessage = (async () => {}) as typeof messageService.sendCardMessage;
      messageService.addReaction = (async () => 'rx-cd') as typeof messageService.addReaction;
      messageService.removeReaction = (async () => {}) as typeof messageService.removeReaction;

      await handleMessage(createEvent('om_cd_1', chatId, 'warmup in dirA') as never);
      await agent1Started.promise;

      // Start /cd dirB (blocks inside oldAgent.destroy)
      const cdPromise = handleMessage(createEvent('om_cd_switch', chatId, `/cd ${dirB}`) as never);
      await agent1DestroyStarted.promise;

      // Message arrives WHILE oldAgent.destroy() is still pending
      await handleMessage(createEvent('om_cd_after', chatId, 'should run in dirB') as never);
      assert.equal(createdAgents.length, 1, 'queue must remain paused until /cd finishes');

      releaseAgent1Destroy.resolve();
      await cdPromise;
      await msg2Started.promise;
      assert.equal(msg2Cwd, dirB, 'message arriving during /cd must execute in dirB');
    }

    // 3. Auto-bind: manual /cd wins over in-flight getChatName, and confirmation send failure does not drop waiting messages
    {
      const chatManual = 'oc_autobind_manual_wins';
      const getNameStarted = createDeferred();
      const releaseGetName = createDeferred<string>();
      const sentPrompts: string[] = [];
      const promptRan = createDeferred();

      (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
        const agent = new ControllableAgent(`ab_${opts.chatId}`, opts, () => Date.now());
        agent.onSendMessage = async (text) => {
          sentPrompts.push(`${agent.getCwd()}::${text}`);
          promptRan.resolve();
        };
        return agent;
      };
      chatService.getChatName = (async (chatId: string) => {
        if (chatId === chatManual) {
          getNameStarted.resolve();
          return releaseGetName.promise;
        }
        return 'autobind-notice-fail';
      }) as typeof chatService.getChatName;
      messageService.sendTextMessage = (async () => {}) as typeof messageService.sendTextMessage;
      messageService.sendCardMessage = (async () => {}) as typeof messageService.sendCardMessage;
      messageService.addReaction = (async () => null) as typeof messageService.addReaction;
      messageService.removeReaction = (async () => {}) as typeof messageService.removeReaction;

      const msgWhileAutoBinding = handleMessage(createEvent('om_ab_1', chatManual, 'hello manual') as never);
      await getNameStarted.promise;
      await handleMessage(createEvent('om_ab_manual_cd', chatManual, `/cd ${manualDir}`) as never);
      releaseGetName.resolve('ignored-group-name');
      await msgWhileAutoBinding;
      await promptRan.promise;

      assert.equal(bindings.get(chatManual)?.cwd, manualDir, 'manual /cd must not be overwritten by in-flight auto-bind');
      assert.equal(sentPrompts[0], `${manualDir}::hello manual`);

      // Confirmation send failure must NOT drop both concurrent waiting messages
      const chatNotifyFail = 'oc_autobind_notify_fail';
      let getNameCalls = 0;
      const bothRan = createDeferred();
      const ranTexts: string[] = [];
      chatService.getChatName = (async () => {
        getNameCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return 'autobind-ok-dir';
      }) as typeof chatService.getChatName;
      messageService.sendTextMessage = (async (_c: string, text: string) => {
        if (text.includes('已根据群名自动')) {
          throw new Error('simulated notice send error');
        }
      }) as typeof messageService.sendTextMessage;
      (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
        const agent = new ControllableAgent('ab_fail_notice', opts, () => Date.now());
        agent.onSendMessage = async (text) => {
          ranTexts.push(text);
          if (ranTexts.length === 2) {
            bothRan.resolve();
          }
        };
        return agent;
      };

      await Promise.all([
        handleMessage(createEvent('om_ab_nf_1', chatNotifyFail, 'first waiting') as never),
        handleMessage(createEvent('om_ab_nf_2', chatNotifyFail, 'second waiting') as never),
      ]);
      await bothRan.promise;
      assert.equal(getNameCalls, 1, 'concurrent auto-bind must deduplicate getChatName');
      assert.deepEqual(ranTexts, ['first waiting', 'second waiting']);
    }

    // 4. Expired menu across bound, unbound, invalid-binding chats + '0' + multi-digit + non-digit + post title '1' + window expiry
    {
      const textsByChat = new Map<string, string[]>();
      const agentPrompts: string[] = [];
      const agentRan = createDeferred();
      (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
        const agent = new ControllableAgent(`menu_${opts.chatId}`, opts, () => Date.now());
        agent.onSendMessage = async (text) => {
          agentPrompts.push(`${opts.chatId}:${text}`);
          agentRan.resolve();
        };
        return agent;
      };
      messageService.sendTextMessage = (async (chatId: string, text: string) => {
        const arr = textsByChat.get(chatId) ?? [];
        arr.push(text);
        textsByChat.set(chatId, arr);
      }) as typeof messageService.sendTextMessage;
      messageService.addReaction = (async () => null) as typeof messageService.addReaction;
      messageService.removeReaction = (async () => {}) as typeof messageService.removeReaction;

      const seedExpiredMenu = (chatId: string) => {
        const ctx = menuContext.set(chatId, {
          kind: 'agent',
          title: '选择 Agent',
          items: [{ index: 1, label: 'Codex', action: { type: 'switch_provider', provider: 'codex' } }],
        });
        ctx.expiresAt = Date.now() - 1000;
      };

      // 4a: Bound chat expired menu + '1' -> expired notice, NOT sent to agent
      bindings.set('oc_menu_bound', { cwd: dirA, updatedAt: '2026-12-06T00:00:00.000Z' });
      seedExpiredMenu('oc_menu_bound');
      await handleMessage(createEvent('om_mb_1', 'oc_menu_bound', '1') as never);
      assert.deepEqual(textsByChat.get('oc_menu_bound'), ['上一个菜单已过期，请重新输入命令。']);
      assert.equal(agentPrompts.length, 0);

      // 4b: Unbound group expired menu + '0' -> expired notice (no auto-bind!)
      seedExpiredMenu('oc_menu_unbound');
      await handleMessage(createEvent('om_mu_0', 'oc_menu_unbound', '0') as never);
      assert.deepEqual(textsByChat.get('oc_menu_unbound'), ['上一个菜单已过期，请重新输入命令。']);
      assert.equal(bindings.has('oc_menu_unbound'), false);

      // 4c: Invalid binding group expired menu + multi-digit '12' -> expired notice
      bindings.set('oc_menu_invalid', { cwd: path.join(sandboxRoot, 'missing-dir'), updatedAt: '2026-12-06T00:00:00.000Z' });
      seedExpiredMenu('oc_menu_invalid');
      await handleMessage(createEvent('om_mi_12', 'oc_menu_invalid', '12') as never);
      assert.deepEqual(textsByChat.get('oc_menu_invalid'), ['上一个菜单已过期，请重新输入命令。']);

      // 4d: Post message with title '1' while menu is active must NOT be hijacked as menu selection
      menuContext.set('oc_menu_bound', {
        kind: 'agent',
        title: '选择 Agent',
        items: [{ index: 1, label: 'Codex', action: { type: 'switch_provider', provider: 'codex' } }],
      });
      await handleMessage(createEvent('om_mb_post', 'oc_menu_bound', '1', {
        messageType: 'post',
        rawContent: JSON.stringify({ title: '1', content: [] }),
      }) as never);
      await agentRan.promise;
      assert.deepEqual(agentPrompts, ['oc_menu_bound:1']);

      // 4e: Standalone MenuContextStore releases items on expiry and drops expired tombstone after notice window
      let fakeNow = 1_000_000;
      const store = new MenuContextStore({
        ttlMs: 60_000,
        expiredNoticeWindowMs: 300_000,
        now: () => fakeNow,
      });
      store.set('oc_win', {
        kind: 'agent',
        title: 'Menu',
        items: [{ index: 1, label: 'Codex', action: { type: 'switch_provider', provider: 'codex' } }],
      });
      fakeNow += 61_000; // expired within notice window
      assert.equal(store.get('oc_win'), null, 'get() returns null after TTL');
      assert.equal(store.hasPending('oc_win'), true, 'hasPending() keeps lightweight expired tombstone within window');
      assert.equal((store as any).contexts.size, 0, 'full menu items released immediately on expiry');

      fakeNow += 300_000; // beyond notice window
      assert.equal(store.hasPending('oc_win'), false, 'expired tombstone cleaned up after notice window');
      assert.equal(store.resolve('oc_win', '1'), null);
    }

    // 5. CLIBridge async onResponse + detachProcess mid-delivery skips stale onComplete
    {
      const bridge = new CLIBridge('claude-test', 'sess-1');
      let onCompleteCalled = false;
      const onResponseStarted = createDeferred();
      const releaseOnResponse = createDeferred();

      bridge.setOnResponse(async () => {
        onResponseStarted.resolve();
        await releaseOnResponse.promise;
      });

      const fakeProc = {
        killed: false,
        stdin: { write: () => true },
      } as any;
      bridge.attachProcess(fakeProc);

      const turnPromise = bridge.sendUserMessage('hi', async () => {
        onCompleteCalled = true;
      });

      bridge.handleCLIData(JSON.stringify({
        type: 'assistant',
        message: { id: 'm1', role: 'assistant', model: 'claude', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn' },
        parent_tool_use_id: null,
        session_id: 'sess-1',
      }));
      bridge.handleCLIData(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 10,
        num_turns: 1,
        total_cost_usd: 0,
        session_id: 'sess-1',
      }));

      await onResponseStarted.promise;
      bridge.detachProcess();
      await assert.rejects(turnPromise, /CLI process detached/);

      releaseOnResponse.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(onCompleteCalled, false, 'detached CLIBridge turn must not invoke stale onComplete');
    }

    // 6. ChatWorkloadQueue pauseChat / resumeChat holds dequeue cleanly
    {
      const ran: string[] = [];
      const done = createDeferred();
      const queue = new ChatWorkloadQueue<{ chatId: string; id: string }>({
        describeTask: (t) => ({
          chatId: t.chatId,
          messageId: t.id,
          senderId: 'ou_admin',
          provider: 'codex',
          messageType: 'text',
          textLength: 1,
          imageCount: 0,
          enqueuedAt: Date.now(),
        }),
        processTask: async (t) => {
          ran.push(t.id);
          if (ran.length === 1) {
            done.resolve();
          }
        },
      });

      queue.pauseChat('oc_pause');
      queue.enqueue({ chatId: 'oc_pause', id: 'm1' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(ran, [], 'paused chat must not dequeue tasks');

      queue.resumeChat('oc_pause');
      await done.promise;
      assert.deepEqual(ran, ['m1']);
      await queue.stop();
    }

    // 7. High #1: Auto-bind queued behind commit lock must NOT overwrite earlier manual /cd
    {
      const chatLockRace = 'oc_autobind_lock_race';
      const lockHolderStarted = createDeferred();
      const releaseLockHolder = createDeferred<Array<{ sessionId: string; cwd: string; mtimeMs: number; firstMessage: string }>>();
      const getNameStarted = createDeferred();
      const releaseGetName = createDeferred<string>();
      const promptRan = createDeferred();
      const sentPrompts: string[] = [];
      const notices: string[] = [];

      const origAgyListProvider = (chatManager as any).agySessionListProvider;
      const origResumeTarget = chatManager.resolveResumeTargetBySessionId.bind(chatManager);
      try {
        await chatManager.switchProvider(chatLockRace, 'agy');
        (chatManager as any).agySessionListProvider = async () => {
          lockHolderStarted.resolve();
          return releaseLockHolder.promise;
        };
        chatService.getChatName = (async () => {
          getNameStarted.resolve();
          return releaseGetName.promise;
        }) as typeof chatService.getChatName;
        messageService.sendTextMessage = (async (chatId: string, text: string) => {
          if (chatId === chatLockRace) {
            notices.push(text);
          }
        }) as typeof messageService.sendTextMessage;
        messageService.sendCardMessage = (async () => {}) as typeof messageService.sendCardMessage;
        messageService.addReaction = (async () => null) as typeof messageService.addReaction;
        messageService.removeReaction = (async () => {}) as typeof messageService.removeReaction;
        (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
          const agent = new ControllableAgent(`ab_lock_${opts.chatId}`, opts, () => Date.now());
          agent.onSendMessage = async (text) => {
            sentPrompts.push(`${agent.getCwd()}::${text}`);
            promptRan.resolve();
          };
          return agent;
        };

        // Hold withChatMutationLock(chatLockRace) via an in-flight resumeSession lookup
        const lockHolderPromise = chatManager.resumeSession(chatLockRace, 'nonexistent-lock-holder');
        await lockHolderStarted.promise;

        // Manual /cd queues first behind the lock holder
        const manualCdPromise = handleMessage(createEvent('om_ab_lock_cd', chatLockRace, `/cd ${manualDir}`) as never);
        await new Promise((resolve) => setImmediate(resolve));

        // Incoming message triggers auto-bind while bindingStore still has no entry
        const firstMsgPromise = handleMessage(createEvent('om_ab_lock_msg', chatLockRace, 'hello lock race') as never);
        await getNameStarted.promise;
        releaseGetName.resolve('autobind-must-lose');
        await new Promise((resolve) => setTimeout(resolve, 20));

        // Release lock holder: manual /cd commits first, then bindCwdIfUnbound must see existing binding and skip
        releaseLockHolder.resolve([]);
        await Promise.all([lockHolderPromise, manualCdPromise, firstMsgPromise]);
        await promptRan.promise;

        assert.equal(bindings.get(chatLockRace)?.cwd, manualDir, 'manual /cd must survive queued auto-bind');
        assert.equal(chatManager.getCurrentCwd(chatLockRace), manualDir);
        assert.deepEqual(sentPrompts, [`${manualDir}::hello lock race`]);
        assert.equal(
          notices.some((text) => text.includes('已根据群名自动')),
          false,
          'skipped auto-bind must not send auto-bind confirmation notice',
        );
      } finally {
        (chatManager as any).agySessionListProvider = origAgyListProvider;
        chatManager.resolveResumeTargetBySessionId = origResumeTarget;
      }
    }

    // 8. High #2: Stale /resume <id> must NOT interrupt post-/new task or revert session
    {
      const chatStaleResume = 'oc_stale_resume_race';
      bindings.set(chatStaleResume, { cwd: dirA, updatedAt: '2026-12-06T00:00:00.000Z' });
      await chatManager.switchCwd(chatStaleResume, dirA);

      const lookupStarted = createDeferred();
      const releaseLookup = createDeferred<{ sessionId: string; cwd: string } | null>();
      const newTaskStarted = createDeferred();
      const releaseNewTask = createDeferred();
      const notices: string[] = [];
      let activeNewAgent: ControllableAgent | null = null;

      const origResolveById = chatManager.resolveResumeTargetBySessionId.bind(chatManager);
      const origAgyListProvider = (chatManager as any).agySessionListProvider;
      try {
        await chatManager.switchProvider(chatStaleResume, 'agy');
        (chatManager as any).agySessionListProvider = async () => [
          { sessionId: 'sess-stale-old', cwd: dirA, mtimeMs: Date.now(), firstMessage: 'old' },
        ];
        chatManager.resolveResumeTargetBySessionId = (async (chatId: string, sessionId: string) => {
          if (chatId === chatStaleResume && sessionId === 'sess-stale-old') {
            lookupStarted.resolve();
            return releaseLookup.promise;
          }
          return origResolveById(chatId, sessionId);
        }) as typeof chatManager.resolveResumeTargetBySessionId;

        messageService.sendTextMessage = (async (chatId: string, text: string) => {
          if (chatId === chatStaleResume) {
            notices.push(text);
          }
        }) as typeof messageService.sendTextMessage;
        messageService.sendCardMessage = (async () => {}) as typeof messageService.sendCardMessage;
        messageService.addReaction = (async () => null) as typeof messageService.addReaction;
        messageService.removeReaction = (async () => {}) as typeof messageService.removeReaction;

        (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
          const agent = new ControllableAgent(`sr_${opts.resumeSessionId ?? 'new'}`, opts, () => Date.now());
          agent.onSendMessage = async () => {
            activeNewAgent = agent;
            newTaskStarted.resolve();
            await releaseNewTask.promise;
          };
          return agent;
        };

        // Start /resume sess-stale-old and pause its lookup
        const staleResumePromise = handleMessage(
          createEvent('om_sr_resume', chatStaleResume, '/resume sess-stale-old') as never,
        );
        await lookupStarted.promise;

        // Run /new and start a new task while stale /resume lookup is still pending
        await handleMessage(createEvent('om_sr_new', chatStaleResume, '/new') as never);
        await handleMessage(createEvent('om_sr_task', chatStaleResume, 'new task after reset') as never);
        await newTaskStarted.promise;
        assert.ok(activeNewAgent, 'new task should have started on fresh agent');

        // Release stale /resume lookup
        releaseLookup.resolve({ sessionId: 'sess-stale-old', cwd: dirA });
        await staleResumePromise;

        assert.equal((activeNewAgent as ControllableAgent).interruptCalls, 0, 'stale /resume must not interrupt post-/new task');
        assert.equal((activeNewAgent as ControllableAgent).destroyCalls, 0, 'stale /resume must not destroy post-/new agent');
        assert.equal(
          notices.includes('会话已切换，本次恢复已取消。'),
          true,
          'stale /resume must report cancellation notice',
        );

        // Also verify lock-level expectedControlGeneration check in ChatManager.resumeSession directly
        const staleGen = chatManager.getControlGeneration(chatStaleResume) - 1;
        let beforeCommitCalled = false;
        const lockCancelResult = await chatManager.resumeSession(chatStaleResume, 'sess-stale-old', {
          expectedCwd: dirA,
          expectedControlGeneration: staleGen,
          beforeCommit: () => {
            beforeCommitCalled = true;
            return 0;
          },
        });
        assert.equal(lockCancelResult, '会话已切换，本次恢复已取消。');
        assert.equal(beforeCommitCalled, false, 'stale resumeSession must cancel before calling beforeCommit');

        releaseNewTask.resolve();
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        chatManager.resolveResumeTargetBySessionId = origResolveById;
        (chatManager as any).agySessionListProvider = origAgyListProvider;
      }
    }
  } finally {
    config.agent.workRoot = origWorkRoot;
    chatBindingStore.get = origBindingGet;
    chatBindingStore.set = origBindingSet;
    chatBindingStore.getChatState = origBindingGetState;
    chatBindingStore.setChatState = origBindingSetState;
    chatService.getChatName = origChatName;
    messageService.sendTextMessage = origSendText;
    messageService.sendCardMessage = origSendCard;
    messageService.addReaction = origAddReaction;
    messageService.removeReaction = origRemoveReaction;
    (chatManager as any).agentFactory = origAgentFactory;
    menuContext.clear('oc_menu_bound');
    menuContext.clear('oc_menu_unbound');
    menuContext.clear('oc_menu_invalid');
  }
}

let testSuiteCompleted = false;

process.on('beforeExit', (code) => {
  if (code === 0 && !testSuiteCompleted) {
    console.error('batch1-session-concurrency-and-delivery.test.ts exited prematurely!');
    process.exit(1);
  }
});

async function testFeishuBusinessCodeHandling(): Promise<void> {
  const origGetClient = feishuClient.getClient.bind(feishuClient);
  const { store } = createMemoryBindingStore();

  try {
    // 1. HTTP 200 { code: 230020 } triggers rate-limit retry and succeeds on retry
    {
      const calls: Array<{ msgType: string; content: string }> = [];
      let interactiveAttempt = 0;

      feishuClient.getClient = (() => ({
        im: {
          message: {
            create: async (payload: { data: { msg_type: string; content: string } }) => {
              calls.push({ msgType: payload.data.msg_type, content: payload.data.content });
              if (payload.data.msg_type === 'interactive') {
                interactiveAttempt += 1;
                if (interactiveAttempt === 1) {
                  return { code: 230020, msg: 'rate limit' };
                }
                return { code: 0, data: { message_id: 'om_card_retry_ok' } };
              }
              return { code: 0, data: { message_id: 'om_text_ok' } };
            },
          },
          messageReaction: {
            create: async () => ({ code: 231003, msg: 'reaction failed' }),
            delete: async () => ({ code: 0 }),
          },
        },
      })) as unknown as typeof feishuClient.getClient;

      const manager = new ChatManager({
        bindingStore: store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        rateLimitRetryBaseDelayMs: 5,
        maxRateLimitRetries: 2,
        chunkDelayMs: 0,
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent('feishu_code_retry', opts, () => Date.now());
          agent.onSendMessage = async () => {
            await agent.responseCb?.('rate-limited card reply');
          };
          return agent;
        },
      });
      await manager.sendMessage('oc_sdk_rate_limit', 'hi');

      const interactiveCalls = calls.filter((c) => c.msgType === 'interactive');
      assert.equal(interactiveCalls.length, 2, 'non-zero code 230020 must trigger card retry instead of silent success');
      assert.equal(
        calls.some((c) => c.msgType === 'text' && c.content.includes('rate-limited card reply')),
        false,
        'succeeded card retry must not fall back to plain text',
      );

      // addReaction non-zero business code returns null cleanly
      const reactionId = await messageService.addReaction('om_rx', 'Typing');
      assert.equal(reactionId, null);
      await manager.stop();
    }

    // 2. Non-rate-limit card business error { code: 230099 } falls back to plain text without rate-limit retry
    {
      const calls: Array<{ msgType: string; content: string }> = [];
      feishuClient.getClient = (() => ({
        im: {
          message: {
            create: async (payload: { data: { msg_type: string; content: string } }) => {
              calls.push({ msgType: payload.data.msg_type, content: payload.data.content });
              if (payload.data.msg_type === 'interactive') {
                return { code: 230099, msg: 'invalid card content' };
              }
              return { code: 0, data: { message_id: 'om_fallback_ok' } };
            },
          },
        },
      })) as unknown as typeof feishuClient.getClient;

      await assert.rejects(
        () => messageService.sendCardMessage('oc_sdk_err_direct', 'test'),
        (err: unknown) => err instanceof FeishuApiError && err.code === 230099 && err.msg === 'invalid card content',
      );
      calls.length = 0;

      const manager = new ChatManager({
        bindingStore: store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        rateLimitRetryBaseDelayMs: 5,
        maxRateLimitRetries: 2,
        chunkDelayMs: 0,
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent('feishu_code_fallback', opts, () => Date.now());
          agent.onSendMessage = async () => {
            await agent.responseCb?.('fallback body text');
          };
          return agent;
        },
      });
      await manager.sendMessage('oc_sdk_fallback', 'hi');

      assert.equal(calls.filter((c) => c.msgType === 'interactive').length, 1, 'non-rate-limit error must not retry card');
      assert.equal(
        calls.some((c) => c.msgType === 'text' && c.content.includes('fallback body text')),
        true,
        'card business error must fall back to plain text',
      );
      await manager.stop();
    }

    // 3. Persistent non-zero business errors on both card and text trigger delivery failure notice
    {
      const calls: Array<{ msgType: string; content: string }> = [];
      let textAttempts = 0;
      feishuClient.getClient = (() => ({
        im: {
          message: {
            create: async (payload: { data: { msg_type: string; content: string } }) => {
              calls.push({ msgType: payload.data.msg_type, content: payload.data.content });
              if (payload.data.msg_type === 'interactive') {
                return { code: 230099, msg: 'card rejected' };
              }
              if (payload.data.content.includes('新会话已创建')) {
                return { code: 0, data: { message_id: 'om_sess_notice' } };
              }
              textAttempts += 1;
              if (textAttempts === 1) {
                return { code: 230001, msg: 'text rejected' };
              }
              return { code: 0, data: { message_id: 'om_failure_notice' } };
            },
          },
        },
      })) as unknown as typeof feishuClient.getClient;

      const manager = new ChatManager({
        bindingStore: store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        rateLimitRetryBaseDelayMs: 5,
        maxRateLimitRetries: 1,
        chunkDelayMs: 0,
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent('feishu_code_all_fail', opts, () => Date.now());
          agent.onSendMessage = async () => {
            await agent.responseCb?.('undeliverable body');
          };
          return agent;
        },
      });
      await manager.sendMessage('oc_sdk_all_fail', 'hi');

      assert.equal(
        calls.some((c) => c.msgType === 'text' && c.content.includes('回复发送失败，请稍后重试。')),
        true,
        'failed card + failed text business codes must send delivery failure notice',
      );
      await manager.stop();
    }
  } finally {
    feishuClient.getClient = origGetClient;
  }
}

async function testTransportTimeoutIdempotencyAndLateReaction(): Promise<void> {
  const origGetClient = feishuClient.getClient.bind(feishuClient);
  const { store } = createMemoryBindingStore();

  try {
    // 1. Verify Axios request interceptor injects signal & remaining timeout from request context
    {
      const realClient = origGetClient();
      const requestHandlers = ((realClient.httpInstance as any)?.interceptors?.request?.handlers ?? []) as Array<{
        fulfilled?: (cfg: any) => any;
      }>;
      const contextInterceptor = requestHandlers.find((h) => typeof h?.fulfilled === 'function' && h.fulfilled.toString().includes('requestContextStorage'));
      assert.ok(contextInterceptor?.fulfilled, 'FeishuClient must register request context interceptor on httpInstance');

      const controller = new AbortController();
      const deadlineAt = Date.now() + 2500;
      await feishuClient.runWithRequestContext({ deadlineAt, signal: controller.signal }, async () => {
        const cfg = contextInterceptor.fulfilled!({ headers: {}, timeout: 30_000 });
        assert.equal(cfg.signal, controller.signal, 'interceptor must attach AbortSignal');
        assert.ok(cfg.timeout > 0 && cfg.timeout <= 2500, `interceptor must clamp timeout to remaining deadline (got ${cfg.timeout})`);
      });
    }

    // 2. Card & chunk rate-limit retries reuse identical uuid; distinct chunks use distinct uuids
    {
      const recorded: Array<{ msgType: string; uuid?: string; content: string }> = [];
      let cardAttempt = 0;
      let chunk1Attempt = 0;

      feishuClient.getClient = (() => ({
        im: {
          message: {
            create: async (payload: { data: { msg_type: string; uuid?: string; content: string } }) => {
              recorded.push({
                msgType: payload.data.msg_type,
                uuid: payload.data.uuid,
                content: payload.data.content,
              });
              if (payload.data.msg_type === 'interactive') {
                cardAttempt += 1;
                if (cardAttempt === 1) {
                  return { code: 230020, msg: 'rate limit' };
                }
                return { code: 0, data: { message_id: 'om_card_idemp_ok' } };
              }
              if (payload.data.content.includes('AAAA')) {
                chunk1Attempt += 1;
                if (chunk1Attempt === 1) {
                  return { code: 230020, msg: 'rate limit' };
                }
              }
              return { code: 0, data: { message_id: 'om_chunk_ok' } };
            },
          },
        },
      })) as unknown as typeof feishuClient.getClient;

      let replyText = 'short card reply';
      const manager = new ChatManager({
        bindingStore: store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        deliveryTimeoutMs: 500,
        rateLimitRetryBaseDelayMs: 5,
        maxRateLimitRetries: 2,
        chunkDelayMs: 0,
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent('idemp_agent', opts, () => Date.now());
          agent.onSendMessage = async () => {
            await agent.responseCb?.(replyText);
          };
          return agent;
        },
      });

      await manager.sendMessage('oc_idemp', 'm1');
      const cardCalls = recorded.filter((c) => c.msgType === 'interactive');
      assert.equal(cardCalls.length, 2);
      assert.ok(cardCalls[0].uuid && cardCalls[0].uuid.length <= 50, 'card send must pass Feishu uuid');
      assert.equal(cardCalls[0].uuid, cardCalls[1].uuid, 'card rate-limit retry must reuse same uuid');

      recorded.length = 0;
      replyText = `${'A'.repeat(4000)}${'B'.repeat(500)}`; // 2 chunks
      await manager.sendMessage('oc_idemp', 'm2');
      const chunk1Calls = recorded.filter((c) => c.content.includes('AAAA'));
      const chunk2Calls = recorded.filter((c) => c.content.includes('BBBB'));
      assert.equal(chunk1Calls.length, 2);
      assert.equal(chunk2Calls.length, 1);
      assert.ok(chunk1Calls[0].uuid, 'chunk 1 must pass uuid');
      assert.equal(chunk1Calls[0].uuid, chunk1Calls[1].uuid, 'chunk 1 retry must reuse same uuid');
      assert.notEqual(chunk1Calls[0].uuid, chunk2Calls[0].uuid, 'distinct chunks must use distinct uuids');
      await manager.stop();
    }

    // 3. Card timeout aborts transport AbortSignal and skips plain-text body duplication even if request resolves late
    {
      let capturedSignal: AbortSignal | undefined;
      const lateCardResolve = createDeferred<{ code: number }>();
      const textBodies: string[] = [];

      feishuClient.getClient = (() => ({
        im: {
          message: {
            create: async (payload: { data: { msg_type: string; content: string } }) => {
              if (payload.data.msg_type === 'interactive') {
                capturedSignal = feishuClient.getCurrentRequestContext()?.signal;
                return lateCardResolve.promise;
              }
              textBodies.push(payload.data.content);
              return { code: 0, data: { message_id: 'om_txt' } };
            },
          },
        },
      })) as unknown as typeof feishuClient.getClient;

      const manager = new ChatManager({
        bindingStore: store,
        defaultCwd: sandboxRoot,
        defaultProvider: 'codex',
        deliveryTimeoutMs: 35,
        chunkDelayMs: 0,
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent('timeout_abort_agent', opts, () => Date.now());
          agent.onSendMessage = async () => {
            await agent.responseCb?.('DO NOT DUPLICATE BODY');
          };
          return agent;
        },
      });

      await manager.sendMessage('oc_timeout_abort', 'm1');
      assert.equal(capturedSignal?.aborted, true, 'delivery timeout must abort transport AbortSignal');
      assert.equal(
        textBodies.some((body) => body.includes('DO NOT DUPLICATE BODY')),
        false,
        'timed-out card must NOT fall back to duplicate plain-text body',
      );
      assert.equal(
        textBodies.some((body) => body.includes('回复发送超时')),
        true,
        'timed-out card should notify user with concise timeout hint',
      );

      // Late resolution of the timed-out card must not throw unhandled errors
      lateCardResolve.resolve({ code: 0 });
      await new Promise((resolve) => setImmediate(resolve));
      await manager.stop();
    }

    // 4. Late-arriving addReaction after timeout compensates by calling removeReaction
    {
      let capturedSignal: AbortSignal | undefined;
      const lateReaction = createDeferred<{ code: number; data: { reaction_id: string } }>();
      const removedReactions: Array<{ messageId: string; reactionId: string }> = [];
      const removeCalled = createDeferred();

      feishuClient.getClient = (() => ({
        im: {
          messageReaction: {
            create: async () => {
              capturedSignal = feishuClient.getCurrentRequestContext()?.signal;
              return lateReaction.promise;
            },
            delete: async (payload: { path: { message_id: string; reaction_id: string } }) => {
              removedReactions.push({
                messageId: payload.path.message_id,
                reactionId: payload.path.reaction_id,
              });
              removeCalled.resolve();
              return { code: 0 };
            },
          },
        },
      })) as unknown as typeof feishuClient.getClient;

      const reactionId = await messageService.addReaction('om_late_typing', 'Typing', 25);
      assert.equal(reactionId, null, 'timed-out addReaction should return null');
      assert.equal(capturedSignal?.aborted, true, 'timed-out addReaction must abort transport signal');

      lateReaction.resolve({ code: 0, data: { reaction_id: 'rx_late_999' } });
      await removeCalled.promise;
      assert.deepEqual(removedReactions, [{ messageId: 'om_late_typing', reactionId: 'rx_late_999' }]);
    }
  } finally {
    feishuClient.getClient = origGetClient;
  }
}

async function testRetryableDestroyAndStopIsolation(): Promise<void> {
  // 1. Real CodexAgent + CodexMinimalSession retries underlying process.stop() after first failure
  {
    const agent = new CodexAgent('oc_codex_retry', sandboxRoot);
    const session = (agent as any).session;
    let stopCalls = 0;
    let onErrorCalls = 0;
    agent.onError(() => {
      onErrorCalls += 1;
    });
    session.state = 'ready';
    session.appServerProcess = {
      stop: async () => {
        stopCalls += 1;
        if (stopCalls === 1) {
          throw new Error('codex stop transient failure');
        }
        return null;
      },
    };

    await assert.rejects(() => agent.destroy(new Error('fatal turn')), /codex stop transient failure/);
    assert.equal(stopCalls, 1);
    assert.equal(onErrorCalls, 1);
    assert.equal(agent.isAlive(), false);
    assert.ok(session.appServerProcess, 'CodexMinimalSession must preserve process handle after failed stop');

    await agent.destroy(new Error('should not re-fire'));
    assert.equal(stopCalls, 2, 'second CodexAgent.destroy() must retry underlying process.stop()');
    assert.equal(onErrorCalls, 1, 'retry destroy must not re-fire onError callback');
    assert.equal(session.appServerProcess, null);

    await agent.destroy();
    assert.equal(stopCalls, 2, 'third CodexAgent.destroy() after success must be a no-op');
  }

  // 2. Real AgyAgent + AgyAcpSession retries underlying process.stop() after first failure
  {
    const agent = new AgyAgent('oc_agy_retry', sandboxRoot);
    const session = (agent as any).session;
    let stopCalls = 0;
    let onErrorCalls = 0;
    agent.onError(() => {
      onErrorCalls += 1;
    });
    session.state = 'ready';
    session.acpProcess = {
      stop: async () => {
        stopCalls += 1;
        if (stopCalls === 1) {
          throw new Error('agy stop transient failure');
        }
        return null;
      },
    };

    await assert.rejects(() => agent.destroy(new Error('agy boom')), /agy stop transient failure/);
    assert.equal(stopCalls, 1);
    assert.equal(onErrorCalls, 1);
    assert.equal(agent.isAlive(), false);
    assert.ok(session.acpProcess, 'AgyAcpSession must preserve process handle after failed stop');

    await agent.destroy(new Error('should not re-fire'));
    assert.equal(stopCalls, 2, 'second AgyAgent.destroy() must retry underlying process.stop()');
    assert.equal(onErrorCalls, 1, 'retry destroy must not re-fire onError callback');
    assert.equal(session.acpProcess, null);

    await agent.destroy();
    assert.equal(stopCalls, 2, 'third AgyAgent.destroy() after success must be a no-op');
  }

  // 3. Real Claude Agent retries launcher.kill() after first failure without spawning real binary
  {
    const origStart = CLILauncher.prototype.start;
    const origGetProcess = CLILauncher.prototype.getProcess;
    const origKill = CLILauncher.prototype.kill;
    let killCalls = 0;
    let onErrorCalls = 0;
    try {
      CLILauncher.prototype.start = function () {};
      CLILauncher.prototype.getProcess = function () {
        return { killed: false, stdin: { write: () => true } } as any;
      };
      CLILauncher.prototype.kill = async function () {
        killCalls += 1;
        if (killCalls === 1) {
          throw new Error('claude kill transient failure');
        }
      };

      const agent = new ClaudeAgent('oc_claude_retry', sandboxRoot);
      agent.onError(() => {
        onErrorCalls += 1;
      });

      await assert.rejects(() => agent.destroy(new Error('claude boom')), /claude kill transient failure/);
      assert.equal(killCalls, 1);
      assert.equal(onErrorCalls, 1);

      await agent.destroy(new Error('should not re-fire'));
      assert.equal(killCalls, 2, 'second Claude Agent.destroy() must retry launcher.kill()');
      assert.equal(onErrorCalls, 1, 'retry destroy must not re-fire onError callback');

      await agent.destroy();
      assert.equal(killCalls, 2, 'third Claude Agent.destroy() after success must be a no-op');
    } finally {
      CLILauncher.prototype.start = origStart;
      CLILauncher.prototype.getProcess = origGetProcess;
      CLILauncher.prototype.kill = origKill;
    }
  }

  // 4. ChatManager.stop() isolates per-agent destroy failures so remaining active and leftover agents still close
  {
    const { store } = createMemoryBindingStore();
    const destroyCounts = new Map<string, number>();

    const manager = new ChatManager({
      bindingStore: store,
      defaultCwd: sandboxRoot,
      defaultProvider: 'codex',
      sessionDecisionNotifier: async () => {},
      agentFactory: (opts) => {
        const agent = new ControllableAgent(`stop_${opts.chatId}`, opts, () => Date.now());
        agent.onDestroy = async () => {
          const count = (destroyCounts.get(opts.chatId) ?? 0) + 1;
          destroyCounts.set(opts.chatId, count);
          if (opts.chatId === 'oc_stop_fail_first' && count === 1) {
            throw new Error('active agent 1 destroy rejected');
          }
          if (opts.chatId === 'oc_stop_prev_failed' && count === 1) {
            throw new Error('detached agent initial destroy rejected');
          }
        };
        return agent;
      },
    });

    await manager.sendMessage('oc_stop_prev_failed', 'hi');
    await manager.reset('oc_stop_prev_failed'); // puts agent into failedDestroyAgents (count=1)

    await manager.sendMessage('oc_stop_fail_first', 'hi');
    await manager.sendMessage('oc_stop_healthy_second', 'hi');

    await manager.stop();
    assert.equal(destroyCounts.get('oc_stop_fail_first'), 1, 'first active agent destroy attempted');
    assert.equal(
      destroyCounts.get('oc_stop_healthy_second'),
      1,
      'second active agent MUST still be destroyed even when first active agent fails',
    );
    assert.equal(
      destroyCounts.get('oc_stop_prev_failed'),
      2,
      'previously failed detached agent MUST still be retried even when active agent fails',
    );

    // Second stop() retries the active agent that failed on the first stop()
    await manager.stop();
    assert.equal(destroyCounts.get('oc_stop_fail_first'), 2, 'failed active agent retained for retry on subsequent stop()');
  }
}

async function testMedium126ConcurrencyPersistenceAndShutdown(): Promise<void> {
  const dirA = path.join(sandboxRoot, 'm126-a');
  const dirB = path.join(sandboxRoot, 'm126-b');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  // 1. Medium #2: Real ChatBindingStore atomic setBindingAndChatState + EACCES on binding write does NOT orphan agent
  {
    const bindingsFile = path.join(sandboxRoot, 'm2-bindings.json');
    const realStore = new RealChatBindingStore(bindingsFile);
    const created: ControllableAgent[] = [];
    const manager = new ChatManager({
      bindingStore: realStore,
      defaultCwd: dirA,
      defaultProvider: 'agy',
      agySessionListProvider: async () => [
        { sessionId: 'sess-dir-b', cwd: dirB, mtimeMs: Date.now(), firstMessage: 'b', filePath: '' },
      ],
      sessionDecisionNotifier: async () => {},
      agentFactory: (opts) => {
        const agent = new ControllableAgent(`m2_${created.length + 1}`, opts, () => Date.now());
        created.push(agent);
        return agent;
      },
    });

    // Normal atomic resume commits both binding and chatState together in real file store
    const resumeMsg = await manager.resumeSession('oc_m2_atomic', 'sess-dir-b', { expectedCwd: dirB });
    assert.match(resumeMsg, /sess-dir-b/);
    assert.equal(realStore.get('oc_m2_atomic')?.cwd, dirB);
    assert.equal(realStore.getChatState('oc_m2_atomic')?.sessionId, 'sess-dir-b');
    await manager.stop();

    // EACCES during switchCwd & resumeSession must NOT detach/orphan active agent or bump generation
    const { store: failStore } = createMemoryBindingStore();
    let failWrites = false;
    const origSet = failStore.set.bind(failStore);
    failStore.set = ((chatId: string, cwd: string) => {
      if (failWrites) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origSet(chatId, cwd);
    }) as typeof failStore.set;

    const trackedAgents: ControllableAgent[] = [];
    const managerFail = new ChatManager({
      bindingStore: failStore,
      defaultCwd: dirA,
      defaultProvider: 'agy',
      agySessionListProvider: async () => [
        { sessionId: 'sess-eacces-b', cwd: dirB, mtimeMs: Date.now(), firstMessage: 'b', filePath: '' },
      ],
      sessionDecisionNotifier: async () => {},
      agentFactory: (opts) => {
        const agent = new ControllableAgent(`m2_eacces_${trackedAgents.length + 1}`, opts, () => Date.now());
        trackedAgents.push(agent);
        return agent;
      },
    });

    await managerFail.sendMessage('oc_m2_eacces', 'start active agent');
    assert.equal(trackedAgents.length, 1);
    const activeAgent = trackedAgents[0];
    const genBefore = managerFail.getControlGeneration('oc_m2_eacces');

    failWrites = true;
    await assert.rejects(() => managerFail.switchCwd('oc_m2_eacces', dirB), /EACCES/);
    assert.equal(managerFail.getControlGeneration('oc_m2_eacces'), genBefore, 'failed switchCwd must not bump generation');
    assert.equal(managerFail.getCurrentCwd('oc_m2_eacces'), dirA, 'failed switchCwd must preserve current cwd');
    assert.equal(activeAgent.destroyCalls, 0, 'failed switchCwd must keep active agent attached');

    let beforeCommitCalled = false;
    await assert.rejects(
      () => managerFail.resumeSession('oc_m2_eacces', 'sess-eacces-b', {
        expectedCwd: dirB,
        beforeCommit: () => {
          beforeCommitCalled = true;
          return 0;
        },
      }),
      /EACCES/,
    );
    assert.equal(beforeCommitCalled, false, 'failed resume persistence must abort before clearing queue');
    assert.equal(managerFail.getControlGeneration('oc_m2_eacces'), genBefore);

    // Crucial check: stop() MUST destroy the active agent (not orphaned!)
    await managerFail.stop();
    assert.equal(activeAgent.destroyCalls, 1, 'stop() must still destroy agent after failed binding write');
  }

  // 2. Medium #1: Lock-scoped same-cwd / same-provider checks still run beforeCommit when prior lock holder changed state
  {
    const origWorkRoot = config.agent.workRoot;
    const origBindingGet = chatBindingStore.get.bind(chatBindingStore);
    const origBindingSet = chatBindingStore.set.bind(chatBindingStore);
    const origBindingGetState = chatBindingStore.getChatState.bind(chatBindingStore);
    const origBindingSetState = chatBindingStore.setChatState.bind(chatBindingStore);
    const origSendText = messageService.sendTextMessage.bind(messageService);
    const origSendCard = messageService.sendCardMessage.bind(messageService);
    const origAddReaction = messageService.addReaction.bind(messageService);
    const origRemoveReaction = messageService.removeReaction.bind(messageService);
    const origAgentFactory = (chatManager as any).agentFactory;
    const origAgyListProvider = (chatManager as any).agySessionListProvider;

    const bindings = new Map<string, ChatBinding>();
    const states = new Map<string, PersistedChatState>();

    try {
      config.agent.workRoot = sandboxRoot;
      chatBindingStore.get = ((chatId: string) => bindings.get(chatId) ?? null) as typeof chatBindingStore.get;
      chatBindingStore.set = ((chatId: string, cwd: string) => {
        const b = { cwd, updatedAt: new Date().toISOString() };
        bindings.set(chatId, b);
        return b;
      }) as typeof chatBindingStore.set;
      chatBindingStore.getChatState = ((chatId: string) => states.get(chatId) ?? null) as typeof chatBindingStore.getChatState;
      chatBindingStore.setChatState = ((chatId: string, input: PersistedChatStateInput) => {
        const s: PersistedChatState = { ...input, updatedAt: new Date().toISOString() };
        states.set(chatId, s);
        return s;
      }) as typeof chatBindingStore.setChatState;

      const chatId = 'oc_m1_same_cwd_race';
      bindings.set(chatId, { cwd: sandboxRoot, updatedAt: new Date().toISOString() });
      await chatManager.switchCwd(chatId, sandboxRoot);
      await chatManager.switchProvider(chatId, 'agy');

      const resumeLookupStarted = createDeferred();
      const releaseResumeLookup = createDeferred<Array<{ sessionId: string; cwd: string; mtimeMs: number; firstMessage: string }>>();
      const destroyStarted = createDeferred();
      const releaseDestroy = createDeferred();
      const cardMessages: string[] = [];
      const textMessages: string[] = [];

      messageService.sendTextMessage = (async (c: string, text: string) => {
        if (c === chatId) {
          textMessages.push(text);
        }
      }) as typeof messageService.sendTextMessage;
      messageService.sendCardMessage = (async (c: string, md: string) => {
        if (c === chatId) {
          cardMessages.push(md);
        }
      }) as typeof messageService.sendCardMessage;
      messageService.addReaction = (async () => null) as typeof messageService.addReaction;
      messageService.removeReaction = (async () => {}) as typeof messageService.removeReaction;

      // Seed an active agent whose destroy pauses right after /resume commits dirB
      (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
        const agent = new ControllableAgent(`m1_${opts.cwd}`, opts, () => Date.now());
        agent.onDestroy = async () => {
          destroyStarted.resolve();
          await releaseDestroy.promise;
        };
        return agent;
      };
      await chatManager.sendMessage(chatId, 'seed active agent in root');

      let listCallCount = 0;
      (chatManager as any).agySessionListProvider = async () => {
        listCallCount += 1;
        if (listCallCount === 1) {
          resumeLookupStarted.resolve();
          return releaseResumeLookup.promise;
        }
        return [{ sessionId: 'sess-m1-b', cwd: dirB, mtimeMs: Date.now(), firstMessage: 'b' }];
      };

      // Step 1: /resume holds withChatMutationLock waiting for history validation
      const resumePromise = chatManager.resumeSession(chatId, 'sess-m1-b', { expectedCwd: dirB });
      await resumeLookupStarted.promise;

      // Step 2: /cd . arrives while cwd is STILL sandboxRoot outside the lock -> must NOT bypass lock-scoped switch prep!
      const cdDotPromise = handleMessage(createEvent('om_m1_cd_dot', chatId, '/cd .') as never);
      await new Promise((resolve) => setImmediate(resolve));

      // Step 3: /resume commits dirB and pauses in old agent destroy; enqueue a normal message now (targeting dirB)
      releaseResumeLookup.resolve([{ sessionId: 'sess-m1-b', cwd: dirB, mtimeMs: Date.now(), firstMessage: 'b' }]);
      await destroyStarted.promise;
      await handleMessage(createEvent('om_m1_queued', chatId, 'queued before cd dot commits') as never);

      // Step 4: Release /resume destroy -> /cd . acquires lock, sees dirB -> sandboxRoot, clears queued message and reports droppedCount=1!
      releaseDestroy.resolve();
      await Promise.all([resumePromise, cdDotPromise]);

      assert.equal(chatManager.getCurrentCwd(chatId), sandboxRoot);
      assert.equal(
        cardMessages.some((md) => md.includes('已清空 1 条排队消息。'))
          || textMessages.some((t) => t.includes('已清空 1 条排队消息。')),
        true,
        '/cd . transitioning dirB -> root must clear queued message inside lock and report droppedCount=1',
      );

      // Also verify switchProvider inside-lock check directly
      const { store: provStore } = createMemoryBindingStore();
      let prov1DestroyGate = createDeferred();
      const prov1DestroyStarted = createDeferred();
      const provManager = new ChatManager({
        bindingStore: provStore,
        defaultCwd: dirA,
        defaultProvider: 'codex',
        sessionDecisionNotifier: async () => {},
        agentFactory: (opts) => {
          const agent = new ControllableAgent(`prov_${opts.provider}`, opts, () => Date.now());
          agent.onDestroy = async () => {
            prov1DestroyStarted.resolve();
            await prov1DestroyGate.promise;
          };
          return agent;
        },
      });
      await provManager.sendMessage('oc_m1_prov', 'seed');
      const switchToAgy = provManager.switchProvider('oc_m1_prov', 'agy');
      await prov1DestroyStarted.promise;
      let secondBeforeCommitCalled = false;
      const switchBackToCodex = provManager.switchProvider('oc_m1_prov', 'codex', {
        beforeCommit: () => {
          secondBeforeCommitCalled = true;
          return 1;
        },
      });
      prov1DestroyGate.resolve();
      await Promise.all([switchToAgy, switchBackToCodex]);
      assert.equal(secondBeforeCommitCalled, true, 'switchProvider back to codex after agy must invoke beforeCommit inside lock');
      await provManager.stop();
    } finally {
      config.agent.workRoot = origWorkRoot;
      chatBindingStore.get = origBindingGet;
      chatBindingStore.set = origBindingSet;
      chatBindingStore.getChatState = origBindingGetState;
      chatBindingStore.setChatState = origBindingSetState;
      messageService.sendTextMessage = origSendText;
      messageService.sendCardMessage = origSendCard;
      messageService.addReaction = origAddReaction;
      messageService.removeReaction = origRemoveReaction;
      (chatManager as any).agentFactory = origAgentFactory;
      (chatManager as any).agySessionListProvider = origAgyListProvider;
    }
  }

  // 3. Medium #6 (Queue unit): stop() waits for active runWithChatPaused and cancels paused queued tasks
  {
    const ran: string[] = [];
    const queue = new ChatWorkloadQueue<{ chatId: string; id: string }>({
      describeTask: (t) => ({
        chatId: t.chatId,
        messageId: t.id,
        senderId: 'ou_admin',
        provider: 'codex',
        messageType: 'text',
        textLength: 1,
        imageCount: 0,
        enqueuedAt: Date.now(),
      }),
      processTask: async (t) => {
        ran.push(t.id);
      },
    });

    const controlStarted = createDeferred();
    const releaseControl = createDeferred();
    let controlFinished = false;
    const controlPromise = queue.runWithChatPaused('oc_m6_q', async () => {
      controlStarted.resolve();
      await releaseControl.promise;
      controlFinished = true;
    });
    await controlStarted.promise;

    queue.enqueue({ chatId: 'oc_m6_q', id: 'm_paused_1' });
    assert.equal(queue.getTotalQueuedMessages(), 1);

    let stopDone = false;
    const stopPromise = queue.stop().then(() => {
      stopDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(stopDone, false, 'queue.stop() must wait for active runWithChatPaused control switch');
    assert.equal(queue.getTotalQueuedMessages(), 0, 'queue.stop() must explicitly cancel unstarted paused tasks');

    releaseControl.resolve();
    await Promise.all([controlPromise, stopPromise]);
    assert.equal(controlFinished, true);
    assert.deepEqual(ran, [], 'cancelled paused task must not run after stop()');
  }

  // 4. Medium #6 (Real handler integration — runs LAST because stopMessageHandling closes acceptingMessages)
  {
    const origWorkRoot = config.agent.workRoot;
    const origBindingGet = chatBindingStore.get.bind(chatBindingStore);
    const origBindingSet = chatBindingStore.set.bind(chatBindingStore);
    const origBindingGetState = chatBindingStore.getChatState.bind(chatBindingStore);
    const origBindingSetState = chatBindingStore.setChatState.bind(chatBindingStore);
    const origSendText = messageService.sendTextMessage.bind(messageService);
    const origSendCard = messageService.sendCardMessage.bind(messageService);
    const origAddReaction = messageService.addReaction.bind(messageService);
    const origRemoveReaction = messageService.removeReaction.bind(messageService);
    const origAgentFactory = (chatManager as any).agentFactory;

    const bindings = new Map<string, ChatBinding>();
    const states = new Map<string, PersistedChatState>();

    try {
      config.agent.workRoot = sandboxRoot;
      chatBindingStore.get = ((chatId: string) => bindings.get(chatId) ?? null) as typeof chatBindingStore.get;
      chatBindingStore.set = ((chatId: string, cwd: string) => {
        const b = { cwd, updatedAt: new Date().toISOString() };
        bindings.set(chatId, b);
        return b;
      }) as typeof chatBindingStore.set;
      chatBindingStore.getChatState = ((chatId: string) => states.get(chatId) ?? null) as typeof chatBindingStore.getChatState;
      chatBindingStore.setChatState = ((chatId: string, input: PersistedChatStateInput) => {
        const s: PersistedChatState = { ...input, updatedAt: new Date().toISOString() };
        states.set(chatId, s);
        return s;
      }) as typeof chatBindingStore.setChatState;
      messageService.sendTextMessage = (async () => {}) as typeof messageService.sendTextMessage;
      messageService.sendCardMessage = (async () => {}) as typeof messageService.sendCardMessage;
      messageService.addReaction = (async () => null) as typeof messageService.addReaction;
      messageService.removeReaction = (async () => {}) as typeof messageService.removeReaction;

      const chatId = 'oc_m6_handler_stop';
      bindings.set(chatId, { cwd: dirA, updatedAt: new Date().toISOString() });
      await chatManager.switchCwd(chatId, dirA);

      const destroyStarted = createDeferred();
      const releaseDestroy = createDeferred();
      const postSwitchExecuted: string[] = [];

      (chatManager as any).agentFactory = (opts: CreateAgentOptions) => {
        const agent = new ControllableAgent(`m6_${opts.cwd}`, opts, () => Date.now());
        if (opts.cwd === dirA) {
          agent.onDestroy = async () => {
            destroyStarted.resolve();
            await releaseDestroy.promise;
          };
        } else {
          agent.onSendMessage = async (text) => {
            postSwitchExecuted.push(text);
          };
        }
        return agent;
      };

      await chatManager.sendMessage(chatId, 'seed m6 agent');

      let cdCompleted = false;
      const cdPromise = handleMessage(createEvent('om_m6_cd', chatId, `/cd ${dirB}`) as never).then(() => {
        cdCompleted = true;
      });
      await destroyStarted.promise;

      // Enqueue a message while /cd holds the chat paused waiting on old agent destroy
      await handleMessage(createEvent('om_m6_msg', chatId, 'must cancel on shutdown') as never);

      let stopCompleted = false;
      const stopPromise = stopMessageHandling().then(() => {
        stopCompleted = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(stopCompleted, false, 'stopMessageHandling() must NOT return while /cd is still destroying old agent');

      releaseDestroy.resolve();
      await Promise.all([cdPromise, stopPromise]);
      assert.equal(cdCompleted, true, '/cd must finish before stopMessageHandling() returns');
      assert.deepEqual(postSwitchExecuted, [], 'paused message enqueued during /cd must be cancelled on shutdown');
    } finally {
      config.agent.workRoot = origWorkRoot;
      chatBindingStore.get = origBindingGet;
      chatBindingStore.set = origBindingSet;
      chatBindingStore.getChatState = origBindingGetState;
      chatBindingStore.setChatState = origBindingSetState;
      messageService.sendTextMessage = origSendText;
      messageService.sendCardMessage = origSendCard;
      messageService.addReaction = origAddReaction;
      messageService.removeReaction = origRemoveReaction;
      (chatManager as any).agentFactory = origAgentFactory;
    }
  }
}

async function main(): Promise<void> {
  try {
    await testChatManagerConcurrencyAndDelivery();
    await testRealEntryInterleavingAndMenuAndAutoBind();
    await testFeishuBusinessCodeHandling();
    await testTransportTimeoutIdempotencyAndLateReaction();
    await testRetryableDestroyAndStopIsolation();
    await testMedium126ConcurrencyPersistenceAndShutdown();
    testSuiteCompleted = true;
    console.log('batch1-session-concurrency-and-delivery.test.ts passed');
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
