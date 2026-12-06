import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  AgyAgent,
  formatAgyTurnResponse,
} = require('../src/agy/agent') as typeof import('../src/agy/agent');
const {
  AgyInputValidationError,
} = require('../src/agy/errors') as typeof import('../src/agy/errors');

async function main(): Promise<void> {
  // 1. formatAgyTurnResponse covers normal, empty tool turn, empty non-tool turn, and abnormal stop reasons
  assert.equal(
    formatAgyTurnResponse({ text: 'hello world', stopReason: 'end_turn', hadToolCalls: false }),
    'hello world',
  );
  assert.match(
    formatAgyTurnResponse({ text: '', stopReason: 'end_turn', hadToolCalls: true }),
    /仅执行了工具调用/,
  );
  assert.match(
    formatAgyTurnResponse({ text: '   ', stopReason: 'end_turn', hadToolCalls: false }),
    /未返回文本内容/,
  );
  assert.match(
    formatAgyTurnResponse({ text: 'partial answer', stopReason: 'max_tokens', hadToolCalls: false }),
    /partial answer[\s\S]*max_tokens/,
  );
  assert.match(
    formatAgyTurnResponse({ text: '', stopReason: 'refusal', hadToolCalls: false }),
    /refusal/,
  );
  assert.match(
    formatAgyTurnResponse({ text: '', stopReason: 'max_turn_requests', hadToolCalls: true }),
    /max_turn_requests/,
  );

  // 2. AgyAgent keeps live session intact on AgyInputValidationError and notifies onError
  {
    const agent = new AgyAgent('oc_agy_agent_test', '/tmp/repo');
    const errors: Error[] = [];
    const responses: string[] = [];
    let destroyCalled = false;

    agent.onError((err) => {
      errors.push(err);
    });
    agent.onResponse((text) => {
      responses.push(text);
    });

    let callCount = 0;
    (agent as any).session = {
      async sendMessage() {
        callCount += 1;
        if (callCount === 1) {
          throw new AgyInputValidationError('不支持的图片格式: photo.bmp');
        }
        return {
          text: '',
          sessionId: 'sess-live',
          stopReason: 'end_turn',
          hadToolCalls: true,
        };
      },
      isAlive: () => true,
      isRunning: () => false,
      getSessionId: () => 'sess-live',
      interrupt: () => false,
      async destroy() {
        destroyCalled = true;
      },
    };

    await assert.rejects(
      agent.sendMessage('bad image'),
      (error: unknown) => error instanceof AgyInputValidationError,
    );
    assert.equal(destroyCalled, false, 'input validation error must not destroy the agent');
    assert.equal(agent.isAlive(), true);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /photo\.bmp/);

    // Subsequent empty-text tool turn still works and emits fallback response instead of silence
    await agent.sendMessage('run tool');
    assert.equal(responses.length, 1);
    assert.match(responses[0], /仅执行了工具调用/);
    assert.equal(agent.isAlive(), true);

    // Async onResponse callback is awaited and callback errors do not destroy healthy AGY session
    let deliveryFinished = false;
    let resolveDelivery: () => void = () => {};
    agent.onResponse(async (text) => {
      responses.push(text);
      await new Promise<void>((resolve) => {
        resolveDelivery = resolve;
      });
      deliveryFinished = true;
    });

    const pendingSend = agent.sendMessage('await delivery');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(deliveryFinished, false, 'sendMessage should wait for async onResponse');
    resolveDelivery();
    await pendingSend;
    assert.equal(deliveryFinished, true);

    agent.onResponse(async () => {
      throw new Error('synthetic feishu delivery failure');
    });
    await agent.sendMessage('delivery throws');
    assert.equal(destroyCalled, false, 'onResponse rejection must not destroy healthy AGY agent');
    assert.equal(agent.isAlive(), true);
  }

  console.log('agy-agent.test.ts passed');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
