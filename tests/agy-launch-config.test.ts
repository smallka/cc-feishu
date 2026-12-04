import assert from 'node:assert/strict';

const launchModulePath = '../src/agy/launch';

function loadLaunchModule() {
  delete require.cache[require.resolve(launchModulePath)];
  return require(launchModulePath) as typeof import('../src/agy/launch');
}

const launch = loadLaunchModule();

assert.deepEqual(launch.buildAgyAcpArgs(), ['acp', '--dangerously-skip-permissions']);

// Linux default when agy is on PATH
{
  const config = launch.resolveAgyLaunchConfig({
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    homeDir: '/home/tester',
    existsSyncFn: (filePath) => filePath === '/usr/local/bin/agy',
  });
  assert.equal(config.executablePath, 'agy');

  const target = launch.resolveAgyAcpSpawnTarget({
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
  const config = launch.resolveAgyLaunchConfig({
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    homeDir: '/home/tester',
    existsSyncFn: (filePath) => filePath === '/home/tester/.local/bin/agy',
  });
  assert.equal(config.executablePath, '/home/tester/.local/bin/agy');
}

// Windows trampoline when bare command is used (not found in fallback paths)
{
  const target = launch.resolveAgyAcpSpawnTarget({
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\tester',
    existsSyncFn: () => false,
  });
  assert.equal(target.command, 'cmd.exe');
  assert.deepEqual(target.args, ['/d', '/s', '/c', 'agy', 'acp', '--dangerously-skip-permissions']);
}

// Windows auto-detection of %LOCALAPPDATA%\agy\bin\agy.exe spawns .exe directly (handles spaces safely)
{
  const exePath = 'C:\\Users\\John Doe\\AppData\\Local\\agy\\bin\\agy.exe';
  const config = launch.resolveAgyLaunchConfig({
    platform: 'win32',
    env: {
      PATH: 'C:\\Windows\\System32',
      LOCALAPPDATA: 'C:\\Users\\John Doe\\AppData\\Local',
    },
    homeDir: 'C:\\Users\\John Doe',
    existsSyncFn: (filePath) => filePath === exePath,
  });
  assert.equal(config.executablePath, exePath);

  const target = launch.resolveAgyAcpSpawnTarget({
    platform: 'win32',
    env: {
      PATH: 'C:\\Windows\\System32',
      LOCALAPPDATA: 'C:\\Users\\John Doe\\AppData\\Local',
    },
    homeDir: 'C:\\Users\\John Doe',
    existsSyncFn: (filePath) => filePath === exePath,
  });
  assert.equal(target.command, exePath);
  assert.deepEqual(target.args, ['acp', '--dangerously-skip-permissions']);
}

// Windows fallback to <homeDir>\AppData\Local\agy\bin\agy.exe when LOCALAPPDATA is unset
{
  const exePath = 'C:\\Users\\tester\\AppData\\Local\\agy\\bin\\agy.exe';
  const config = launch.resolveAgyLaunchConfig({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32' },
    homeDir: 'C:\\Users\\tester',
    existsSyncFn: (filePath) => filePath === exePath,
  });
  assert.equal(config.executablePath, exePath);
}

// Explicit AGY_CMD override
{
  const config = launch.resolveAgyLaunchConfig({
    platform: 'linux',
    env: { AGY_CMD: '  /opt/bin/agy  ' },
    existsSyncFn: () => false,
  });
  assert.equal(config.executablePath, '/opt/bin/agy');

  const target = launch.resolveAgyAcpSpawnTarget({
    platform: 'linux',
    env: { AGY_CMD: '  /opt/bin/agy  ' },
    existsSyncFn: () => false,
  });
  assert.equal(target.command, '/opt/bin/agy');
}

console.log('agy-launch-config.test.ts passed');
