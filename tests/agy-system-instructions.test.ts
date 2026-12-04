import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const configModulePath = require.resolve('../src/config');
const capabilityModulePath = require.resolve('../src/lark-cli/im-file-delivery-capability');
const instructionsModulePath = require.resolve('../src/agy/system-instructions');

function withEnv(env: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
  const previousValues = new Map<string, string | undefined>();

  for (const [key, value] of Object.entries(env)) {
    previousValues.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  return run().finally(() => {
    for (const [key, value] of previousValues.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

function loadInstructionsModule(capabilityAvailable: boolean) {
  delete require.cache[configModulePath];
  delete require.cache[instructionsModulePath];

  const capabilityModule = require(capabilityModulePath) as typeof import('../src/lark-cli/im-file-delivery-capability');
  const originalDetector = capabilityModule.detectLarkImFileDeliveryAvailable;
  (capabilityModule as any).detectLarkImFileDeliveryAvailable = async () => capabilityAvailable;

  return {
    module: require(instructionsModulePath) as typeof import('../src/agy/system-instructions'),
    restore(): void {
      (capabilityModule as any).detectLarkImFileDeliveryAvailable = originalDetector;
      delete require.cache[configModulePath];
      delete require.cache[instructionsModulePath];
    },
  };
}

async function main(): Promise<void> {
  await withEnv({
    AGY_SYSTEM_INSTRUCTIONS: undefined,
  }, async () => {
    const loaded = loadInstructionsModule(false);
    try {
      const instructions = await loaded.module.resolveAgySystemInstructions();
      assert.match(instructions ?? '', /飞书 Bot/);
      assert.doesNotMatch(instructions ?? '', /上传并发送到当前飞书会话是默认交付动作/);
    } finally {
      loaded.restore();
    }
  });

  await withEnv({
    AGY_SYSTEM_INSTRUCTIONS: undefined,
  }, async () => {
    const loaded = loadInstructionsModule(true);
    try {
      const instructions = await loaded.module.resolveAgySystemInstructions('oc_agy_chat');
      assert.match(instructions ?? '', /飞书 Bot/);
      assert.match(instructions ?? '', /上传并发送到当前飞书会话是默认交付动作/);
      assert.match(instructions ?? '', /当前飞书会话 chat_id: oc_agy_chat/);
      assert.match(instructions ?? '', /lark-cli im \+messages-send --as bot --chat-id oc_agy_chat --file/);
      assert.match(instructions ?? '', /lark-cli im \+messages-send --as bot --chat-id oc_agy_chat --image/);
      assert.match(instructions ?? '', /相对路径/);
    } finally {
      loaded.restore();
    }
  });

  await withEnv({
    AGY_SYSTEM_INSTRUCTIONS: '   ',
  }, async () => {
    const loaded = loadInstructionsModule(true);
    try {
      const instructions = await loaded.module.resolveAgySystemInstructions();
      assert.equal(instructions, null);
    } finally {
      loaded.restore();
    }
  });

  console.log('agy-system-instructions.test.ts passed');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
