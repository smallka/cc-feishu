import assert from 'node:assert/strict';
import { normalizeAuthStatus, resolveLarkCliCommand } from './feishu-e2e-utils';

function main(): void {
  const v1097Status = normalizeAuthStatus({
    ok: true,
    appId: 'cli_dev_app',
    identity: 'user',
    verified: true,
    identities: {
      user: {
        openId: 'ou_dev_user',
        userName: 'Dev User',
        tokenStatus: 'valid',
        available: true,
        verified: true,
      },
    },
  });
  assert.deepEqual(v1097Status, {
    appId: 'cli_dev_app',
    identity: 'user',
    userOpenId: 'ou_dev_user',
    userName: 'Dev User',
    tokenStatus: 'valid',
    userAvailable: true,
    userVerified: true,
  });

  const legacyWrappedStatus = normalizeAuthStatus({
    data: {
      appId: 'cli_legacy_app',
      identity: 'user',
      userOpenId: 'ou_legacy_user',
      userName: 'Legacy User',
      tokenStatus: 'valid',
    },
  });
  assert.deepEqual(legacyWrappedStatus, {
    appId: 'cli_legacy_app',
    identity: 'user',
    userOpenId: 'ou_legacy_user',
    userName: 'Legacy User',
    tokenStatus: 'valid',
    userAvailable: undefined,
    userVerified: undefined,
  });

  assert.deepEqual(resolveLarkCliCommand('linux', {}), {
    command: 'lark-cli',
    prefixArgs: [],
  });
  assert.deepEqual(resolveLarkCliCommand('win32', { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }), {
    command: 'cmd.exe',
    prefixArgs: ['/d', '/s', '/c', 'lark-cli'],
  });
  assert.deepEqual(resolveLarkCliCommand('linux', { LARK_CLI_BIN: '/custom/lark-cli' }), {
    command: '/custom/lark-cli',
    prefixArgs: [],
  });

  console.log('feishu-e2e-utils.test.ts passed');
}

main();
