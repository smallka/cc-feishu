import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  AgyAcpSession,
  AgyAuthError,
  AgyConcurrentTurnError,
  AgyInputValidationError,
  AgyInvalidModelError,
  AgyTurnAbortedError,
} = require('../src/agy/session') as typeof import('../src/agy/session');

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

async function main(): Promise<void> {
  // 1. Streaming concatenation, _meta.reset retry handling, tool call segment split, hadToolCalls, and activity events
  {
    const session = new AgyAcpSession({ workingDirectory: '/tmp/repo' });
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
      (error: unknown) => error instanceof AgyConcurrentTurnError,
    );
    await assert.rejects(
      session.setModel('gemini-4-neon-high'),
      /当前有任务正在执行/,
    );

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
    assert.equal(result.hadToolCalls, true);
    assert.equal(result.text, 'Checking files\n\nFound 3 files.');
    assert.equal(session.isRunning(), false);
    assert.equal(session.isAlive(), true);
    assert.ok(activities.some((a) => a.phase === 'turn_starting'));
    assert.ok(activities.some((a) => a.phase === 'turn_running' && a.reason.includes('tool_call (list_directory: in_progress)')));
    assert.ok(activities.some((a) => a.phase === 'turn_finishing'));
  }

  // 2. Image content blocks & validation errors MUST keep healthy session alive
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-feishu-agy-img-'));
    try {
      const pngPath = path.join(tmpDir, 'shot.png');
      const noExtPngPath = path.join(tmpDir, 'magic_png_file');
      const badFilePath = path.join(tmpDir, 'plain.txt');
      fs.writeFileSync(pngPath, TINY_PNG_BUFFER);
      fs.writeFileSync(noExtPngPath, TINY_PNG_BUFFER);
      fs.writeFileSync(badFilePath, 'not an image');

      const session = new AgyAcpSession({ workingDirectory: tmpDir });
      let capturedPrompt: unknown[] = [];

      (session as any).state = 'ready';
      (session as any).sessionId = 'sess-img';
      (session as any).rpcClient = {
        request(method: string, params: Record<string, unknown>) {
          assert.equal(method, 'session/prompt');
          capturedPrompt = params.prompt as unknown[];
          return Promise.resolve({ stopReason: 'end_turn' });
        },
        notify() {},
      };

      await assert.rejects(
        session.sendMessage('bad image', { imagePaths: [badFilePath] }),
        (error: unknown) => error instanceof AgyInputValidationError && /不支持的图片格式/.test(error.message),
      );
      assert.equal(session.isAlive(), true, 'invalid image input must not break a healthy ACP session');
      assert.equal(session.isRunning(), false);

      await session.sendMessage('describe images', {
        imagePaths: [pngPath, noExtPngPath],
      });

      assert.equal(capturedPrompt.length, 3);
      assert.deepEqual(capturedPrompt[0], { type: 'text', text: 'describe images' });
      assert.deepEqual(capturedPrompt[1], {
        type: 'image',
        mimeType: 'image/png',
        data: TINY_PNG_BUFFER.toString('base64'),
      });
      assert.deepEqual(capturedPrompt[2], {
        type: 'image',
        mimeType: 'image/png',
        data: TINY_PNG_BUFFER.toString('base64'),
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 3. systemInstructionsProvider -> _meta.antigravity.systemPrompt.append & session/resume fallback + auth error propagation
  {
    const session = new AgyAcpSession({
      workingDirectory: '/tmp/repo',
      resumeSessionId: 'missing-sess-id',
      systemInstructionsProvider: async () => 'Feishu appended instructions',
    });

    const meta = await (session as any).resolveSessionMeta();
    assert.deepEqual(meta, {
      antigravity: {
        systemPrompt: {
          append: 'Feishu appended instructions',
        },
      },
    });

    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const fakeRpc = {
      request(method: string, params: Record<string, unknown>) {
        calls.push({ method, params });
        if (method === 'session/resume') {
          return Promise.reject(new Error('session not found'));
        }
        return Promise.resolve({ sessionId: 'fallback-new-id' });
      },
    };

    const opened = await (session as any).openOrResumeSession(fakeRpc, meta);
    assert.equal(opened.resumed, false);
    assert.equal(opened.result.sessionId, 'fallback-new-id');
    assert.deepEqual(calls.map((c) => c.method), ['session/resume', 'session/new']);
    assert.deepEqual(calls[0].params._meta, meta);
    assert.deepEqual(calls[1].params._meta, meta);

    const authFailRpc = {
      request() {
        return Promise.reject(new Error('session/resume: Authentication required (code=-32000)'));
      },
    };
    await assert.rejects(
      (session as any).openOrResumeSession(authFailRpc, meta),
      (error: unknown) => error instanceof AgyAuthError,
    );
  }

  // 4. Runtime setModel() validates against availableModels and calls session/set_model
  {
    const session = new AgyAcpSession({ workingDirectory: '/tmp/repo' });
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

    (session as any).state = 'ready';
    (session as any).sessionId = 'sess-model';
    (session as any).availableModels = [
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { modelId: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    ];
    (session as any).rpcClient = {
      request(method: string, params: Record<string, unknown>) {
        calls.push({ method, params });
        return Promise.resolve({});
      },
    };

    await assert.rejects(
      session.setModel('non-existent-model'),
      (error: unknown) => error instanceof AgyInvalidModelError && error.modelId === 'non-existent-model',
    );
    assert.equal(calls.length, 0, 'unknown model should be rejected before sending RPC');

    await session.setModel('claude-sonnet-5-5');
    assert.equal(session.getCurrentModelId(), 'claude-sonnet-5-5');
    assert.deepEqual(calls, [
      {
        method: 'session/set_model',
        params: {
          sessionId: 'sess-model',
          modelId: 'claude-sonnet-5-5',
        },
      },
    ]);
  }

  // 5. interrupt() sends session/cancel notification and preserves reusable ready state
  {
    const session = new AgyAcpSession({ workingDirectory: '/tmp/repo' });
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
      (error: unknown) => error instanceof AgyTurnAbortedError,
    );

    assert.equal(session.isAlive(), true, 'cancelled turn must keep ACP session alive');
    assert.equal(session.isRunning(), false);
  }

  // 6. listSessions follows nextCursor pagination and close() sends best-effort session/close
  {
    const session = new AgyAcpSession({ workingDirectory: '/tmp/repo' });
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let processStopped = false;

    (session as any).state = 'ready';
    (session as any).sessionId = 'sess-page';
    (session as any).acpProcess = {
      async stop() {
        processStopped = true;
        return { code: 0, signal: null };
      },
    };
    (session as any).rpcClient = {
      request(method: string, params: Record<string, unknown>) {
        rpcCalls.push({ method, params });
        if (method === 'session/list') {
          if (!params.cursor) {
            return Promise.resolve({
              sessions: [
                { sessionId: 's-1', cwd: '/tmp/repo', title: 'page 1', updatedAt: '2026-12-04T02:00:00Z' },
              ],
              nextCursor: 'cursor-2',
            });
          }
          return Promise.resolve({
            sessions: [
              { sessionId: 's-1', cwd: '/tmp/repo', title: 'dup', updatedAt: '2026-12-04T02:00:00Z' },
              { sessionId: 's-2', cwd: '/tmp/repo', title: 'page 2', updatedAt: '2026-12-04T01:00:00Z' },
            ],
          });
        }
        return Promise.resolve({});
      },
      closeAllPending() {},
    };

    const sessions = await session.listSessions('/tmp/repo');
    assert.deepEqual(sessions.map((s) => s.sessionId), ['s-1', 's-2']);
    assert.equal(rpcCalls.filter((c) => c.method === 'session/list').length, 2);

    await session.close();
    assert.equal(processStopped, true);
    assert.ok(
      rpcCalls.some((c) => c.method === 'session/close' && c.params.sessionId === 'sess-page'),
      'close() should send best-effort session/close RPC',
    );
  }

  // 7. Startup retry: retries once on transient failure, never retries on AgyAuthError or AgyInvalidModelError
  {
    let attempts = 0;
    const retrySession = new AgyAcpSession({ workingDirectory: '/tmp/repo', startupRetries: 1 });
    (retrySession as any).startProcessAndSession = async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('transient spawn failure');
      }
      (retrySession as any).sessionId = 'sess-after-retry';
      (retrySession as any).rpcClient = {};
      (retrySession as any).state = 'ready';
    };
    await retrySession.ensureReady();
    assert.equal(attempts, 2);
    assert.equal(retrySession.getSessionId(), 'sess-after-retry');

    let authAttempts = 0;
    const authSession = new AgyAcpSession({ workingDirectory: '/tmp/repo', startupRetries: 1 });
    (authSession as any).startProcessAndSession = async () => {
      authAttempts += 1;
      throw new AgyAuthError();
    };
    await assert.rejects(authSession.ensureReady(), (error: unknown) => error instanceof AgyAuthError);
    assert.equal(authAttempts, 1, 'auth failure should not be retried');
    assert.equal(authSession.isAlive(), false);

    let modelAttempts = 0;
    const badModelSession = new AgyAcpSession({ workingDirectory: '/tmp/repo', startupRetries: 1 });
    (badModelSession as any).startProcessAndSession = async () => {
      modelAttempts += 1;
      throw new AgyInvalidModelError('bad-model');
    };
    await assert.rejects(badModelSession.ensureReady(), (error: unknown) => error instanceof AgyInvalidModelError);
    assert.equal(modelAttempts, 1, 'invalid model failure should not be retried');
    assert.equal(badModelSession.isAlive(), false);
  }

  // 8. Session-level updates outside active turn, setMode, setThoughtLevel, model-family setModel, and usage tracking
  {
    const session = new AgyAcpSession({ workingDirectory: '/tmp/repo' });
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

    (session as any).state = 'ready';
    (session as any).sessionId = 'sess-cfg';
    (session as any).availableModels = [
      { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
      { modelId: 'gemini-3.1-pro-low', name: 'Gemini 3.1 Pro (Low)' },
    ];
    (session as any).availableModes = [
      { modeId: 'default', name: 'Default' },
      { modeId: 'plan', name: 'Plan' },
    ];
    (session as any).configOptions = [
      {
        id: 'model',
        currentValue: 'gemini-3.1-pro',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
        ],
      },
      {
        id: 'thought_level',
        currentValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ];
    (session as any).rpcClient = {
      request(method: string, params: Record<string, unknown>) {
        calls.push({ method, params });
        if (method === 'session/set_config_option' && params.configId === 'model') {
          return Promise.resolve({
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                  { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
                ],
              },
              {
                id: 'thought_level',
                currentValue: 'low',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'xhigh', name: 'Extra' },
                ],
              },
            ],
          });
        }
        if (method === 'session/set_config_option' && params.configId === 'thought_level') {
          return Promise.resolve({
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                  { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
                ],
              },
              {
                id: 'thought_level',
                currentValue: 'xhigh',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'xhigh', name: 'Extra' },
                ],
              },
            ],
          });
        }
        if (method === 'session/prompt') {
          return Promise.resolve({
            stopReason: 'end_turn',
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
          });
        }
        return Promise.resolve({});
      },
      notify() {},
    };

    // Notifications arriving while idle (activeTurn === null) MUST still update state
    (session as any).handleRpcNotification('session/update', {
      sessionId: 'sess-cfg',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'compact', description: 'Compact history' },
          { name: '/plan', description: 'Plan mode' },
        ],
      },
    });
    (session as any).handleRpcNotification('session/update', {
      sessionId: 'sess-cfg',
      update: {
        sessionUpdate: 'usage_update',
        used: 2048,
        size: 1048576,
      },
    });
    (session as any).handleRpcNotification('session/update', {
      sessionId: 'sess-cfg',
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'plan',
      },
    });

    assert.deepEqual(session.getAvailableCommands().map((c) => c.name), ['compact', 'plan']);
    assert.equal(session.getCurrentModeId(), 'plan');
    assert.deepEqual(session.getUsage(), { contextUsed: 2048, contextSize: 1048576 });

    // Switching model family via session/set_config_option updates thought_level options and derived modelId
    await session.setModel('gemini-4-neon');
    assert.equal(session.getCurrentModelFamily(), 'gemini-4-neon');
    assert.equal(session.getCurrentModelId(), 'gemini-4-neon-low');

    await assert.rejects(session.setThoughtLevel('invalid_level'), /不支持思考强度/);
    await session.setThoughtLevel('xhigh');
    assert.equal(session.getCurrentThoughtLevel(), 'xhigh');
    assert.equal(session.getCurrentModelId(), 'gemini-4-neon-xhigh');

    await assert.rejects(session.setMode('bad-mode'), /不支持的模式/);
    await session.setMode('default');
    assert.equal(session.getCurrentModeId(), 'default');

    // Prompt usage accumulates into session usage snapshot
    await session.sendMessage('count tokens');
    assert.deepEqual(session.getUsage(), {
      contextUsed: 2048,
      contextSize: 1048576,
      lastInputTokens: 120,
      lastOutputTokens: 30,
      lastTotalTokens: 150,
      totalTokens: 150,
    });
    assert.ok(calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'model'));
    assert.ok(calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'thought_level'));
    assert.ok(calls.some((c) => c.method === 'session/set_mode' && c.params.modeId === 'default'));
  }

  // 9. Broken state check
  {
    const session = new AgyAcpSession({ workingDirectory: '/tmp/repo' });
    assert.equal(session.isAlive(), true);
    (session as any).state = 'broken';
    assert.equal(session.isAlive(), false);
    await assert.rejects(session.sendMessage('after broken'), /broken/);
  }

  console.log('agy-acp-session.test.ts passed');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
