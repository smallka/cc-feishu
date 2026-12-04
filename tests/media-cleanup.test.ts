import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  cleanupExpiredMediaFiles,
} = require('../src/services/message.service') as typeof import('../src/services/message.service');

async function main(): Promise<void> {
  const mediaDir = mkdtempSync(join(tmpdir(), 'cc-feishu-media-cleanup-'));
  try {
    const nowMs = Date.now();
    const expiredFile = join(mediaDir, 'old.png');
    const keep1 = join(mediaDir, 'recent-1.png');
    const keep2 = join(mediaDir, 'recent-2.png');
    const keep3 = join(mediaDir, 'recent-3.png');

    writeFileSync(expiredFile, 'old');
    writeFileSync(keep1, '1');
    writeFileSync(keep2, '2');
    writeFileSync(keep3, '3');

    const oldDate = new Date(nowMs - 48 * 60 * 60 * 1000);
    utimesSync(expiredFile, oldDate, oldDate);
    utimesSync(keep1, new Date(nowMs - 30_000), new Date(nowMs - 30_000));
    utimesSync(keep2, new Date(nowMs - 20_000), new Date(nowMs - 20_000));
    utimesSync(keep3, new Date(nowMs - 10_000), new Date(nowMs - 10_000));

    // Delete files older than 24h AND cap remaining files at 2 (dropping oldest recent-1.png)
    const deleted = await cleanupExpiredMediaFiles(mediaDir, {
      maxAgeMs: 24 * 60 * 60 * 1000,
      maxFiles: 2,
      nowMs,
    });

    assert.equal(deleted, 2);
    assert.equal(existsSync(expiredFile), false, 'expired file should be removed');
    assert.equal(existsSync(keep1), false, 'oldest overflow file should be removed');
    assert.equal(existsSync(keep2), true, 'newer file should be retained');
    assert.equal(existsSync(keep3), true, 'newest file should be retained');

    console.log('media-cleanup.test.ts passed');
  } finally {
    rmSync(mediaDir, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
