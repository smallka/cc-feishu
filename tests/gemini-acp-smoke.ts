import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  GeminiAcpSession,
  GeminiTurnAbortedError,
} = require('../src/gemini/session') as typeof import('../src/gemini/session');
const { resolveGeminiLaunchConfig } = require('../src/gemini/launch') as typeof import('../src/gemini/launch');

interface RecordedRequest {
  url: string;
  contentsCount: number;
  lastUserText: string | null;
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
      recordedRequests.push({
        url: req.url ?? '',
        contentsCount: Array.isArray(contents) ? contents.length : 0,
        lastUserText,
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
  const launchConfig = resolveGeminiLaunchConfig();

  const session = new GeminiAcpSession({
    workingDirectory,
    model: 'gemini-4-hydrogen-medium',
    commandOverride: launchConfig.executablePath,
    authMethodId: 'gemini-api-key',
    env: {
      ...process.env,
      HOME: isolatedHome,
      GEMINI_API_KEY: 'smoke-dummy-key',
      GOOGLE_GEMINI_BASE_URL: gateway.baseUrl,
    },
  });

  try {
    const turn1Activities: string[] = [];
    const turn1 = await session.sendMessage('SMOKE_TURN_1', {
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

    const turn2 = await session.sendMessage('SMOKE_TURN_2');
    assert.equal(turn2.sessionId, turn1.sessionId);
    assert.equal(turn2.text, 'SMOKE_TURN_2_OK');
    const turn2Req = gateway.recordedRequests.find((req) => req.lastUserText?.includes('SMOKE_TURN_2'));
    assert.ok(turn2Req && turn2Req.contentsCount >= 3, 'expected multi-turn history on turn 2');

    let cancelSent = false;
    const cancelTurnPromise = session.sendMessage('SMOKE_CANCEL', {
      onActivity: (event) => {
        if (!cancelSent && event?.phase === 'turn_running' && event.reason === 'agent_message_chunk') {
          cancelSent = session.interrupt();
        }
      },
    });
    await assert.rejects(
      cancelTurnPromise,
      (error: unknown) => error instanceof GeminiTurnAbortedError,
    );
    assert.equal(cancelSent, true, 'expected interrupt() to return true');
    assert.equal(session.isAlive(), true, 'expected session to remain alive after cancel');

    const turn4 = await session.sendMessage('SMOKE_TURN_4');
    assert.equal(turn4.text, 'SMOKE_POST_CANCEL_OK');

    console.log(`gemini-acp-smoke.ts passed via ${launchConfig.executablePath} (sessionId=${turn1.sessionId})`);
  } finally {
    await session.close();
    await gateway.close();
    fs.rmSync(workingDirectory, { recursive: true, force: true });
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
