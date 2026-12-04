import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  AgyAcpProcess,
} = require('../src/agy/acp-process') as typeof import('../src/agy/acp-process');

type ExitSignal = NodeJS.Signals | null;

const quietLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number;
  exitCode: number | null = null;
  signalCode: ExitSignal = null;
  killSignals: NodeJS.Signals[] = [];
  private readonly onKill?: (signal: NodeJS.Signals, child: FakeChildProcess) => void;

  constructor(pid: number, onKill?: (signal: NodeJS.Signals, child: FakeChildProcess) => void) {
    super();
    this.pid = pid;
    this.onKill = onKill;
  }

  finish(code: number | null, signal: ExitSignal): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  fail(error: Error): void {
    this.emit('error', error);
  }

  kill(signal: NodeJS.Signals): boolean {
    this.killSignals.push(signal);
    this.onKill?.(signal, this);
    return true;
  }
}

async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T> | T): Promise<T> {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });

  try {
    return await fn();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(process, 'platform', originalDescriptor);
    }
  }
}

const fakeSpawnTarget = {
  command: 'fake-agy',
  args: ['acp', '--dangerously-skip-permissions'],
  launchDescription: 'fake spawn',
};

async function main(): Promise<void> {
  // 1. Guards before start and double start
  {
    const child = new FakeChildProcess(100);
    const proc = new AgyAcpProcess({
      logger: quietLogger as any,
      spawnFactory: () => child,
      spawnTarget: fakeSpawnTarget,
    });

    assert.throws(() => proc.stdin, /has not been started/);
    await assert.rejects(() => proc.onExit(), /has not been started/);

    proc.start();
    assert.throws(() => proc.start(), /already running/);
    child.finish(0, null);
    await proc.onExit();
  }

  // 2. Restart after clean exit + stdout line framing & unsubscribe
  {
    const children = [new FakeChildProcess(101), new FakeChildProcess(102)];
    let spawnIndex = 0;
    const proc = new AgyAcpProcess({
      logger: quietLogger as any,
      spawnFactory: () => children[spawnIndex++],
      spawnTarget: fakeSpawnTarget,
    });

    const lines: string[] = [];
    const unsubscribe = proc.onLine((line) => lines.push(line));

    proc.start();
    children[0].stdout.write('{"id":1}\n{"id":2}\r\n');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(lines, ['{"id":1}', '{"id":2}']);

    unsubscribe();
    children[0].stdout.write('{"id":3}\n');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(lines, ['{"id":1}', '{"id":2}']);

    const firstExit = proc.onExit();
    children[0].finish(0, null);
    assert.deepEqual(await firstExit, { code: 0, signal: null });

    proc.start();
    const secondExit = proc.onExit();
    children[1].finish(0, null);
    assert.deepEqual(await secondExit, { code: 0, signal: null });
  }

  // 3. Process error event finalizes exit and permits clean restart
  {
    const children = [new FakeChildProcess(111), new FakeChildProcess(112)];
    let spawnIndex = 0;
    const proc = new AgyAcpProcess({
      logger: quietLogger as any,
      spawnFactory: () => children[spawnIndex++],
      spawnTarget: fakeSpawnTarget,
    });

    proc.start();
    const firstExit = proc.onExit();
    children[0].fail(new Error('synthetic spawn error'));
    assert.deepEqual(await firstExit, { code: null, signal: null });

    proc.start();
    const secondExit = proc.onExit();
    children[1].finish(0, null);
    assert.deepEqual(await secondExit, { code: 0, signal: null });
  }

  // 4. Graceful stop when stdin.end() leads to exit
  {
    const child = new FakeChildProcess(121);
    const proc = new AgyAcpProcess({
      logger: quietLogger as any,
      spawnFactory: () => child,
      spawnTarget: fakeSpawnTarget,
    });

    child.stdin.on('finish', () => {
      child.finish(0, null);
    });

    proc.start();
    assert.deepEqual(await proc.stop(), { code: 0, signal: null });
    assert.deepEqual(child.killSignals, []);
  }

  // 5. Rolling stderrTailBytes truncation
  {
    const child = new FakeChildProcess(201);
    const proc = new AgyAcpProcess({
      logger: quietLogger as any,
      stderrTailBytes: 4,
      spawnFactory: () => child,
      spawnTarget: fakeSpawnTarget,
    });

    proc.start();
    child.stderr.write('abc');
    child.stderr.write('def');
    child.finish(1, null);
    await proc.onExit();
    assert.equal(proc.getStderrTail(), 'cdef');
  }

  // 6. Linux SIGTERM -> SIGKILL escalation
  await withPlatform('linux', async () => {
    const child = new FakeChildProcess(301, (signal, currentChild) => {
      if (signal === 'SIGKILL') {
        currentChild.finish(null, 'SIGKILL');
      }
    });
    const proc = new AgyAcpProcess({
      logger: quietLogger as any,
      stopExitTimeoutMs: 5,
      spawnFactory: () => child,
      spawnTarget: fakeSpawnTarget,
    });

    proc.start();
    const exit = await proc.stop();
    assert.deepEqual(child.killSignals, ['SIGTERM', 'SIGKILL']);
    assert.deepEqual(exit, { code: null, signal: 'SIGKILL' });
  });

  // 7. Windows taskkill -> SIGTERM escalation
  await withPlatform('win32', async () => {
    let taskKillPid: number | undefined;
    const child = new FakeChildProcess(401, (signal, currentChild) => {
      if (signal === 'SIGTERM') {
        currentChild.finish(null, 'SIGTERM');
      }
    });
    const proc = new AgyAcpProcess({
      logger: quietLogger as any,
      stopExitTimeoutMs: 5,
      spawnFactory: () => child,
      spawnTarget: fakeSpawnTarget,
      taskKill: async (pid) => {
        taskKillPid = pid;
      },
    });

    proc.start();
    const exit = await proc.stop();
    assert.equal(taskKillPid, 401);
    assert.deepEqual(child.killSignals, ['SIGTERM']);
    assert.deepEqual(exit, { code: null, signal: 'SIGTERM' });
  });

  // 8. Stop timeout rejects with pid and stderr tail when child ignores all kill signals
  await withPlatform('linux', async () => {
    const child = new FakeChildProcess(501);
    const proc = new AgyAcpProcess({
      logger: quietLogger as any,
      stopExitTimeoutMs: 5,
      spawnFactory: () => child,
      spawnTarget: fakeSpawnTarget,
    });

    proc.start();
    child.stderr.write('stuck-process-detail');
    await assert.rejects(
      () => proc.stop(),
      /did not exit after stop attempts \(pid=501\).*stuck-process-detail/,
    );
    child.finish(null, 'SIGKILL');
  });

  console.log('agy-acp-process.test.ts passed');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
