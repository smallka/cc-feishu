import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SessionSummary } from '../agent/session-history';
import type { ActivityEvent, AgentModelOption, OnActivityCallback } from '../agent/types';
import logger from '../utils/logger';
import { AgyAcpProcess, AgyAcpProcessExit } from './acp-process';
import { AgyAcpRpcClient } from './acp-rpc';
import {
  AcpInitializeResult,
  AcpModelInfo,
  AcpNewSessionResult,
  AcpPromptBlock,
  AcpPromptResult,
  AcpSessionListResult,
  AcpSessionMeta,
  AcpSessionUpdateParams,
  AcpSessionUpdatePayload,
} from './acp-types';
import { AgyAcpSpawnTarget, resolveAgyAcpSpawnTarget } from './launch';
import { mapAcpSessionListToSummaries } from './session-history';

const STARTUP_RPC_TIMEOUT_MS = 30_000;
const ACP_PROTOCOL_VERSION = 1;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const IMAGE_EXTENSION_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface AgyAcpSessionOptions {
  workingDirectory: string;
  model?: string;
  resumeSessionId?: string;
  commandOverride?: string;
  authMethodId?: string;
  systemInstructions?: string | null;
  systemInstructionsProvider?: () => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  spawnTarget?: AgyAcpSpawnTarget;
  startupTimeoutMs?: number;
}

export interface AgySendMessageResult {
  text: string;
  sessionId: string | null;
  stopReason: string;
}

export interface AgySendMessageOptions {
  onActivity?: OnActivityCallback;
  imagePaths?: string[];
}

export class AgyConcurrentTurnError extends Error {
  constructor(message = 'An AGY turn is already in progress for this session.') {
    super(message);
    this.name = 'AgyConcurrentTurnError';
  }
}

export class AgyTurnAbortedError extends Error {
  constructor(message = 'The current AGY turn was aborted.') {
    super(message);
    this.name = 'AgyTurnAbortedError';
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

export class AgyAcpSession {
  private readonly workingDirectory: string;
  private readonly resumeSessionId?: string;
  private readonly commandOverride?: string;
  private readonly authMethodId?: string;
  private readonly systemInstructions: string | null;
  private readonly systemInstructionsProvider?: () => Promise<string | null>;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly explicitSpawnTarget?: AgyAcpSpawnTarget;
  private readonly startupTimeoutMs: number;

  private model?: string;
  private currentModelId?: string;
  private availableModels: AgentModelOption[] = [];
  private acpProcess: AgyAcpProcess | null = null;
  private rpcClient: AgyAcpRpcClient | null = null;
  private unsubscribeLines: (() => void) | null = null;
  private unsubscribeNotifications: (() => void) | null = null;
  private sessionId: string | null = null;
  private state: SessionState = 'cold';
  private activeTurn: ActiveTurn | null = null;
  private inFlightPromise: Promise<AgySendMessageResult> | null = null;
  private startupPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(options: AgyAcpSessionOptions) {
    this.workingDirectory = options.workingDirectory;
    this.model = normalizeOptionalString(options.model) ?? undefined;
    this.resumeSessionId = normalizeOptionalString(options.resumeSessionId) ?? undefined;
    this.commandOverride = options.commandOverride;
    this.authMethodId = normalizeOptionalString(options.authMethodId) ?? undefined;
    this.systemInstructions = normalizeOptionalString(options.systemInstructions);
    this.systemInstructionsProvider = options.systemInstructionsProvider;
    this.env = options.env;
    this.explicitSpawnTarget = options.spawnTarget;
    this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_RPC_TIMEOUT_MS;
  }

  async ensureReady(): Promise<void> {
    await this.ensureStarted();
  }

  async sendMessage(
    text: string,
    options?: AgySendMessageOptions,
  ): Promise<AgySendMessageResult> {
    if (this.inFlightPromise) {
      logger.warn('[AgyAcpSession] Rejecting concurrent turn', {
        workingDirectory: this.workingDirectory,
        sessionId: this.sessionId,
      });
      throw new AgyConcurrentTurnError();
    }

    if (this.state === 'closing' || this.state === 'closed') {
      throw new Error('AgyAcpSession has been closed.');
    }

    if (this.state === 'broken') {
      throw new Error('AgyAcpSession is broken.');
    }

    logger.info('[AgyAcpSession] Sending message via ACP', {
      workingDirectory: this.workingDirectory,
      sessionId: this.sessionId,
      model: this.currentModelId ?? this.model,
      messageLength: text.length,
      imageCount: options?.imagePaths?.length ?? 0,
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

  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    await this.ensureStarted();
    if (!this.rpcClient) {
      throw new Error('AGY ACP session is not ready.');
    }

    const result = await this.rpcClient.request<AcpSessionListResult>(
      'session/list',
      cwd ? { cwd } : {},
      this.startupTimeoutMs,
    );
    return mapAcpSessionListToSummaries(result?.sessions);
  }

  async getAvailableModels(): Promise<AgentModelOption[]> {
    await this.ensureStarted();
    return [...this.availableModels];
  }

  getCurrentModelId(): string | undefined {
    return this.currentModelId ?? this.model;
  }

  async setModel(modelId: string): Promise<void> {
    const normalized = normalizeOptionalString(modelId);
    if (!normalized) {
      throw new Error('Model ID cannot be empty.');
    }

    if (this.state === 'closing' || this.state === 'closed' || this.state === 'broken') {
      throw new Error(`Cannot change model from state "${this.state}".`);
    }

    if (this.rpcClient && this.sessionId) {
      await this.rpcClient.request(
        'session/set_model',
        {
          sessionId: this.sessionId,
          modelId: normalized,
        },
        this.startupTimeoutMs,
      );
      this.model = normalized;
      this.currentModelId = normalized;
      return;
    }

    this.model = normalized;
    this.currentModelId = normalized;
  }

  interrupt(): boolean {
    if (this.state !== 'turn-active' || !this.activeTurn || !this.rpcClient || !this.sessionId) {
      logger.warn('[AgyAcpSession] No active turn to interrupt', {
        workingDirectory: this.workingDirectory,
        sessionId: this.sessionId,
        state: this.state,
      });
      return false;
    }

    logger.info('[AgyAcpSession] Interrupting active turn via session/cancel', {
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
      logger.warn('[AgyAcpSession] Failed to send session/cancel notification', {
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
    options?: AgySendMessageOptions,
  ): Promise<AgySendMessageResult> {
    await this.ensureStarted(options?.onActivity);

    if (!this.rpcClient || !this.sessionId || this.state !== 'ready') {
      throw new Error('AGY ACP session is not ready.');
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
      const promptBlocks = buildPromptBlocks(text, options?.imagePaths);
      const promptResult = await this.rpcClient.request<AcpPromptResult>('session/prompt', {
        sessionId: this.sessionId,
        prompt: promptBlocks,
      });

      const stopReason = normalizeOptionalString(promptResult?.stopReason) ?? 'end_turn';

      if (stopReason === 'cancelled') {
        if (this.getState() === 'turn-active') {
          this.state = 'ready';
        }
        throw new AgyTurnAbortedError();
      }

      const finalText = finalizeTurnText(activeTurn);
      if (this.getState() === 'turn-active') {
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
      if (error instanceof AgyTurnAbortedError) {
        throw error;
      }

      if (activeTurn.interruptRequested && this.isClosingOrClosed()) {
        throw new AgyTurnAbortedError();
      }

      if (this.getState() === 'turn-active') {
        this.state = 'broken';
      }

      throw asError(error, 'AGY ACP turn failed.');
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
      throw new Error(`Cannot start AgyAcpSession from state "${this.state}".`);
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

    const spawnTarget = this.explicitSpawnTarget ?? resolveAgyAcpSpawnTarget({
      commandOverride: this.commandOverride,
    });

    const acpProcess = new AgyAcpProcess({
      cwd: this.workingDirectory,
      env: this.env,
      spawnTarget,
    });

    this.acpProcess = acpProcess;

    try {
      acpProcess.start();
      const rpcClient = new AgyAcpRpcClient({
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

      logger.info('[AgyAcpSession] ACP initialized', {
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

      const sessionMeta = await this.resolveSessionMeta();
      const { result: sessionResult, resumed } = await this.openOrResumeSession(rpcClient, sessionMeta);

      const sessionId = normalizeOptionalString(sessionResult?.sessionId);
      if (!sessionId) {
        throw new Error('ACP session initialization did not return a sessionId.');
      }

      this.availableModels = normalizeAvailableModels(sessionResult?.models?.availableModels);
      this.currentModelId = normalizeOptionalString(sessionResult?.models?.currentModelId) ?? undefined;

      if (this.model && this.model !== this.currentModelId) {
        await rpcClient.request(
          'session/set_model',
          {
            sessionId,
            modelId: this.model,
          },
          this.startupTimeoutMs,
        );
        this.currentModelId = this.model;
      }

      this.sessionId = sessionId;
      if (this.getState() === 'starting') {
        this.state = 'ready';
      }

      logger.info('[AgyAcpSession] ACP session ready', {
        workingDirectory: this.workingDirectory,
        sessionId,
        resumed,
        currentModeId: sessionResult?.modes?.currentModeId,
        selectedModelId: this.currentModelId,
        availableModelCount: this.availableModels.length,
      });

      this.emitActivity(onActivity, {
        phase: 'ready',
        reason: resumed ? 'agy ACP session resumed' : 'agy ACP session ready',
        method: resumed ? 'session/resume' : 'session/new',
        threadId: sessionId,
      });
    } catch (error) {
      const stderrTail = acpProcess.getStderrTail();
      const wrapped = appendStderrTail(asError(error, 'Failed to initialize AGY ACP session.'), stderrTail);
      await this.abortFailedStart(acpProcess, wrapped);
      throw wrapped;
    }
  }

  private async openOrResumeSession(
    rpcClient: AgyAcpRpcClient,
    sessionMeta: AcpSessionMeta | undefined,
  ): Promise<{ result: AcpNewSessionResult; resumed: boolean }> {
    if (this.resumeSessionId) {
      try {
        const result = await rpcClient.request<AcpNewSessionResult>(
          'session/resume',
          {
            sessionId: this.resumeSessionId,
            cwd: this.workingDirectory,
            mcpServers: [],
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          },
          this.startupTimeoutMs,
        );
        return { result, resumed: true };
      } catch (error) {
        logger.warn('[AgyAcpSession] session/resume failed; falling back to session/new', {
          workingDirectory: this.workingDirectory,
          requestedResumeSessionId: this.resumeSessionId,
          error: asError(error, 'session/resume failed').message,
        });
      }
    }

    const result = await rpcClient.request<AcpNewSessionResult>(
      'session/new',
      {
        cwd: this.workingDirectory,
        mcpServers: [],
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      },
      this.startupTimeoutMs,
    );
    return { result, resumed: false };
  }

  private async resolveSessionMeta(): Promise<AcpSessionMeta | undefined> {
    const instructions = this.systemInstructionsProvider
      ? normalizeOptionalString(await this.systemInstructionsProvider())
      : this.systemInstructions;
    if (!instructions) {
      return undefined;
    }

    return {
      antigravity: {
        systemPrompt: {
          append: instructions,
        },
      },
    };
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

  private handleProcessExit(exitedProcess: AgyAcpProcess, exit: AgyAcpProcessExit): void {
    if (this.acpProcess !== exitedProcess) {
      return;
    }

    const wasClosing = this.state === 'closing' || this.state === 'closed';
    if (!wasClosing) {
      this.state = 'broken';
    }

    const stderrTail = exitedProcess.getStderrTail();
    const exitError = appendStderrTail(
      new Error(`AGY ACP process exited unexpectedly (code=${exit.code}, signal=${exit.signal}).`),
      stderrTail,
    );

    this.rpcClient?.closeAllPending(
      wasClosing ? new Error('AGY ACP session closed.') : exitError,
    );
    this.detachProcessListeners();
    this.acpProcess = null;
    this.rpcClient = null;
  }

  private async abortFailedStart(acpProcess: AgyAcpProcess, error: Error): Promise<void> {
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
      logger.warn('[AgyAcpSession] Failed stopping ACP process after startup error', {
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

    rpcToClose?.closeAllPending(new Error('AGY ACP session closed.'));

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
      logger.warn('[AgyAcpSession] Activity callback failed', {
        error: asError(error, 'activity callback error').message,
      });
    }
  }
}

function normalizeAvailableModels(models: AcpModelInfo[] | undefined): AgentModelOption[] {
  if (!Array.isArray(models)) {
    return [];
  }

  const normalized: AgentModelOption[] = [];
  for (const item of models) {
    const modelId = normalizeOptionalString(item?.modelId);
    if (!modelId) {
      continue;
    }
    normalized.push({
      modelId,
      name: normalizeOptionalString(item?.name) ?? modelId,
      description: normalizeOptionalString(item?.description) ?? undefined,
    });
  }

  return normalized;
}

function buildPromptBlocks(text: string, imagePaths?: string[]): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [{ type: 'text', text }];

  for (const imagePath of imagePaths ?? []) {
    if (!existsSync(imagePath)) {
      throw new Error(`图片文件不存在: ${imagePath}`);
    }

    const stat = statSync(imagePath);
    if (stat.size <= 0) {
      throw new Error(`图片文件为空: ${imagePath}`);
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(`图片文件超过 20MB 限制: ${imagePath}`);
    }

    const buffer = readFileSync(imagePath);
    const mimeType = resolveImageMimeType(imagePath, buffer);
    if (!mimeType) {
      throw new Error(`不支持的图片格式: ${path.basename(imagePath)}`);
    }

    blocks.push({
      type: 'image',
      data: buffer.toString('base64'),
      mimeType,
    });
  }

  return blocks;
}

function resolveImageMimeType(filePath: string, buffer: Buffer): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext && IMAGE_EXTENSION_MIME_MAP[ext]) {
    return IMAGE_EXTENSION_MIME_MAP[ext];
  }

  if (buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a) {
    return 'image/png';
  }

  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  if (buffer.length >= 6) {
    const header6 = buffer.subarray(0, 6).toString('ascii');
    if (header6 === 'GIF87a' || header6 === 'GIF89a') {
      return 'image/gif';
    }
  }

  if (buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }

  return null;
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
