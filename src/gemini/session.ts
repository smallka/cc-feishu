import type { ActivityEvent, OnActivityCallback } from '../agent/types';
import logger from '../utils/logger';
import { GeminiAcpProcess, GeminiAcpProcessExit } from './acp-process';
import { GeminiAcpRpcClient } from './acp-rpc';
import {
  AcpInitializeResult,
  AcpNewSessionResult,
  AcpPromptResult,
  AcpSessionUpdateParams,
  AcpSessionUpdatePayload,
} from './acp-types';
import { GeminiAcpSpawnTarget, resolveGeminiAcpSpawnTarget } from './launch';

const STARTUP_RPC_TIMEOUT_MS = 30_000;
const ACP_PROTOCOL_VERSION = 1;

export interface GeminiAcpSessionOptions {
  workingDirectory: string;
  model?: string;
  commandOverride?: string;
  authMethodId?: string;
  env?: NodeJS.ProcessEnv;
  spawnTarget?: GeminiAcpSpawnTarget;
  startupTimeoutMs?: number;
}

export interface GeminiSendMessageResult {
  text: string;
  sessionId: string | null;
  stopReason: string;
}

export interface GeminiSendMessageOptions {
  onActivity?: OnActivityCallback;
}

export class GeminiConcurrentTurnError extends Error {
  constructor(message = 'A Gemini turn is already in progress for this session.') {
    super(message);
    this.name = 'GeminiConcurrentTurnError';
  }
}

export class GeminiTurnAbortedError extends Error {
  constructor(message = 'The current Gemini turn was aborted.') {
    super(message);
    this.name = 'GeminiTurnAbortedError';
  }
}

type SessionState = 'cold' | 'starting' | 'ready' | 'turn-active' | 'closing' | 'closed' | 'broken';

interface ActiveTurn {
  onActivity?: OnActivityCallback;
  interruptRequested: boolean;
  segments: string[];
  currentSegment: string;
  hadToolActivitySinceLastText: boolean;
}

export class GeminiAcpSession {
  private readonly workingDirectory: string;
  private readonly model?: string;
  private readonly commandOverride?: string;
  private readonly authMethodId?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly explicitSpawnTarget?: GeminiAcpSpawnTarget;
  private readonly startupTimeoutMs: number;

  private acpProcess: GeminiAcpProcess | null = null;
  private rpcClient: GeminiAcpRpcClient | null = null;
  private unsubscribeLines: (() => void) | null = null;
  private unsubscribeNotifications: (() => void) | null = null;
  private sessionId: string | null = null;
  private state: SessionState = 'cold';
  private activeTurn: ActiveTurn | null = null;
  private inFlightPromise: Promise<GeminiSendMessageResult> | null = null;
  private startupPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(options: GeminiAcpSessionOptions) {
    this.workingDirectory = options.workingDirectory;
    this.model = normalizeOptionalString(options.model) ?? undefined;
    this.commandOverride = options.commandOverride;
    this.authMethodId = normalizeOptionalString(options.authMethodId) ?? undefined;
    this.env = options.env;
    this.explicitSpawnTarget = options.spawnTarget;
    this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_RPC_TIMEOUT_MS;
  }

  async sendMessage(
    text: string,
    options?: GeminiSendMessageOptions,
  ): Promise<GeminiSendMessageResult> {
    if (this.inFlightPromise) {
      logger.warn('[GeminiAcpSession] Rejecting concurrent turn', {
        workingDirectory: this.workingDirectory,
        sessionId: this.sessionId,
      });
      throw new GeminiConcurrentTurnError();
    }

    if (this.state === 'closing' || this.state === 'closed') {
      throw new Error('GeminiAcpSession has been closed.');
    }

    if (this.state === 'broken') {
      throw new Error('GeminiAcpSession is broken.');
    }

    logger.info('[GeminiAcpSession] Sending message via ACP', {
      workingDirectory: this.workingDirectory,
      sessionId: this.sessionId,
      model: this.model,
      messageLength: text.length,
    });

    const runPromise = this.runTurn(text, options);
    this.inFlightPromise = runPromise;

    try {
      return await runPromise;
    } finally {
      if (this.inFlightPromise === runPromise) {
        this.inFlightPromise = null;
      }
    }
  }

  interrupt(): boolean {
    if (this.state !== 'turn-active' || !this.activeTurn || !this.rpcClient || !this.sessionId) {
      logger.warn('[GeminiAcpSession] No active turn to interrupt', {
        workingDirectory: this.workingDirectory,
        sessionId: this.sessionId,
        state: this.state,
      });
      return false;
    }

    logger.info('[GeminiAcpSession] Interrupting active turn via session/cancel', {
      workingDirectory: this.workingDirectory,
      sessionId: this.sessionId,
    });

    this.activeTurn.interruptRequested = true;
    try {
      this.rpcClient.notify('session/cancel', {
        sessionId: this.sessionId,
      });
      return true;
    } catch (error) {
      logger.warn('[GeminiAcpSession] Failed to send session/cancel notification', {
        workingDirectory: this.workingDirectory,
        sessionId: this.sessionId,
        error: asError(error, 'session/cancel failed').message,
      });
      return false;
    }
  }

  isAlive(): boolean {
    return this.state !== 'closing' && this.state !== 'closed' && this.state !== 'broken';
  }

  isRunning(): boolean {
    return this.state === 'turn-active' || Boolean(this.inFlightPromise);
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  private getState(): SessionState {
    return this.state;
  }

  private isClosingOrClosed(): boolean {
    return this.state === 'closing' || this.state === 'closed';
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    if (this.state === 'closed') {
      return;
    }

    this.state = 'closing';
    const closeTask = this.performClose();
    this.closePromise = closeTask;
    try {
      await closeTask;
    } finally {
      this.closePromise = null;
    }
  }

  async destroy(): Promise<void> {
    await this.close();
  }

  private async runTurn(
    text: string,
    options?: GeminiSendMessageOptions,
  ): Promise<GeminiSendMessageResult> {
    await this.ensureStarted(options?.onActivity);

    if (!this.rpcClient || !this.sessionId || this.state !== 'ready') {
      throw new Error('Gemini ACP session is not ready.');
    }

    const activeTurn: ActiveTurn = {
      onActivity: options?.onActivity,
      interruptRequested: false,
      segments: [],
      currentSegment: '',
      hadToolActivitySinceLastText: false,
    };

    this.activeTurn = activeTurn;
    this.state = 'turn-active';

    this.emitActivity(activeTurn.onActivity, {
      phase: 'turn_starting',
      reason: 'sending session/prompt',
      method: 'session/prompt',
      threadId: this.sessionId,
    });

    try {
      const promptResult = await this.rpcClient.request<AcpPromptResult>('session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text }],
      });

      const stopReason = normalizeOptionalString(promptResult?.stopReason) ?? 'end_turn';

      if (stopReason === 'cancelled') {
        if (this.state === 'turn-active') {
          this.state = 'ready';
        }
        throw new GeminiTurnAbortedError();
      }

      const finalText = finalizeTurnText(activeTurn);
      if (this.state === 'turn-active') {
        this.state = 'ready';
      }

      this.emitActivity(activeTurn.onActivity, {
        phase: 'turn_finishing',
        reason: `prompt completed (${stopReason})`,
        method: 'session/prompt',
        threadId: this.sessionId,
      });

      return {
        text: finalText,
        sessionId: this.sessionId,
        stopReason,
      };
    } catch (error) {
      if (error instanceof GeminiTurnAbortedError) {
        throw error;
      }

      if (activeTurn.interruptRequested && this.isClosingOrClosed()) {
        throw new GeminiTurnAbortedError();
      }

      if (this.getState() === 'turn-active') {
        this.state = 'broken';
      }

      throw asError(error, 'Gemini ACP turn failed.');
    } finally {
      if (this.activeTurn === activeTurn) {
        this.activeTurn = null;
      }
    }
  }

  private async ensureStarted(onActivity?: OnActivityCallback): Promise<void> {
    if (this.state === 'ready' && this.rpcClient && this.sessionId) {
      return;
    }

    if (this.startupPromise) {
      return this.startupPromise;
    }

    if (this.state !== 'cold') {
      throw new Error(`Cannot start GeminiAcpSession from state "${this.state}".`);
    }

    this.state = 'starting';
    const task = this.startProcessAndSession(onActivity);
    this.startupPromise = task;

    try {
      await task;
    } finally {
      if (this.startupPromise === task) {
        this.startupPromise = null;
      }
    }
  }

  private async startProcessAndSession(onActivity?: OnActivityCallback): Promise<void> {
    this.emitActivity(onActivity, {
      phase: 'starting',
      reason: 'starting agy ACP process',
      method: 'initialize',
    });

    const spawnTarget = this.explicitSpawnTarget ?? resolveGeminiAcpSpawnTarget({
      commandOverride: this.commandOverride,
    });

    const acpProcess = new GeminiAcpProcess({
      cwd: this.workingDirectory,
      env: this.env,
      spawnTarget,
    });

    this.acpProcess = acpProcess;

    try {
      acpProcess.start();
      const rpcClient = new GeminiAcpRpcClient({
        stdin: acpProcess.stdin,
        autoApprovePermissions: true,
      });
      this.rpcClient = rpcClient;

      this.unsubscribeLines = acpProcess.onLine((line) => {
        rpcClient.handleLine(line);
      });
      this.unsubscribeNotifications = rpcClient.onNotification((method, params) => {
        this.handleRpcNotification(method, params);
      });

      void acpProcess.onExit((exit) => {
        this.handleProcessExit(acpProcess, exit);
      });

      const initResult = await rpcClient.request<AcpInitializeResult>(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: {
            name: 'cc-feishu',
            version: '1.0.0',
          },
        },
        this.startupTimeoutMs,
      );

      logger.info('[GeminiAcpSession] ACP initialized', {
        workingDirectory: this.workingDirectory,
        protocolVersion: initResult?.protocolVersion,
        agentName: initResult?.agentInfo?.name,
        agentVersion: initResult?.agentInfo?.version,
      });

      if (this.authMethodId) {
        await rpcClient.request(
          'authenticate',
          { methodId: this.authMethodId },
          this.startupTimeoutMs,
        );
      }

      const sessionResult = await rpcClient.request<AcpNewSessionResult>(
        'session/new',
        {
          cwd: this.workingDirectory,
          mcpServers: [],
        },
        this.startupTimeoutMs,
      );

      const sessionId = normalizeOptionalString(sessionResult?.sessionId);
      if (!sessionId) {
        throw new Error('ACP session/new did not return a sessionId.');
      }

      if (this.model) {
        await rpcClient.request(
          'session/set_model',
          {
            sessionId,
            modelId: this.model,
          },
          this.startupTimeoutMs,
        );
      }

      this.sessionId = sessionId;
      if (this.getState() === 'starting') {
        this.state = 'ready';
      }

      logger.info('[GeminiAcpSession] ACP session created', {
        workingDirectory: this.workingDirectory,
        sessionId,
        currentModeId: sessionResult?.modes?.currentModeId,
        selectedModelId: this.model ?? sessionResult?.models?.currentModelId,
      });

      this.emitActivity(onActivity, {
        phase: 'ready',
        reason: 'agy ACP session ready',
        method: 'session/new',
        threadId: sessionId,
      });
    } catch (error) {
      const stderrTail = acpProcess.getStderrTail();
      const wrapped = appendStderrTail(asError(error, 'Failed to initialize Gemini ACP session.'), stderrTail);
      await this.abortFailedStart(acpProcess, wrapped);
      throw wrapped;
    }
  }

  private handleRpcNotification(method: string, params: Record<string, unknown>): void {
    if (method !== 'session/update') {
      return;
    }

    const activeTurn = this.activeTurn;
    if (!activeTurn) {
      return;
    }

    const updateParams = params as AcpSessionUpdateParams;
    const eventSessionId = normalizeOptionalString(updateParams.sessionId);
    if (this.sessionId && eventSessionId && eventSessionId !== this.sessionId) {
      return;
    }

    const update = updateParams.update;
    if (!update || typeof update !== 'object') {
      return;
    }

    this.applySessionUpdate(activeTurn, update);
  }

  private applySessionUpdate(activeTurn: ActiveTurn, update: AcpSessionUpdatePayload): void {
    const kind = normalizeOptionalString(update.sessionUpdate);
    if (!kind) {
      return;
    }

    this.emitActivity(activeTurn.onActivity, {
      phase: 'turn_running',
      reason: describeSessionUpdate(update, kind),
      method: 'session/update',
      threadId: this.sessionId,
    });

    if (kind === 'agent_message_chunk') {
      if (update._meta?.reset) {
        activeTurn.currentSegment = '';
        activeTurn.hadToolActivitySinceLastText = false;
      }

      if (update.content?.type === 'text' && typeof update.content.text === 'string' && update.content.text.length > 0) {
        if (activeTurn.hadToolActivitySinceLastText && activeTurn.currentSegment.trim()) {
          activeTurn.segments.push(activeTurn.currentSegment.trim());
          activeTurn.currentSegment = '';
        }
        activeTurn.hadToolActivitySinceLastText = false;
        activeTurn.currentSegment += update.content.text;
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      if (activeTurn.currentSegment.trim()) {
        activeTurn.hadToolActivitySinceLastText = true;
      }
    }
  }

  private handleProcessExit(exitedProcess: GeminiAcpProcess, exit: GeminiAcpProcessExit): void {
    if (this.acpProcess !== exitedProcess) {
      return;
    }

    const wasClosing = this.state === 'closing' || this.state === 'closed';
    if (!wasClosing) {
      this.state = 'broken';
    }

    const stderrTail = exitedProcess.getStderrTail();
    const exitError = appendStderrTail(
      new Error(`Gemini ACP process exited unexpectedly (code=${exit.code}, signal=${exit.signal}).`),
      stderrTail,
    );

    this.rpcClient?.closeAllPending(
      wasClosing ? new Error('Gemini ACP session closed.') : exitError,
    );
    this.detachProcessListeners();
    this.acpProcess = null;
    this.rpcClient = null;
  }

  private async abortFailedStart(acpProcess: GeminiAcpProcess, error: Error): Promise<void> {
    if (this.state !== 'closing' && this.state !== 'closed') {
      this.state = 'broken';
    }

    this.rpcClient?.closeAllPending(error);
    this.detachProcessListeners();

    if (this.acpProcess === acpProcess) {
      this.acpProcess = null;
      this.rpcClient = null;
    }

    try {
      await acpProcess.stop();
    } catch (stopError) {
      logger.warn('[GeminiAcpSession] Failed stopping ACP process after startup error', {
        workingDirectory: this.workingDirectory,
        error: asError(stopError, 'stop failed').message,
      });
    }
  }

  private async performClose(): Promise<void> {
    const processToStop = this.acpProcess;
    const rpcToClose = this.rpcClient;

    this.detachProcessListeners();
    this.acpProcess = null;
    this.rpcClient = null;

    rpcToClose?.closeAllPending(new Error('Gemini ACP session closed.'));

    try {
      if (processToStop) {
        await processToStop.stop();
      }
    } finally {
      this.state = 'closed';
    }
  }

  private detachProcessListeners(): void {
    this.unsubscribeLines?.();
    this.unsubscribeLines = null;
    this.unsubscribeNotifications?.();
    this.unsubscribeNotifications = null;
  }

  private emitActivity(callback: OnActivityCallback | undefined, event: ActivityEvent): void {
    if (!callback) {
      return;
    }

    try {
      callback(event);
    } catch (error) {
      logger.warn('[GeminiAcpSession] Activity callback failed', {
        error: asError(error, 'activity callback error').message,
      });
    }
  }
}

function finalizeTurnText(activeTurn: ActiveTurn): string {
  const parts = [...activeTurn.segments];
  const trailing = activeTurn.currentSegment.trim();
  if (trailing) {
    parts.push(trailing);
  }
  return parts.join('\n\n').trim();
}

function describeSessionUpdate(update: AcpSessionUpdatePayload, kind: string): string {
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const title = normalizeOptionalString(update.title);
    const status = normalizeOptionalString(update.status);
    if (title && status) {
      return `${kind} (${title}: ${status})`;
    }
    if (title) {
      return `${kind} (${title})`;
    }
    if (status) {
      return `${kind} (${status})`;
    }
  }

  return kind;
}

function appendStderrTail(error: Error, stderrTail: string): Error {
  if (!stderrTail || error.message.includes(stderrTail)) {
    return error;
  }

  return new Error(`${error.message} stderr tail: ${stderrTail}`);
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asError(error: unknown, fallbackMessage: string): Error {
  return error instanceof Error ? error : new Error(fallbackMessage);
}
