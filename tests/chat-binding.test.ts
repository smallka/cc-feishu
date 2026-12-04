import assert from 'assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';
process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin,ou_ops';

const sandboxRoot = mkdtempSync(join(tmpdir(), 'cc-feishu-chat-binding-'));
const bindingsFile = join(sandboxRoot, 'data', 'chat-bindings.json');

const {
  ChatBindingStore,
} = require('../src/bot/chat-binding-store') as typeof import('../src/bot/chat-binding-store');
const {
  resolveChatAccess,
} = require('../src/bot/chat-access') as typeof import('../src/bot/chat-access');
const {
  deriveChatDirectoryName,
} = require('../src/bot/directory-name') as typeof import('../src/bot/directory-name');
const {
  ChatManager,
} = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');

async function main(): Promise<void> {
  try {
    const store = new ChatBindingStore(bindingsFile);
    assert.equal(store.get('oc_unbound'), null, 'new store should start empty');

    const savedBinding = store.set('oc_bound', 'C:\\work\\repo-alpha');
    assert.equal(savedBinding.cwd, 'C:\\work\\repo-alpha');
    assert.ok(savedBinding.updatedAt, 'binding should capture updated timestamp');

    const reloadedStore = new ChatBindingStore(bindingsFile);
    assert.deepEqual(reloadedStore.get('oc_bound'), savedBinding, 'binding should survive store reload');

    assert.deepEqual(resolveChatAccess({
      text: '继续实现',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: null,
    }), {
      kind: 'unbound',
    });

    assert.deepEqual(resolveChatAccess({
      text: '/cd repo-alpha',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: null,
    }), {
      kind: 'allowed',
    });

    assert.deepEqual(resolveChatAccess({
      text: '/help',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: null,
    }), {
      kind: 'allowed',
    });

    assert.deepEqual(resolveChatAccess({
      text: '/resume',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: null,
    }), {
      kind: 'allowed',
    });

    assert.deepEqual(resolveChatAccess({
      text: '1',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: null,
      hasActiveMenuSelection: true,
    }), {
      kind: 'allowed',
    });

    assert.deepEqual(resolveChatAccess({
      text: '1',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: null,
      hasActiveMenuSelection: false,
    }), {
      kind: 'unbound',
    });

    assert.deepEqual(resolveChatAccess({
      text: '继续实现',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: savedBinding,
      bindingValid: false,
    }), {
      kind: 'invalid_binding',
    });

    assert.deepEqual(resolveChatAccess({
      text: '/cd',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: savedBinding,
      bindingValid: false,
    }), {
      kind: 'allowed',
    });

    assert.deepEqual(resolveChatAccess({
      text: '1',
      senderOpenId: 'ou_admin',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: savedBinding,
      bindingValid: false,
      hasActiveMenuSelection: true,
    }), {
      kind: 'allowed',
    });

    assert.deepEqual(resolveChatAccess({
      text: '继续实现',
      senderOpenId: 'ou_guest',
      allowedOpenIds: ['ou_admin', 'ou_ops'],
      binding: savedBinding,
    }), {
      kind: 'unauthorized',
    });

    assert.deepEqual(deriveChatDirectoryName('项目讨论'), {
      originalName: '项目讨论',
      directoryName: '项目讨论',
      sanitized: false,
      autoBindable: true,
    });

    assert.deepEqual(deriveChatDirectoryName('项目/讨论?.'), {
      originalName: '项目/讨论?.',
      directoryName: '项目 讨论',
      sanitized: true,
      autoBindable: true,
    });

    assert.deepEqual(deriveChatDirectoryName('CON'), {
      originalName: 'CON',
      directoryName: 'CON_group',
      sanitized: true,
      autoBindable: true,
    });

    assert.deepEqual(deriveChatDirectoryName('  ..  '), {
      originalName: '..',
      directoryName: null,
      sanitized: true,
      autoBindable: false,
    });

    const manager = new ChatManager({
      bindingStore: reloadedStore,
      defaultCwd: 'C:\\work',
      defaultProvider: 'codex',
    });

    assert.equal(manager.getCurrentCwd('oc_bound'), 'C:\\work\\repo-alpha');
    assert.equal(manager.getCurrentCwd('oc_unknown'), 'C:\\work');

    await manager.switchCwd('oc_bound', 'C:\\work\\repo-beta');
    assert.equal(reloadedStore.get('oc_bound')?.cwd, 'C:\\work\\repo-beta');

    const restartedManager = new ChatManager({
      bindingStore: new ChatBindingStore(bindingsFile),
      defaultCwd: 'C:\\work',
      defaultProvider: 'codex',
    });
    assert.equal(restartedManager.getCurrentCwd('oc_bound'), 'C:\\work\\repo-beta');

    await restartedManager.reset('oc_bound');
    assert.equal(new ChatBindingStore(bindingsFile).get('oc_bound')?.cwd, 'C:\\work\\repo-beta');

    // Persisted chatStates: survives restart without marking unbound groups as bound
    {
      const stateStore = new ChatBindingStore(join(sandboxRoot, 'data', 'chat-states.json'));
      stateStore.setChatState('oc_unbound_agy', {
        provider: 'agy',
        modelOverride: 'gemini-4-neon-high',
        modeOverride: 'plan',
        thoughtLevelOverride: 'xhigh',
        sessionId: 'agy-persisted-1',
        lastActiveAt: new Date('2026-05-16T09:00:00+08:00').getTime(),
      });
      assert.equal(stateStore.get('oc_unbound_agy'), null, 'chatStates must not turn an unbound group into a bound cwd');

      const reloadedStateStore = new ChatBindingStore(join(sandboxRoot, 'data', 'chat-states.json'));
      const loaded = reloadedStateStore.getChatState('oc_unbound_agy');
      assert.equal(loaded?.provider, 'agy');
      assert.equal(loaded?.modelOverride, 'gemini-4-neon-high');
      assert.equal(loaded?.modeOverride, 'plan');
      assert.equal(loaded?.thoughtLevelOverride, 'xhigh');
      assert.equal(loaded?.sessionId, 'agy-persisted-1');

      const capturedOptions: Array<{
        provider?: string;
        cwd: string;
        resumeSessionId?: string;
        modelOverride?: string;
        modeOverride?: string;
        thoughtLevelOverride?: string;
      }> = [];
      let currentNow = new Date('2026-05-16T10:00:00+08:00').getTime();
      const hydratedManager = new ChatManager({
        bindingStore: reloadedStateStore,
        defaultCwd: 'C:\\work',
        defaultProvider: 'codex',
        now: () => currentNow,
        sessionDecisionNotifier: async () => undefined,
        agentFactory: (options) => {
          capturedOptions.push(options);
          return {
            sendMessage: async () => undefined,
            interrupt: () => false,
            destroy: async () => undefined,
            getAgentId: () => 'fake-hydrated',
            getCwd: () => options.cwd,
            getSessionId: () => options.resumeSessionId ?? 'agy-fresh-after-crossday',
            isInitialized: () => true,
            isAlive: () => true,
            onResponse: () => undefined,
            onError: () => undefined,
            getStartTime: () => currentNow,
          };
        },
      });

      assert.equal(hydratedManager.getProvider('oc_unbound_agy'), 'agy');
      assert.equal(hydratedManager.getCurrentModel('oc_unbound_agy'), 'gemini-4-neon-high');
      assert.match(hydratedManager.getSessionInfo('oc_unbound_agy'), /Provider: agy/);
      assert.match(hydratedManager.getSessionInfo('oc_unbound_agy'), /模型: gemini-4-neon-high/);

      // Same workday resumes persisted sessionId with persisted model/mode/thoughtLevel overrides
      await hydratedManager.sendMessage('oc_unbound_agy', '继续刚才的内容');
      assert.equal(capturedOptions.length, 1);
      assert.equal(capturedOptions[0].provider, 'agy');
      assert.equal(capturedOptions[0].resumeSessionId, 'agy-persisted-1');
      assert.equal(capturedOptions[0].modelOverride, 'gemini-4-neon-high');
      assert.equal(capturedOptions[0].modeOverride, 'plan');
      assert.equal(capturedOptions[0].thoughtLevelOverride, 'xhigh');

      // Cross workday after another restart starts a fresh session while preserving provider & modelOverride
      currentNow = new Date('2026-05-17T08:00:00+08:00').getTime();
      const nextDayManager = new ChatManager({
        bindingStore: new ChatBindingStore(join(sandboxRoot, 'data', 'chat-states.json')),
        defaultCwd: 'C:\\work',
        defaultProvider: 'codex',
        now: () => currentNow,
        sessionDecisionNotifier: async () => undefined,
        agentFactory: (options) => {
          capturedOptions.push(options);
          return {
            sendMessage: async () => undefined,
            interrupt: () => false,
            destroy: async () => undefined,
            getAgentId: () => 'fake-nextday',
            getCwd: () => options.cwd,
            getSessionId: () => options.resumeSessionId ?? 'agy-nextday-new',
            isInitialized: () => true,
            isAlive: () => true,
            onResponse: () => undefined,
            onError: () => undefined,
            getStartTime: () => currentNow,
          };
        },
      });

      await nextDayManager.sendMessage('oc_unbound_agy', '早上好，处理一个新问题');
      assert.equal(capturedOptions.length, 2);
      assert.equal(capturedOptions[1].provider, 'agy');
      assert.equal(capturedOptions[1].resumeSessionId, undefined);
      assert.equal(capturedOptions[1].modelOverride, 'gemini-4-neon-high');
    }

    console.log('chat-binding.test.ts passed');
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
