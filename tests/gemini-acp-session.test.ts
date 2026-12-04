import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  GeminiAcpSession,
  GeminiConcurrentTurnError,
  GeminiTurnAbortedError,
} = require('../src/gemini/session') as typeof import('../src/gemini/session');

async function main(): Promise<void> {
  // 1. Streaming concatenation, _meta.reset retry handling, tool call segment split, and activity events
  {
    const session = new GeminiAcpSession({ workingDirectory: '/tmp/repo' });
    const activities: Array<{ phase: string; reason: string; method?: string }> = [];
    let resolvePrompt!: (value: { stopReason: string }) => void;

    (session as any).state = 'ready';
    (session as any).sessionId = 'sess-1';
    (session as any).rpcClient = {
      request(method: string, params: Record<string, unknown>) {
        assert.equal(method, 'session/prompt');
        assert.deepEqual(params, {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'check repo' }],
        });
        return new Promise((resolve) => {
          resolvePrompt = resolve;
        });
      },
      notify() {},
    };

    const turnPromise = session.sendMessage('check repo', {
      onActivity: (event) => {
        if (event) {
          activities.push({ phase: event.phase, reason: event.reason, method: event.method });
        }
      },
    });
    await Promise.resolve();

    assert.equal(session.isRunning(), true);
    await assert.rejects(
      session.sendMessage('concurrent call'),
      (error: unknown) => error instanceof GeminiConcurrentTurnError,
    );

    // Partial chunk followed by retry reset
    (session as any).handleRpcNotification('session/update', {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'STALE_PARTIAL' },
      },
    });
    (session as any).handleRpcNotification('session/update', {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        _meta: { retry: true, reset: true },
        content: { type: 'text', text: 'Checking files' },
      },
    });
    // Tool call separates pre-tool and post-tool text segments cleanly
    (session as any).handleRpcNotification('session/update', {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'tool_call',
        title: 'list_directory',
        status: 'in_progress',
      },
    });
    (session as any).handleRpcNotification('session/update', {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Found 3 ' },
      },
    });
    (session as any).handleRpcNotification('session/update', {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'files.' },
      },
    });

    resolvePrompt({ stopReason: 'end_turn' });
    const result = await turnPromise;

    assert.equal(result.sessionId, 'sess-1');
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(result.text, 'Checking files\n\nFound 3 files.');
    assert.equal(session.isRunning(), false);
    assert.equal(session.isAlive(), true);
    assert.ok(activities.some((a) => a.phase === 'turn_starting'));
    assert.ok(activities.some((a) => a.phase === 'turn_running' && a.reason.includes('tool_call (list_directory: in_progress)')));
    assert.ok(activities.some((a) => a.phase === 'turn_finishing'));
  }

  // 2. interrupt() sends session/cancel notification and preserves reusable ready state
  {
    const session = new GeminiAcpSession({ workingDirectory: '/tmp/repo' });
    const sentNotifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    let resolvePrompt!: (value: { stopReason: string }) => void;

    (session as any).state = 'ready';
    (session as any).sessionId = 'sess-cancel';
    (session as any).rpcClient = {
      request() {
        return new Promise((resolve) => {
          resolvePrompt = resolve;
        });
      },
      notify(method: string, params: Record<string, unknown>) {
        sentNotifications.push({ method, params });
      },
    };

    assert.equal(session.interrupt(), false, 'idle session should not interrupt');

    const turnPromise = session.sendMessage('long task');
    await Promise.resolve();

    assert.equal(session.interrupt(), true);
    assert.deepEqual(sentNotifications, [
      { method: 'session/cancel', params: { sessionId: 'sess-cancel' } },
    ]);

    resolvePrompt({ stopReason: 'cancelled' });
    await assert.rejects(
      turnPromise,
      (error: unknown) => error instanceof GeminiTurnAbortedError,
    );

    assert.equal(session.isAlive(), true, 'cancelled turn must keep ACP session alive');
    assert.equal(session.isRunning(), false);
  }

  // 3. Broken state check
  {
    const session = new GeminiAcpSession({ workingDirectory: '/tmp/repo' });
    assert.equal(session.isAlive(), true);
    (session as any).state = 'broken';
    assert.equal(session.isAlive(), false);
    await assert.rejects(session.sendMessage('after broken'), /broken/);
  }

  console.log('gemini-acp-session.test.ts passed');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
