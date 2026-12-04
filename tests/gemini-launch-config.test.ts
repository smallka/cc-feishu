import assert from 'node:assert/strict';

const launchModulePath = '../src/gemini/launch';

function loadLaunchModule() {
  delete require.cache[require.resolve(launchModulePath)];
  return require(launchModulePath) as typeof import('../src/gemini/launch');
}

const launch = loadLaunchModule();

assert.deepEqual(launch.buildGeminiAcpArgs(), ['acp', '--dangerously-skip-permissions']);

// Linux default when agy is on PATH
{
  const config = launch.resolveGeminiLaunchConfig({
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    homeDir: '/home/tester',
    existsSyncFn: (filePath) => filePath === '/usr/local/bin/agy',
  });
  assert.equal(config.executablePath, 'agy');

  const target = launch.resolveGeminiAcpSpawnTarget({
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    homeDir: '/home/tester',
    existsSyncFn: (filePath) => filePath === '/usr/local/bin/agy',
  });
  assert.equal(target.command, 'agy');
  assert.deepEqual(target.args, ['acp', '--dangerously-skip-permissions']);
}

// Linux fallback to ~/.local/bin/agy when not on PATH
{
  const config = launch.resolveGeminiLaunchConfig({
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    homeDir: '/home/tester',
    existsSyncFn: (filePath) => filePath === '/home/tester/.local/bin/agy',
  });
  assert.equal(config.executablePath, '/home/tester/.local/bin/agy');
}

// Windows trampoline
{
  const target = launch.resolveGeminiAcpSpawnTarget({
    platform: 'win32',
    env: {},
    existsSyncFn: () => false,
  });
  assert.equal(target.command, 'cmd.exe');
  assert.deepEqual(target.args, ['/d', '/s', '/c', 'agy', 'acp', '--dangerously-skip-permissions']);
}

// Explicit AGY_CMD override
{
  const config = launch.resolveGeminiLaunchConfig({
    platform: 'linux',
    env: { AGY_CMD: '  /opt/bin/agy  ' },
    existsSyncFn: () => false,
  });
  assert.equal(config.executablePath, '/opt/bin/agy');

  const target = launch.resolveGeminiAcpSpawnTarget({
    platform: 'linux',
    env: { AGY_CMD: '  /opt/bin/agy  ' },
    existsSyncFn: () => false,
  });
  assert.equal(target.command, '/opt/bin/agy');
}

console.log('gemini-launch-config.test.ts passed');
