import assert from 'node:assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const sessionModulePath = require.resolve('../src/codex-minimal/session');
const launchModulePath = require.resolve('../src/codex/launch');
const agentModulePath = require.resolve('../src/codex/agent');

class FakeCodexMinimalSession {
  static instances: FakeCodexMinimalSession[] = [];

  readonly options: Record<string, unknown>;
  running = false;
  alive = true;
  interruptCalls = 0;
  destroyCalls = 0;
  responseText = '';

  constructor(options: Record<string, unknown>) {
    this.options = options;
    FakeCodexMinimalSession.instances.push(this);
  }

  async sendMessage(): Promise<{ text: string; threadId: string | null }> {
    return {
      text: this.responseText,
      threadId: null,
    };
  }

  interrupt(): boolean {
    this.interruptCalls += 1;
    return true;
  }

  isRunning(): boolean {
    return this.running;
  }

  isAlive(): boolean {
    return this.alive;
  }

  async destroy(): Promise<void> {
    this.destroyCalls += 1;
  }

  getThreadId(): string {
    return 'thread-1';
  }
}

function loadCodexAgentModule() {
  const sessionModule = require(sessionModulePath) as typeof import('../src/codex-minimal/session');
  const launchModule = require(launchModulePath) as typeof import('../src/codex/launch');
  const originalSessionClass = sessionModule.CodexMinimalSession;
  const originalResolveLaunchOverrides = launchModule.resolveLegacyCodexLaunchOverrides;

  (sessionModule as any).CodexMinimalSession = FakeCodexMinimalSession;
  (launchModule as any).resolveLegacyCodexLaunchOverrides = () => ({});
  delete require.cache[agentModulePath];

  return {
    module: require(agentModulePath) as typeof import('../src/codex/agent'),
    restore(): void {
      (sessionModule as any).CodexMinimalSession = originalSessionClass;
      (launchModule as any).resolveLegacyCodexLaunchOverrides = originalResolveLaunchOverrides;
      delete require.cache[agentModulePath];
    },
  };
}

async function main(): Promise<void> {
  const loaded = loadCodexAgentModule();

  try {
    FakeCodexMinimalSession.instances.length = 0;
    const { CodexAgent } = loaded.module;
    const agent = new CodexAgent('oc_test', 'C:\\work\\repo-alpha', 'resume-session-id');

    assert.equal(FakeCodexMinimalSession.instances.length, 1);
    const session = FakeCodexMinimalSession.instances[0];
    assert.equal(session.options.resumeSessionId, 'resume-session-id');
    assert.equal(typeof session.options.developerInstructionsProvider, 'function');
    assert.equal(agent.isAlive(), true);

    for (const text of ['', ' \n\t', 'normal response']) {
      session.responseText = text;
      let callbackStarted!: () => void;
      const started = new Promise<void>(resolve => { callbackStarted = resolve; });
      let releaseResponse!: () => void;
      const responseGate = new Promise<void>(resolve => { releaseResponse = resolve; });
      let delivered = false;
      let turnFinished = false;
      agent.onResponse(async response => {
        assert.equal(response, text.trim() ? text : '已完成处理，但模型未返回文本内容。');
        callbackStarted();
        await responseGate;
        delivered = true;
      });
      const turn = agent.sendMessage('test response').then(() => { turnFinished = true; });
      await started;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(turnFinished, false, 'Codex sendMessage must await response delivery');
      releaseResponse(); await turn;
      assert.equal(delivered, true);
    }

    session.alive = false;
    assert.equal(agent.isAlive(), false);

    session.running = true;
    await agent.destroy();

    assert.equal(session.destroyCalls, 1);
  } finally {
    loaded.restore();
  }

  console.log('codex-agent.test.ts passed');
}

void main().then(runClaudeResponseDeliveryRegression).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function runClaudeResponseDeliveryRegression(): Promise<void> {
  process.env.FEISHU_APP_ID = 'test-app-id';
  process.env.FEISHU_APP_SECRET = 'test-app-secret';

  const { CLIBridge } = require('../src/claude/bridge') as typeof import('../src/claude/bridge');
  const { CLILauncher } = require('../src/claude/launcher') as typeof import('../src/claude/launcher');
  const { Agent } = require('../src/claude/agent') as typeof import('../src/claude/agent');

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(yes => { resolve = yes; });
    return { promise, resolve };
  }
  function finish(bridge: InstanceType<typeof CLIBridge>): void {
    bridge.handleCLIData(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'response' }] } }));
    bridge.handleCLIData(JSON.stringify({ type: 'result' }));
  }

  async function main(): Promise<void> {
    const launcherOriginals = { start: CLILauncher.prototype.start, getProcess: CLILauncher.prototype.getProcess,
      kill: CLILauncher.prototype.kill };
    const bridgeOriginals = { attachProcess: CLIBridge.prototype.attachProcess, waitForInit: CLIBridge.prototype.waitForInit };
    try {
      CLILauncher.prototype.start = () => {};
      CLILauncher.prototype.getProcess = () => ({ killed: false, stdin: { write: () => true } }) as unknown as ReturnType<InstanceType<typeof CLILauncher>['getProcess']>;
      CLILauncher.prototype.kill = async () => {};
      CLIBridge.prototype.attachProcess = function (child) { (this as any).process = child; };
      CLIBridge.prototype.waitForInit = async () => {};

      const agent = new Agent('chat', process.cwd());
      const bridge = (agent as any).bridge as InstanceType<typeof CLIBridge>;
      const started = deferred(); const responseGate = deferred(); const completeGate = deferred();
      const events: string[] = [];
      agent.onResponse(async text => {
        assert.equal(text, 'response'); events.push('response start'); started.resolve();
        await responseGate.promise; events.push('response done');
      });
      const turn = agent.sendMessage('task', { onComplete: async () => {
        events.push('complete start'); await completeGate.promise; events.push('complete done');
      } }).then(() => { events.push('turn done'); });
      await new Promise<void>(resolve => setImmediate(resolve));
      finish(bridge); await started.promise;
      bridge.handleCLIData(JSON.stringify({ type: 'result' }));
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(events, ['response start']);
      responseGate.resolve(); await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(events, ['response start', 'response done', 'complete start']);
      completeGate.resolve(); await turn;
      assert.deepEqual(events, ['response start', 'response done', 'complete start', 'complete done', 'turn done']);

      for (const failure of ['sync', 'async'] as const) {
        agent.onResponse(failure === 'sync' ? () => { throw new Error('sync callback failed'); }
          : async () => { throw new Error('async callback failed'); });
        let completeCalled = false;
        const failedCallbackTurn = agent.sendMessage('task', { onComplete: async () => {
          completeCalled = true;
          throw new Error('complete failed');
        } });
        await new Promise<void>(resolve => setImmediate(resolve));
        finish(bridge);
        await failedCallbackTurn;
        assert.equal(completeCalled, true, 'callback errors must not prevent completion/settlement');
      }

      // After failed callbacks, another turn still settles, even without assistant text.
      const empty = agent.sendMessage('empty');
      await new Promise<void>(resolve => setImmediate(resolve));
      bridge.handleCLIData(JSON.stringify({ type: 'result' }));
      await empty;
      await agent.destroy();
      console.log('codex-agent.test.ts: Claude response delivery regressions passed');
    } finally {
      Object.assign(CLILauncher.prototype, launcherOriginals);
      Object.assign(CLIBridge.prototype, bridgeOriginals);
    }
  }

  const watchdog = setTimeout(() => { console.error('Claude response delivery regressions timed out'); process.exit(1); }, 15_000);
  try { await main(); } finally { clearTimeout(watchdog); }
}
