import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  AgyAcpSession,
  AgyConcurrentTurnError,
  AgyTurnAbortedError,
} = require('../src/agy/session') as typeof import('../src/agy/session');

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

async function main(): Promise<void> {
  // 1. Streaming concatenation, _meta.reset retry handling, tool call segment split, and activity events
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
    assert.equal(result.text, 'Checking files\n\nFound 3 files.');
    assert.equal(session.isRunning(), false);
    assert.equal(session.isAlive(), true);
    assert.ok(activities.some((a) => a.phase === 'turn_starting'));
    assert.ok(activities.some((a) => a.phase === 'turn_running' && a.reason.includes('tool_call (list_directory: in_progress)')));
    assert.ok(activities.some((a) => a.phase === 'turn_finishing'));
  }

  // 2. Image content blocks (extension & magic-byte MIME detection + invalid format guard)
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

      await assert.rejects(
        session.sendMessage('bad image', { imagePaths: [badFilePath] }),
        /不支持的图片格式/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 3. systemInstructionsProvider -> _meta.antigravity.systemPrompt.append & session/resume fallback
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
  }

  // 4. Runtime setModel() calls session/set_model and updates currentModelId
  {
    const session = new AgyAcpSession({ workingDirectory: '/tmp/repo' });
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

    (session as any).state = 'ready';
    (session as any).sessionId = 'sess-model';
    (session as any).rpcClient = {
      request(method: string, params: Record<string, unknown>) {
        calls.push({ method, params });
        return Promise.resolve({});
      },
    };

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

  // 6. Broken state check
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
