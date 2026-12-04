import assert from 'node:assert/strict';

const launchModulePath = '../src/gemini/launch';

function loadLaunchModule() {
  delete require.cache[require.resolve(launchModulePath)];
  return require(launchModulePath) as typeof import('../src/gemini/launch');
}

const originalGeminiCmd = process.env.GEMINI_CMD;

try {
  delete process.env.GEMINI_CMD;
  const launch = loadLaunchModule();

  assert.equal(launch.resolveGeminiLaunchConfig().executablePath, 'gemini');
  assert.deepEqual(launch.buildGeminiAcpArgs(), ['--acp', '--approval-mode', 'yolo', '--skip-trust']);
  assert.deepEqual(
    launch.buildGeminiAcpArgs({ model: ' gemini-2.5-flash ', approvalMode: 'auto_edit', skipTrust: false }),
    ['--acp', '--approval-mode', 'auto_edit', '-m', 'gemini-2.5-flash'],
  );

  const linuxTarget = launch.resolveGeminiAcpSpawnTarget({
    model: 'gemini-2.5-pro',
    approvalMode: 'yolo',
    platform: 'linux',
  });
  assert.equal(linuxTarget.command, 'gemini');
  assert.deepEqual(linuxTarget.args, ['--acp', '--approval-mode', 'yolo', '--skip-trust', '-m', 'gemini-2.5-pro']);

  const winTarget = launch.resolveGeminiAcpSpawnTarget({
    model: 'gemini-2.5-pro',
    approvalMode: 'yolo',
    platform: 'win32',
  });
  assert.equal(winTarget.command, 'cmd.exe');
  assert.deepEqual(
    winTarget.args,
    ['/d', '/s', '/c', 'gemini', '--acp', '--approval-mode', 'yolo', '--skip-trust', '-m', 'gemini-2.5-pro'],
  );

  process.env.GEMINI_CMD = '  /usr/local/bin/gemini  ';
  assert.equal(launch.resolveGeminiLaunchConfig().executablePath, '/usr/local/bin/gemini');
  assert.equal(
    launch.resolveGeminiAcpSpawnTarget({ platform: 'linux' }).command,
    '/usr/local/bin/gemini',
  );

  console.log('gemini-launch-config.test.ts passed');
} finally {
  if (originalGeminiCmd === undefined) {
    delete process.env.GEMINI_CMD;
  } else {
    process.env.GEMINI_CMD = originalGeminiCmd;
  }
}
