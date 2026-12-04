import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

import type { CreateAgentOptions } from '../src/agent/factory';
import type { SessionSummary } from '../src/agent/session-history';

const {
  deriveRecentDirectories,
  getAgyRecentDirectories,
  getAgySessionList,
  getAgyValidSessions,
  mapAcpSessionListToSummaries,
} = require('../src/agy/session-history') as typeof import('../src/agy/session-history');
const { ChatManager } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');

async function main(): Promise<void> {
  // 1. Mapping, sorting, truncation, and directory deduplication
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

  // 2. Scoped vs defaultCwd queries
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

  // 3. ChatManager AGY /resume & /cd end-to-end with injectable session list provider
  {
    const capturedOptions: CreateAgentOptions[] = [];
    const sessions: SessionSummary[] = [
      { sessionId: 'agy-sess-1', cwd: '/work/alpha', filePath: '', firstMessage: 'first agy task', mtimeMs: Date.now() - 10_000 },
      { sessionId: 'agy-sess-2', cwd: '/work/beta', filePath: '', firstMessage: 'second agy task', mtimeMs: Date.now() - 20_000 },
    ];

    const manager = new ChatManager({
      defaultCwd: '/work',
      defaultProvider: 'agy',
      sessionDecisionNotifier: async () => undefined,
      agySessionListProvider: async (queryCwd) => (
        queryCwd ? sessions.filter((s) => s.cwd === queryCwd) : sessions
      ),
      agentFactory: (options) => {
        capturedOptions.push(options);
        return {
          sendMessage: async () => undefined,
          interrupt: () => false,
          destroy: async () => undefined,
          getAgentId: () => 'fake-agy',
          getCwd: () => options.cwd,
          getSessionId: () => options.resumeSessionId ?? 'new-agy-sess',
          isInitialized: () => true,
          isAlive: () => true,
          onResponse: () => undefined,
          onError: () => undefined,
          getStartTime: () => Date.now(),
        };
      },
    });

    assert.equal(manager.supportsSessionResume('oc_agy_hist'), true);
    const dirs = await manager.getRecentDirectories('oc_agy_hist', 9);
    assert.deepEqual(dirs.map((d) => d.cwd), ['/work/alpha', '/work/beta']);

    const listCard = await manager.listSessions('oc_agy_hist');
    assert.match(listCard, /Sessions（最近 2 条）/);
    assert.match(listCard, /first agy task/);

    const resumeMessage = await manager.resumeSession('oc_agy_hist', 'agy-sess-1');
    assert.match(resumeMessage, /已切换到 session: agy-sess-1/);

    await manager.sendMessage('oc_agy_hist', '继续做完');
    assert.equal(capturedOptions.length, 1);
    assert.equal(capturedOptions[0].provider, 'agy');
    assert.equal(capturedOptions[0].cwd, '/work/alpha');
    assert.equal(capturedOptions[0].resumeSessionId, 'agy-sess-1');
  }

  console.log('agy-session-history.test.ts passed');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
