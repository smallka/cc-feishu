import assert from 'assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

type ConfigModule = typeof import('../src/config');

const sandboxRoot = mkdtempSync(path.join(tmpdir(), 'cc-feishu-config-'));
const originalCwd = process.cwd();

function loadConfig(): ConfigModule['default'] {
  const modulePath = require.resolve('../src/config');
  delete require.cache[modulePath];
  return (require('../src/config') as ConfigModule).default;
}

function withEnv(env: Record<string, string | undefined>, run: () => void): void {
  const previousValues = new Map<string, string | undefined>();

  for (const [key, value] of Object.entries(env)) {
    previousValues.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    run();
  } finally {
    for (const [key, value] of previousValues.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function main(): Promise<void> {
  try {
    withEnv({
      FEISHU_APP_ID: 'test-app-id',
      FEISHU_APP_SECRET: 'test-app-secret',
      FEISHU_ALLOWED_OPEN_IDS: 'ou_admin',
    }, () => {
      withEnv({
        AGENT_WORK_ROOT: 'C:\\work\\preferred-root',
        CHAT_BINDINGS_FILE: undefined,
        AGENT_IDLE_TTL_MS: undefined,
        AGENT_SESSION_DAY_CUTOFF_HOUR: undefined,
        AGENT_STALLED_TASK_HEARTBEAT_THRESHOLDS_MS: undefined,
        AGENT_STALLED_TASK_HEARTBEAT_INTERVAL_MS: undefined,
      }, () => {
        const config = loadConfig();
        assert.equal((config as any).agent.workRoot, 'C:\\work\\preferred-root');
        assert.equal((config as any).agent.idleTtlMs, 4 * 60 * 60 * 1000);
        assert.equal((config as any).agent.sessionDayCutoffHour, 5);
        assert.deepEqual(
          (config as any).agent.stalledTaskHeartbeatThresholdsMs,
          [2 * 60 * 1000, 5 * 60 * 1000, 10 * 60 * 1000],
        );
        assert.equal((config as any).agent.stalledTaskHeartbeatIntervalMs, 10 * 60 * 1000);
        assert.match((config as any).codex.developerInstructions, /飞书 Bot/);
      });

      withEnv({
        AGENT_IDLE_TTL_MS: '60000',
        AGENT_SESSION_DAY_CUTOFF_HOUR: '4',
        AGENT_STALLED_TASK_HEARTBEAT_THRESHOLDS_MS: '1000,3000,9000',
        AGENT_STALLED_TASK_HEARTBEAT_INTERVAL_MS: '12000',
      }, () => {
        const config = loadConfig();
        assert.equal((config as any).agent.idleTtlMs, 60_000);
        assert.equal((config as any).agent.sessionDayCutoffHour, 4);
        assert.deepEqual((config as any).agent.stalledTaskHeartbeatThresholdsMs, [1000, 3000, 9000]);
        assert.equal((config as any).agent.stalledTaskHeartbeatIntervalMs, 12000);
      });

      withEnv({
        CODEX_DEVELOPER_INSTRUCTIONS: ' custom codex instructions ',
      }, () => {
        const config = loadConfig();
        assert.equal((config as any).codex.developerInstructions, 'custom codex instructions');
      });

      withEnv({
        CODEX_DEVELOPER_INSTRUCTIONS: '   ',
      }, () => {
        const config = loadConfig();
        assert.equal((config as any).codex.developerInstructions, null);
      });

      withEnv({
        AGENT_PROVIDER: 'agy',
        AGY_MODEL: ' gemini-4-neon-high ',
        AGY_SYSTEM_INSTRUCTIONS: undefined,
      }, () => {
        const config = loadConfig();
        assert.equal(config.agent.provider, 'agy');
        assert.equal(config.agy.model, 'gemini-4-neon-high');
        assert.match(config.agy.systemInstructions ?? '', /飞书 Bot/);
      });

      withEnv({
        AGY_MODEL: '   ',
        AGY_SYSTEM_INSTRUCTIONS: ' custom agy instructions ',
      }, () => {
        const config = loadConfig();
        assert.equal(config.agy.model, undefined);
        assert.equal(config.agy.systemInstructions, 'custom agy instructions');
      });

      withEnv({
        AGY_SYSTEM_INSTRUCTIONS: '   ',
      }, () => {
        const config = loadConfig();
        assert.equal(config.agy.systemInstructions, null);
      });

      process.chdir(sandboxRoot);
      withEnv({
        AGENT_WORK_ROOT: '',
        CHAT_BINDINGS_FILE: 'data/chat-bindings.json',
      }, () => {
        const config = loadConfig();
        assert.equal((config as any).agent.workRoot, sandboxRoot);
        assert.equal(
          config.storage.chatBindingsFile,
          path.resolve(sandboxRoot, 'data/chat-bindings.json'),
        );
      });
    });

    const defaultEnvFile = path.join(sandboxRoot, '.env');
    writeFileSync(defaultEnvFile, [
      'FEISHU_APP_ID=default-app-id',
      'FEISHU_APP_SECRET=default-app-secret',
      'AGENT_WORK_ROOT=C:\\work\\default-root',
    ].join('\n'), 'utf8');

    process.chdir(sandboxRoot);
    withEnv({
      FEISHU_APP_ID: undefined,
      FEISHU_APP_SECRET: undefined,
      AGENT_WORK_ROOT: undefined,
    }, () => {
      const config = loadConfig();
      assert.equal(config.feishu.appId, 'default-app-id');
      assert.equal(config.feishu.appSecret, 'default-app-secret');
      assert.equal((config as any).agent.workRoot, 'C:\\work\\default-root');
    });

    console.log('config.test.ts passed');
  } finally {
    process.chdir(originalCwd);
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
