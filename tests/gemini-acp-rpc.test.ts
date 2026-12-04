import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  GeminiAcpRpcClient,
} = require('../src/gemini/acp-rpc') as typeof import('../src/gemini/acp-rpc');

function createFakeStdin() {
  const writes: string[] = [];
  return {
    writes,
    parsed(): Array<Record<string, unknown>> {
      return writes.map((line) => JSON.parse(line.trim()) as Record<string, unknown>);
    },
    stdin: {
      write(chunk: string): boolean {
        writes.push(chunk);
        return true;
      },
    },
  };
}

async function main(): Promise<void> {
  // 1. Request / response + notification without id
  {
    const fake = createFakeStdin();
    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = new GeminiAcpRpcClient({ stdin: fake.stdin });
    client.onNotification((method, params) => {
      notifications.push({ method, params });
    });

    const reqPromise = client.request<{ sessionId: string }>('session/new', { cwd: '/tmp', mcpServers: [] });
    client.notify('session/cancel', { sessionId: 'sess-1' });

    const sent = fake.parsed();
    assert.equal(sent.length, 2);
    assert.equal(sent[0].id, 1);
    assert.equal(sent[0].method, 'session/new');
    assert.equal('id' in sent[1], false, 'notifications must not include id');
    assert.equal(sent[1].method, 'session/cancel');

    client.handleLine('not-json-warning');
    client.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk' } },
    }));
    client.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { sessionId: 'sess-1' },
    }));

    const result = await reqPromise;
    assert.equal(result.sessionId, 'sess-1');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].method, 'session/update');
  }

  // 2. Permission server request auto-approve + unsupported server request error
  {
    const fake = createFakeStdin();
    const client = new GeminiAcpRpcClient({ stdin: fake.stdin, autoApprovePermissions: true });

    client.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-1',
        toolCall: { title: 'run_shell_command', kind: 'execute' },
        options: [
          { optionId: 'reject-1', kind: 'reject_once' },
          { optionId: 'allow-1', kind: 'allow_once' },
          { optionId: 'allow-always-1', kind: 'allow_always' },
        ],
      },
    }));

    client.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 100,
      method: 'fs/read_text_file',
      params: { path: '/etc/hosts' },
    }));

    const sent = fake.parsed();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], {
      jsonrpc: '2.0',
      id: 99,
      result: {
        outcome: {
          outcome: 'selected',
          optionId: 'allow-always-1',
        },
      },
    });
    assert.equal(sent[1].id, 100);
    assert.equal((sent[1].error as { code?: number })?.code, -32601);
  }

  // 3. Nested upstream JSON error payload extraction
  {
    const fake = createFakeStdin();
    const client = new GeminiAcpRpcClient({ stdin: fake.stdin });
    const reqPromise = client.request('session/prompt', { sessionId: 'sess-1', prompt: [] });

    const nestedPayload = JSON.stringify({
      error: {
        message: JSON.stringify({
          error: {
            message: 'Upstream 403 restriction',
            code: 403,
          },
        }),
        code: 403,
      },
    });
    client.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: 403,
        message: nestedPayload,
      },
    }));

    await assert.rejects(reqPromise, /session\/prompt: Upstream 403 restriction \(code=403\)/);
  }

  // 4. closeAllPending rejects in-flight requests
  {
    const fake = createFakeStdin();
    const client = new GeminiAcpRpcClient({ stdin: fake.stdin });
    const reqPromise = client.request('initialize', {});
    client.closeAllPending(new Error('process exited'));
    await assert.rejects(reqPromise, /process exited/);
  }

  console.log('gemini-acp-rpc.test.ts passed');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
