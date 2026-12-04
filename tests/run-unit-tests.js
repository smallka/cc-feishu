#!/usr/bin/env node

const { mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const testsDir = __dirname;
const testFiles = readdirSync(testsDir)
  .filter((file) => file.endsWith('.test.ts'))
  .sort();

if (testFiles.length === 0) {
  console.error('No unit test files matched tests/*.test.ts');
  process.exit(1);
}

for (const file of testFiles) {
  const testPath = join(testsDir, file);
  console.log(`\n> ${file}`);

  const env = { ...process.env };
  let tempBindingsDir = null;
  if (file !== 'config.test.ts' && !env.CHAT_BINDINGS_FILE) {
    tempBindingsDir = mkdtempSync(join(tmpdir(), 'cc-feishu-unit-bindings-'));
    env.CHAT_BINDINGS_FILE = join(tempBindingsDir, 'chat-bindings.json');
  }

  let result;
  try {
    result = spawnSync(
      process.execPath,
      ['-r', 'ts-node/register', testPath],
      {
        cwd: join(testsDir, '..'),
        env,
        stdio: 'inherit',
      },
    );
  } finally {
    if (tempBindingsDir) {
      rmSync(tempBindingsDir, { recursive: true, force: true });
    }
  }

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }

  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
}
