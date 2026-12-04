import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

import type { CreateAgentOptions } from '../src/agent/factory';
import type { SessionSummary } from '../src/agent/session-history';

const {
  AgyAuthError,
  AgyInvalidModelError,
} = require('../src/agy/errors') as typeof import('../src/agy/errors');
const {
  clearAgyModelCatalogCache,
  deriveRecentDirectories,
  getAgyRecentDirectories,
  getAgySessionList,
  getAgyValidSessions,
  listAllAcpSessions,
  mapAcpSessionListToSummaries,
  setCachedAgyAvailableModels,
} = require('../src/agy/session-history') as typeof import('../src/agy/session-history');
const {
  ChatBindingStore,
} = require('../src/bot/chat-binding-store') as typeof import('../src/bot/chat-binding-store');
const { ChatManager } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');

async function main(): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cc-feishu-agy-hist-'));
  try {
    // 1. Mapping, sorting, truncation, dedup, and directory deduplication
    {
      const longTitle = 'A'.repeat(65);
      const mapped = mapAcpSessionListToSummaries([
        {
          sessionId: 'sess-old',
          cwd: '/work/repo-a',
          title: 'older title',
          updatedAt: '2026-12-04T01:00:00Z',
        },
        {
          sessionId: 'sess-new',
          cwd: '/work/repo-b',
          title: longTitle,
          updatedAt: '2026-12-04T03:00:00Z',
        },
        {
          sessionId: 'sess-new',
          cwd: '/work/repo-b',
          title: 'duplicate should be skipped',
          updatedAt: '2026-12-04T03:00:00Z',
        },
        {
          sessionId: 'sess-mid',
          cwd: '/work/repo-b',
          title: '   ',
          updatedAt: '2026-12-04T02:00:00Z',
        },
        {
          sessionId: '',
          cwd: '/work/invalid',
        },
      ]);

      assert.equal(mapped.length, 3);
      assert.deepEqual(mapped.map((s) => s.sessionId), ['sess-new', 'sess-mid', 'sess-old']);
      assert.equal(mapped[0].firstMessage, `${'A'.repeat(50)}...`);
      assert.equal(mapped[1].firstMessage, '无摘要');

      const dirs = deriveRecentDirectories(mapped, 9);
      assert.deepEqual(dirs.map((d) => d.cwd), ['/work/repo-b', '/work/repo-a']);
      assert.equal(dirs[0].mtimeMs, Date.parse('2026-12-04T03:00:00Z'));
    }

    // 2. listAllAcpSessions pagination, cycle guard, and AgyAuthError propagation
    {
      const requestedCursors: Array<string | undefined> = [];
      const pagedSessions = await listAllAcpSessions({
        async request(_method: string, params?: unknown) {
          const cursor = (params as { cursor?: string } | undefined)?.cursor;
          requestedCursors.push(cursor);
          if (!cursor) {
            return {
              sessions: [{ sessionId: 'p1', cwd: '/work/a', title: 'one', updatedAt: '2026-12-04T01:00:00Z' }],
              nextCursor: 'c2',
            } as any;
          }
          if (cursor === 'c2') {
            return {
              sessions: [{ sessionId: 'p2', cwd: '/work/a', title: 'two', updatedAt: '2026-12-04T02:00:00Z' }],
              nextCursor: 'c2', // repeated cursor must terminate loop
            } as any;
          }
          return { sessions: [] } as any;
        },
      }, '/work/a');

      assert.deepEqual(requestedCursors, [undefined, 'c2']);
      assert.deepEqual(pagedSessions.map((s) => s.sessionId), ['p2', 'p1']);

      await assert.rejects(
        listAllAcpSessions({
          async request() {
            throw new Error('session/list: Authentication required (code=-32000)');
          },
        }),
        (error: unknown) => error instanceof AgyAuthError,
      );
    }

    // 3. Scoped vs defaultCwd queries
    {
      const seenQueries: Array<string | undefined> = [];
      const sampleSessions: SessionSummary[] = [
        { sessionId: 's1', cwd: '/work/a', filePath: '', firstMessage: 'one', mtimeMs: 200 },
        { sessionId: 's2', cwd: '/work/b', filePath: '', firstMessage: 'two', mtimeMs: 100 },
      ];
      const provider = async (queryCwd?: string) => {
        seenQueries.push(queryCwd);
        return queryCwd ? sampleSessions.filter((s) => s.cwd === queryCwd) : sampleSessions;
      };

      const allAtRoot = await getAgyValidSessions('/work', '/work', 9, undefined, provider);
      assert.equal(allAtRoot.length, 2);
      assert.equal(seenQueries[0], undefined);

      const scoped = await getAgySessionList('/work/a', '/work', undefined, provider);
      assert.deepEqual(scoped, [{ sessionId: 's1', cwd: '/work/a' }]);
      assert.equal(seenQueries[1], '/work/a');

      const dirs = await getAgyRecentDirectories(1, undefined, provider);
      assert.deepEqual(dirs, [{ cwd: '/work/a', mtimeMs: 200 }]);
    }

    // 4. ChatManager single-fetch listSessions/snapshot, cold /model zero-ghost-session, running guard, and invalid model auto-clear
    {
      clearAgyModelCatalogCache();
      const capturedOptions: CreateAgentOptions[] = [];
      let sessionListQueryCount = 0;
      let modelQueryCount = 0;
      let fakeRunning = false;
      let failNextSendWithInvalidModel = false;

      const sessions: SessionSummary[] = [
        { sessionId: 'agy-sess-1', cwd: '/work/alpha', filePath: '', firstMessage: 'first agy task', mtimeMs: Date.now() - 10_000 },
        { sessionId: 'agy-sess-2', cwd: '/work/beta', filePath: '', firstMessage: 'second agy task', mtimeMs: Date.now() - 20_000 },
      ];

      const manager = new ChatManager({
        bindingStore: new ChatBindingStore(join(tempRoot, 'bindings-1.json')),
        defaultCwd: '/work',
        defaultProvider: 'agy',
        sessionDecisionNotifier: async () => undefined,
        agySessionListProvider: async (queryCwd) => {
          sessionListQueryCount += 1;
          return queryCwd ? sessions.filter((s) => s.cwd === queryCwd) : sessions;
        },
        agyModelListProvider: async () => {
          modelQueryCount += 1;
          return [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
          ];
        },
        agentFactory: (options) => {
          capturedOptions.push(options);
          return {
            sendMessage: async () => {
              if (failNextSendWithInvalidModel && options.modelOverride) {
                failNextSendWithInvalidModel = false;
                throw new AgyInvalidModelError(options.modelOverride);
              }
            },
            interrupt: () => false,
            destroy: async () => undefined,
            getAgentId: () => `fake-agy-${capturedOptions.length}`,
            getCwd: () => options.cwd,
            getSessionId: () => options.resumeSessionId ?? `new-agy-sess-${capturedOptions.length}`,
            isInitialized: () => true,
            isAlive: () => true,
            isRunning: () => fakeRunning,
            onResponse: () => undefined,
            onError: () => undefined,
            getStartTime: () => Date.now(),
          };
        },
      });

      // Cold getAvailableModels MUST NOT create an agent or pollute session info
      const coldModels = await manager.getAvailableModels('oc_agy_cold_model');
      assert.equal(coldModels.length, 2);
      assert.equal(modelQueryCount, 1);
      assert.equal(capturedOptions.length, 0, 'cold /model must not instantiate an agent');
      assert.match(manager.getSessionInfo('oc_agy_cold_model'), /当前没有活跃会话/);

      // listSessions calls agySessionListProvider strictly ONCE (not twice!)
      sessionListQueryCount = 0;
      const listCard = await manager.listSessions('oc_agy_hist');
      assert.equal(sessionListQueryCount, 1, 'listSessions must query session list once');
      assert.match(listCard, /Sessions（最近 2 条）/);
      assert.match(listCard, /first agy task/);

      const dirs = await manager.getRecentDirectories('oc_agy_hist', 9);
      assert.deepEqual(dirs.map((d) => d.cwd), ['/work/alpha', '/work/beta']);

      const resumeMessage = await manager.resumeSession('oc_agy_hist', 'agy-sess-1');
      assert.match(resumeMessage, /已切换到 session: agy-sess-1/);

      await manager.sendMessage('oc_agy_hist', '继续做完');
      assert.equal(capturedOptions.length, 1);
      assert.equal(capturedOptions[0].provider, 'agy');
      assert.equal(capturedOptions[0].cwd, '/work/alpha');
      assert.equal(capturedOptions[0].resumeSessionId, 'agy-sess-1');

      // Running guard blocks switchModel while a turn is active
      fakeRunning = true;
      await assert.rejects(
        manager.switchModel('oc_agy_hist', 'gemini-4-neon-high'),
        /当前有任务正在执行/,
      );
      fakeRunning = false;

      // Cached model catalog rejects invalid cold switchModel immediately
      setCachedAgyAvailableModels([{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }]);
      await assert.rejects(
        manager.switchModel('oc_agy_cached_check', 'typo-model'),
        (error: unknown) => error instanceof AgyInvalidModelError,
      );
      clearAgyModelCatalogCache();

      // If a bad modelOverride was preset before cache existed, AgyInvalidModelError on sendMessage auto-clears it
      await manager.switchModel('oc_agy_recover', 'typo-before-cache');
      assert.equal(manager.getCurrentModel('oc_agy_recover'), 'typo-before-cache');
      failNextSendWithInvalidModel = true;
      await assert.rejects(
        manager.sendMessage('oc_agy_recover', 'hi'),
        (error: unknown) => error instanceof AgyInvalidModelError,
      );
      assert.notEqual(
        manager.getCurrentModel('oc_agy_recover'),
        'typo-before-cache',
        'bad modelOverride must be auto-cleared after AgyInvalidModelError',
      );
    }

    console.log('agy-session-history.test.ts passed');
  } finally {
    clearAgyModelCatalogCache();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
