import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  AgyAcpSession,
  AgyInputValidationError,
  AgyInvalidModelError,
  AgyTurnAbortedError,
} = require('../src/agy/session') as typeof import('../src/agy/session');
const {
  clearAgyModelCatalogCache,
  queryAgyCatalogViaEphemeralProcess,
  queryAgySessionsViaEphemeralProcess,
} = require('../src/agy/session-history') as typeof import('../src/agy/session-history');
const { resolveAgyLaunchConfig } = require('../src/agy/launch') as typeof import('../src/agy/launch');

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

interface RecordedRequest {
  url: string;
  contentsCount: number;
  lastUserText: string | null;
  hasSystemMarker: boolean;
  hasInlineImage: boolean;
}

function sseEvent(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function makeCandidateChunk(text: string, finishReason?: string) {
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text }],
        },
        ...(finishReason ? { finishReason } : {}),
      },
    ],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    },
  };
}

function extractLastUserText(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const contents = (body as { contents?: unknown }).contents;
  if (!Array.isArray(contents)) {
    return null;
  }

  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const item = contents[i] as { role?: string; parts?: Array<{ text?: string }> };
    if (item?.role === 'user' && Array.isArray(item.parts)) {
      const texts = item.parts.map((part) => part?.text).filter((text): text is string => Boolean(text));
      const joined = texts.join('\n');
      if (joined.includes('<USER_REQUEST>')) {
        return joined;
      }
    }
  }

  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const item = contents[i] as { role?: string; parts?: Array<{ text?: string }> };
    if (item?.role === 'user' && Array.isArray(item.parts)) {
      const texts = item.parts.map((part) => part?.text).filter((text): text is string => Boolean(text));
      if (texts.length > 0) {
        return texts.join('\n');
      }
    }
  }

  return null;
}

async function startMockGateway() {
  const recordedRequests: RecordedRequest[] = [];
  let pendingSlowRes: http.ServerResponse | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown = null;
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = null;
      }

      const lastUserText = extractLastUserText(parsedBody);
      const contents = (parsedBody as { contents?: unknown } | null)?.contents;
      const systemInstruction = JSON.stringify((parsedBody as { systemInstruction?: unknown } | null)?.systemInstruction ?? '');
      recordedRequests.push({
        url: req.url ?? '',
        contentsCount: Array.isArray(contents) ? contents.length : 0,
        lastUserText,
        hasSystemMarker: systemInstruction.includes('FEISHU_SMOKE_SYS_MARKER'),
        hasInlineImage: rawBody.includes('"inlineData"') && rawBody.includes('image/png'),
      });

      if ((req.url ?? '').includes('streamGenerateContent')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        if (lastUserText?.includes('SMOKE_CANCEL')) {
          res.write(sseEvent(makeCandidateChunk('PARTIAL_BEFORE_CANCEL')));
          pendingSlowRes = res;
          req.on('close', () => {
            if (pendingSlowRes === res) {
              pendingSlowRes = null;
            }
          });
          return;
        }

        if (lastUserText?.includes('SMOKE_TURN_1')) {
          res.write(sseEvent(makeCandidateChunk('SMOKE_')));
          setTimeout(() => {
            res.write(sseEvent(makeCandidateChunk('TURN_1_OK', 'STOP')));
            res.end();
          }, 40);
          return;
        }

        if (lastUserText?.includes('SMOKE_TURN_2')) {
          res.write(sseEvent(makeCandidateChunk('SMOKE_TURN_2_OK', 'STOP')));
          res.end();
          return;
        }

        if (lastUserText?.includes('SMOKE_POST_RESUME')) {
          res.write(sseEvent(makeCandidateChunk('SMOKE_POST_RESUME_OK', 'STOP')));
          res.end();
          return;
        }

        res.write(sseEvent(makeCandidateChunk('SMOKE_POST_CANCEL_OK', 'STOP')));
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(makeCandidateChunk('FALLBACK_OK', 'STOP')));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    recordedRequests,
    close: () => new Promise<void>((resolve) => {
      if (pendingSlowRes && !pendingSlowRes.writableEnded) {
        pendingSlowRes.end();
      }
      server.close(() => resolve());
    }),
  };
}

async function main(): Promise<void> {
  const gateway = await startMockGateway();
  const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-feishu-agy-smoke-'));
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-feishu-agy-home-'));
  const imagePath = path.join(workingDirectory, 'probe.png');
  const invalidImagePath = path.join(workingDirectory, 'bad.bmp');
  fs.writeFileSync(imagePath, TINY_PNG_BUFFER);
  fs.writeFileSync(invalidImagePath, 'BM-not-supported');

  const launchConfig = resolveAgyLaunchConfig();
  const smokeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: isolatedHome,
    GEMINI_API_KEY: 'smoke-dummy-key',
    GOOGLE_GEMINI_BASE_URL: gateway.baseUrl,
  };

  let session1: InstanceType<typeof AgyAcpSession> | null = null;
  let session2: InstanceType<typeof AgyAcpSession> | null = null;

  try {
    // 0. Ephemeral cold catalog query returns model families, modes, thoughtLevels, and flat models with ZERO ghost sessions
    clearAgyModelCatalogCache();
    const coldCatalog = await queryAgyCatalogViaEphemeralProcess({
      cwd: workingDirectory,
      commandOverride: launchConfig.executablePath,
      authMethodId: 'gemini-api-key',
      env: smokeEnv,
    });
    assert.ok(coldCatalog.models.length > 0, 'expected cold ephemeral catalog query to return flat models');
    assert.ok(coldCatalog.modelFamilies.length > 0, 'expected cold ephemeral catalog query to return modelFamilies');
    assert.ok(coldCatalog.modes.some((m) => m.modeId === 'plan'), 'expected cold catalog to include plan mode');
    assert.ok(coldCatalog.thoughtLevels.length > 0, 'expected cold catalog to include thoughtLevels');
    const sessionsBeforeChat = await queryAgySessionsViaEphemeralProcess({
      cwd: workingDirectory,
      commandOverride: launchConfig.executablePath,
      authMethodId: 'gemini-api-key',
      env: smokeEnv,
    });
    assert.equal(sessionsBeforeChat.length, 0, 'cold catalog query must leave zero ghost sessions');

    session1 = new AgyAcpSession({
      workingDirectory,
      model: 'gemini-4-hydrogen-medium',
      commandOverride: launchConfig.executablePath,
      authMethodId: 'gemini-api-key',
      systemInstructions: 'FEISHU_SMOKE_SYS_MARKER: User is interacting via Feishu Bot.',
      env: smokeEnv,
    });

    // 1. Turn 1 with image + systemPrompt.append
    const turn1Activities: string[] = [];
    const turn1 = await session1.sendMessage('SMOKE_TURN_1', {
      imagePaths: [imagePath],
      onActivity: (event) => {
        if (event) {
          turn1Activities.push(`${event.phase}:${event.reason}`);
        }
      },
    });
    assert.ok(turn1.sessionId, 'expected non-empty sessionId');
    assert.equal(turn1.stopReason, 'end_turn');
    assert.equal(turn1.text, 'SMOKE_TURN_1_OK');
    assert.ok(turn1Activities.length >= 3, `expected activity events, got ${turn1Activities.length}`);
    assert.ok(
      gateway.recordedRequests.some((req) => req.hasSystemMarker && req.hasInlineImage),
      'expected upstream request to include appended system instructions and inline image',
    );

    // 1b. Unsupported image format fails validation WITHOUT breaking the live ACP session
    await assert.rejects(
      session1.sendMessage('SMOKE_BAD_IMAGE', { imagePaths: [invalidImagePath] }),
      (error: unknown) => error instanceof AgyInputValidationError,
    );
    assert.equal(session1.isAlive(), true, 'bad image must keep live ACP session intact');

    // 2. Dynamic model catalog, model family + thought_level + mode switching, native commands & usage
    const models = await session1.getAvailableModels();
    assert.ok(models.length > 0, 'expected non-empty availableModels');
    const families = await session1.getModelFamilyOptions();
    assert.ok(families.length > 0, 'expected non-empty modelFamilies');
    await assert.rejects(
      session1.setModel('non-existent-model-xyz'),
      (error: unknown) => error instanceof AgyInvalidModelError,
    );
    assert.equal(session1.isAlive(), true, 'invalid setModel must keep live ACP session intact');

    // Switch model family via session/set_config_option, then switch thought_level and mode
    await session1.setModel('gemini-4-neon');
    assert.equal(session1.getCurrentModelFamily(), 'gemini-4-neon');
    await session1.setThoughtLevel('xhigh');
    assert.equal(session1.getCurrentThoughtLevel(), 'xhigh');
    assert.equal(session1.getCurrentModelId(), 'gemini-4-neon-xhigh');

    await session1.setMode('plan');
    assert.equal(session1.getCurrentModeId(), 'plan');
    await session1.setMode('default');
    assert.equal(session1.getCurrentModeId(), 'default');

    // Verify native slash commands & usage were captured from session/update notifications
    const commands = session1.getAvailableCommands();
    assert.ok(
      commands.some((cmd) => cmd.name === 'compact') && commands.some((cmd) => cmd.name === 'plan'),
      `expected available_commands_update to include compact & plan, got ${commands.map((c) => c.name).join(',')}`,
    );
    const usage = session1.getUsage();
    assert.ok(
      usage && typeof usage.contextSize === 'number' && usage.contextSize > 0,
      `expected usage_update contextSize > 0, got ${JSON.stringify(usage)}`,
    );

    const targetModel = models.find((m) => m.modelId !== 'gemini-4-neon-xhigh')?.modelId;
    assert.ok(targetModel, 'expected an alternate modelId to switch to');
    await session1.setModel(targetModel);
    assert.equal(session1.getCurrentModelId(), targetModel);

    // 3. Multi-turn context preservation
    const turn2 = await session1.sendMessage('SMOKE_TURN_2');
    assert.equal(turn2.sessionId, turn1.sessionId);
    assert.equal(turn2.text, 'SMOKE_TURN_2_OK');
    const turn2Req = gateway.recordedRequests.find((req) => req.lastUserText?.includes('SMOKE_TURN_2'));
    assert.ok(turn2Req && turn2Req.contentsCount >= 3, 'expected multi-turn history on turn 2');

    // 4. session/cancel interrupt + post-cancel reuse
    let cancelSent = false;
    const cancelTurnPromise = session1.sendMessage('SMOKE_CANCEL', {
      onActivity: (event) => {
        if (!cancelSent && event?.phase === 'turn_running' && event.reason === 'agent_message_chunk') {
          cancelSent = session1?.interrupt() ?? false;
        }
      },
    });
    await assert.rejects(
      cancelTurnPromise,
      (error: unknown) => error instanceof AgyTurnAbortedError,
    );
    assert.equal(cancelSent, true, 'expected interrupt() to return true');
    assert.equal(session1.isAlive(), true, 'expected session to remain alive after cancel');

    const turn4 = await session1.sendMessage('SMOKE_TURN_4');
    assert.equal(turn4.text, 'SMOKE_POST_CANCEL_OK');

    // 5. ACP session/list returns persisted session with cwd
    const listedSessions = await session1.listSessions(workingDirectory);
    assert.ok(
      listedSessions.some((item) => item.sessionId === turn1.sessionId && item.cwd === workingDirectory),
      'expected session/list to return created session',
    );

    await session1.close();

    // 6. Cross-process session/resume in a fresh agy acp process
    const reqCountBeforeResume = gateway.recordedRequests.length;
    session2 = new AgyAcpSession({
      workingDirectory,
      resumeSessionId: turn1.sessionId,
      commandOverride: launchConfig.executablePath,
      authMethodId: 'gemini-api-key',
      systemInstructions: 'FEISHU_SMOKE_SYS_MARKER: Resumed Feishu session.',
      env: smokeEnv,
    });

    const resumedTurn = await session2.sendMessage('SMOKE_POST_RESUME');
    assert.equal(resumedTurn.sessionId, turn1.sessionId, 'expected resumed sessionId to match');
    assert.equal(resumedTurn.text, 'SMOKE_POST_RESUME_OK');
    const resumedReq = gateway.recordedRequests
      .slice(reqCountBeforeResume)
      .find((req) => req.hasSystemMarker && req.contentsCount >= 4);
    assert.ok(resumedReq, 'expected cross-process resumed turn to include prior history and appended system instructions');

    console.log(`agy-acp-smoke.ts passed via ${launchConfig.executablePath} (sessionId=${turn1.sessionId}, models=${models.length})`);
  } finally {
    clearAgyModelCatalogCache();
    if (session1) {
      await session1.close();
    }
    if (session2) {
      await session2.close();
    }
    await gateway.close();
    fs.rmSync(workingDirectory, { recursive: true, force: true });
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
