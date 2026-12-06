import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SessionSummary } from '../agent/session-history';
import type {
  ActivityEvent,
  AgentConfigSelectOption,
  AgentModeOption,
  AgentModelOption,
  AgentSlashCommand,
  AgentUsageSnapshot,
  OnActivityCallback,
} from '../agent/types';
import logger from '../utils/logger';
import { AgyAcpProcess, AgyAcpProcessExit } from './acp-process';
import { AgyAcpRpcClient } from './acp-rpc';
import {
  AcpConfigOption,
  AcpInitializeResult,
  AcpNewSessionResult,
  AcpPromptBlock,
  AcpPromptResult,
  AcpSessionMeta,
  AcpSessionUpdateParams,
  AcpSessionUpdatePayload,
  AcpSetConfigOptionResult,
} from './acp-types';
import {
  AgyAuthError,
  AgyConcurrentTurnError,
  AgyInputValidationError,
  AgyInvalidModelError,
  AgyTurnAbortedError,
  isAcpAuthError,
  isAcpInvalidModelError,
} from './errors';
import { AgyAcpSpawnTarget, resolveAgyAcpSpawnTarget } from './launch';
import {
  listAllAcpSessions,
  normalizeAcpCommands,
  normalizeAcpConfigSelectOptions,
  normalizeAcpModels,
  normalizeAcpModes,
  readAcpConfigCurrentValue,
  setCachedAgyCatalogSnapshot,
} from './session-history';

export {
  AgyAuthError,
  AgyConcurrentTurnError,
  AgyInputValidationError,
  AgyInvalidModelError,
  AgyTurnAbortedError,
} from './errors';

const STARTUP_RPC_TIMEOUT_MS = 30_000;
const CLOSE_RPC_TIMEOUT_MS = 1_500;
const DEFAULT_STARTUP_RETRIES = 1;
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
  mode?: string;
  thoughtLevel?: string;
  resumeSessionId?: string;
  commandOverride?: string;
  /** Optional ACP authenticate methodId (used by local mock smoke tests without OAuth). */
  authMethodId?: string;
  systemInstructions?: string | null;
  systemInstructionsProvider?: () => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  spawnTarget?: AgyAcpSpawnTarget;
  startupTimeoutMs?: number;
  startupRetries?: number;
}

export interface AgySendMessageResult {
  text: string;
  sessionId: string | null;
  stopReason: string;
  hadToolCalls: boolean;
}

export interface AgySendMessageOptions {
  onActivity?: OnActivityCallback;
  imagePaths?: string[];
}

type SessionState = 'cold' | 'starting' | 'ready' | 'turn-active' | 'closing' | 'closed' | 'broken';

interface ActiveTurn {
  onActivity?: OnActivityCallback;
  interruptRequested: boolean;
  segments: string[];
  currentSegment: string;
  hadToolActivitySinceLastText: boolean;
  hadToolCalls: boolean;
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
  private readonly startupRetries: number;

  private model?: string;
  private mode?: string;
  private thoughtLevel?: string;
  private currentModelId?: string;
  private currentModelFamily?: string;
  private currentModeId?: string;
  private currentThoughtLevel?: string;
  private availableModels: AgentModelOption[] = [];
  private availableModes: AgentModeOption[] = [];
  private configOptions: AcpConfigOption[] = [];
  private availableCommands: AgentSlashCommand[] = [];
  private usage: AgentUsageSnapshot = {};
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
    this.mode = normalizeOptionalString(options.mode) ?? undefined;
    this.thoughtLevel = normalizeOptionalString(options.thoughtLevel) ?? undefined;
    this.resumeSessionId = normalizeOptionalString(options.resumeSessionId) ?? undefined;
    this.commandOverride = options.commandOverride;
    this.authMethodId = normalizeOptionalString(options.authMethodId) ?? undefined;
    this.systemInstructions = normalizeOptionalString(options.systemInstructions);
    this.systemInstructionsProvider = options.systemInstructionsProvider;
    this.env = options.env;
    this.explicitSpawnTarget = options.spawnTarget;
    this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_RPC_TIMEOUT_MS;
    this.startupRetries = options.startupRetries ?? DEFAULT_STARTUP_RETRIES;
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

    // Validate and encode prompt blocks (e.g. images) before touching session state or starting a process.
    const promptBlocks = buildPromptBlocks(text, options?.imagePaths);

    logger.info('[AgyAcpSession] Sending message via ACP', {
      workingDirectory: this.workingDirectory,
      sessionId: this.sessionId,
      model: this.getCurrentModelId(),
      mode: this.getCurrentModeId(),
      thoughtLevel: this.getCurrentThoughtLevel(),
      messageLength: text.length,
      imageCount: options?.imagePaths?.length ?? 0,
    });

    const runPromise = this.runTurn(promptBlocks, options);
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

    return listAllAcpSessions(this.rpcClient, cwd, this.startupTimeoutMs);
  }

  async getAvailableModels(): Promise<AgentModelOption[]> {
    await this.ensureStarted();
    return [...this.availableModels];
  }

  async getModelFamilyOptions(): Promise<AgentConfigSelectOption[]> {
    await this.ensureStarted();
    return normalizeAcpConfigSelectOptions(this.configOptions, 'model');
  }

  getCurrentModelFamily(): string | undefined {
    return this.currentModelFamily;
  }

  getCurrentModelId(): string | undefined {
    return this.currentModelId ?? this.currentModelFamily ?? this.model;
  }

  async getAvailableModes(): Promise<AgentModeOption[]> {
    await this.ensureStarted();
    return [...this.availableModes];
  }

  getCurrentModeId(): string | undefined {
    return this.currentModeId ?? this.mode;
  }

  async getAvailableThoughtLevels(): Promise<AgentConfigSelectOption[]> {
    await this.ensureStarted();
    return normalizeAcpConfigSelectOptions(this.configOptions, 'thought_level');
  }

  getCurrentThoughtLevel(): string | undefined {
    return this.currentThoughtLevel ?? this.thoughtLevel;
  }

  getAvailableCommands(): AgentSlashCommand[] {
    return [...this.availableCommands];
  }

  getUsage(): AgentUsageSnapshot | null {
    if (
      this.usage.contextUsed === undefined
      && this.usage.contextSize === undefined
      && this.usage.lastTotalTokens === undefined
      && this.usage.totalTokens === undefined
    ) {
      return null;
    }

    return { ...this.usage };
  }

  async setModel(modelId: string): Promise<void> {
    const normalized = normalizeOptionalString(modelId);
    if (!normalized) {
      throw new Error('Model ID cannot be empty.');
    }

    this.assertMutableState('切换模型');

    const modelFamilies = normalizeAcpConfigSelectOptions(this.configOptions, 'model');
    const isModelFamily = modelFamilies.some((item) => item.value === normalized);
    const isFlatModel = this.availableModels.some((item) => item.modelId === normalized);

    if (
      (this.availableModels.length > 0 || modelFamilies.length > 0)
      && !isModelFamily
      && !isFlatModel
    ) {
      throw new AgyInvalidModelError(normalized);
    }

    if (this.rpcClient && this.sessionId) {
      if (isModelFamily) {
        const res = await this.requestSetConfigOption(this.rpcClient, this.sessionId, 'model', normalized);
        this.applyConfigOptions(res?.configOptions);
        this.currentModelFamily = readAcpConfigCurrentValue(this.configOptions, 'model') ?? normalized;
        this.syncDerivedModelId();
        this.model = this.currentModelId ?? normalized;
        return;
      }

      try {
        await this.rpcClient.request(
          'session/set_model',
          {
            sessionId: this.sessionId,
            modelId: normalized,
          },
          this.startupTimeoutMs,
        );
      } catch (error) {
        if (isAcpInvalidModelError(error)) {
          throw new AgyInvalidModelError(normalized, asError(error, 'invalid model').message);
        }
        throw error;
      }
      this.model = normalized;
      this.currentModelId = normalized;
      return;
    }

    this.model = normalized;
    this.currentModelId = normalized;
  }

  async setMode(modeId: string): Promise<void> {
    const normalized = normalizeOptionalString(modeId);
    if (!normalized) {
      throw new Error('Mode ID cannot be empty.');
    }

    this.assertMutableState('切换执行模式');

    if (this.availableModes.length > 0 && !this.availableModes.some((item) => item.modeId === normalized)) {
      const valid = this.availableModes.map((item) => item.modeId).join(' / ');
      throw new Error(`不支持的模式 "${normalized}"，可选模式: ${valid}`);
    }

    if (this.rpcClient && this.sessionId) {
      await this.rpcClient.request(
        'session/set_mode',
        {
          sessionId: this.sessionId,
          modeId: normalized,
        },
        this.startupTimeoutMs,
      );
    }

    this.mode = normalized;
    this.currentModeId = normalized;
  }

  async setThoughtLevel(level: string): Promise<void> {
    const normalized = normalizeOptionalString(level)?.toLowerCase();
    if (!normalized) {
      throw new Error('思考强度不能为空。');
    }

    this.assertMutableState('切换思考强度');

    const availableLevels = normalizeAcpConfigSelectOptions(this.configOptions, 'thought_level');
    if (availableLevels.length > 0 && !availableLevels.some((item) => item.value === normalized)) {
      const valid = availableLevels.map((item) => item.value).join(' / ');
      throw new Error(`当前模型不支持思考强度 "${normalized}"，可选值: ${valid}`);
    }

    if (this.rpcClient && this.sessionId) {
      const res = await this.requestSetConfigOption(this.rpcClient, this.sessionId, 'thought_level', normalized);
      this.applyConfigOptions(res?.configOptions);
      this.currentThoughtLevel = readAcpConfigCurrentValue(this.configOptions, 'thought_level') ?? normalized;
      this.syncDerivedModelId();
      this.thoughtLevel = this.currentThoughtLevel;
      return;
    }

    this.thoughtLevel = normalized;
    this.currentThoughtLevel = normalized;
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

  private assertMutableState(actionLabel: string): void {
    if (this.state === 'closing' || this.state === 'closed' || this.state === 'broken') {
      throw new Error(`Cannot ${actionLabel} from state "${this.state}".`);
    }

    if (this.state === 'turn-active' || Boolean(this.inFlightPromise)) {
      throw new Error(`当前有任务正在执行，请等待任务完成或先 /stop 后再${actionLabel}。`);
    }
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
    promptBlocks: AcpPromptBlock[],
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
      hadToolCalls: false,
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
        prompt: promptBlocks,
      });

      this.recordPromptUsage(promptResult?.usage);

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
        hadToolCalls: activeTurn.hadToolCalls,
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

    const task = this.startWithRetry(onActivity);
    this.startupPromise = task;

    try {
      await task;
    } finally {
      if (this.startupPromise === task) {
        this.startupPromise = null;
      }
    }
  }

  private async startWithRetry(onActivity?: OnActivityCallback): Promise<void> {
    const maxAttempts = Math.max(0, this.startupRetries) + 1;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.isClosingOrClosed()) {
        throw new Error('AgyAcpSession has been closed.');
      }

      this.state = 'starting';
      try {
        await this.startProcessAndSession(onActivity, attempt);
        return;
      } catch (error) {
        lastError = asError(error, 'Failed to initialize AGY ACP session.');
        const nonRetryable = error instanceof AgyAuthError
          || error instanceof AgyInvalidModelError
          || this.isClosingOrClosed();

        if (nonRetryable || attempt >= maxAttempts) {
          if (!this.isClosingOrClosed()) {
            this.state = 'broken';
          }
          throw lastError;
        }

        logger.warn('[AgyAcpSession] Startup attempt failed; retrying once', {
          workingDirectory: this.workingDirectory,
          attempt,
          maxAttempts,
          error: lastError.message,
        });
        this.state = 'cold';
      }
    }

    if (!this.isClosingOrClosed()) {
      this.state = 'broken';
    }
    throw lastError ?? new Error('Failed to initialize AGY ACP session.');
  }

  private async startProcessAndSession(
    onActivity?: OnActivityCallback,
    attempt = 1,
  ): Promise<void> {
    this.emitActivity(onActivity, {
      phase: 'starting',
      reason: attempt > 1 ? `restarting agy ACP process (attempt ${attempt})` : 'starting agy ACP process',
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
        attempt,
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

      this.availableModels = normalizeAcpModels(sessionResult?.models?.availableModels);
      this.availableModes = normalizeAcpModes(sessionResult?.modes?.availableModes);
      this.currentModelId = normalizeOptionalString(sessionResult?.models?.currentModelId) ?? undefined;
      this.currentModeId = normalizeOptionalString(sessionResult?.modes?.currentModeId) ?? undefined;
      this.applyConfigOptions(sessionResult?.configOptions);

      setCachedAgyCatalogSnapshot({
        models: this.availableModels,
        modelFamilies: normalizeAcpConfigSelectOptions(this.configOptions, 'model'),
        modes: this.availableModes,
        thoughtLevels: normalizeAcpConfigSelectOptions(this.configOptions, 'thought_level'),
        ...(this.availableCommands.length > 0 ? { commands: this.availableCommands } : {}),
      }, this.commandOverride);

      if (this.model && this.model !== this.currentModelId && this.model !== this.currentModelFamily) {
        const modelFamilies = normalizeAcpConfigSelectOptions(this.configOptions, 'model');
        const isModelFamily = modelFamilies.some((item) => item.value === this.model);
        const isFlatModel = this.availableModels.some((item) => item.modelId === this.model);

        if ((this.availableModels.length > 0 || modelFamilies.length > 0) && !isModelFamily && !isFlatModel) {
          throw new AgyInvalidModelError(this.model);
        }

        if (isModelFamily) {
          const res = await this.requestSetConfigOption(rpcClient, sessionId, 'model', this.model);
          this.applyConfigOptions(res?.configOptions);
          this.currentModelFamily = readAcpConfigCurrentValue(this.configOptions, 'model') ?? this.model;
          this.syncDerivedModelId();
        } else {
          try {
            await rpcClient.request(
              'session/set_model',
              {
                sessionId,
                modelId: this.model,
              },
              this.startupTimeoutMs,
            );
          } catch (error) {
            if (isAcpInvalidModelError(error)) {
              throw new AgyInvalidModelError(this.model, asError(error, 'invalid model').message);
            }
            throw error;
          }
          this.currentModelId = this.model;
        }
      }

      if (this.thoughtLevel && this.thoughtLevel !== this.currentThoughtLevel) {
        const availableLevels = normalizeAcpConfigSelectOptions(this.configOptions, 'thought_level');
        if (availableLevels.length === 0 || availableLevels.some((item) => item.value === this.thoughtLevel)) {
          const res = await this.requestSetConfigOption(rpcClient, sessionId, 'thought_level', this.thoughtLevel);
          this.applyConfigOptions(res?.configOptions);
          this.currentThoughtLevel = readAcpConfigCurrentValue(this.configOptions, 'thought_level') ?? this.thoughtLevel;
          this.syncDerivedModelId();
        } else {
          logger.warn('[AgyAcpSession] Configured thoughtLevel unsupported by selected model; keeping model default', {
            workingDirectory: this.workingDirectory,
            requestedThoughtLevel: this.thoughtLevel,
            availableThoughtLevels: availableLevels.map((item) => item.value),
          });
        }
      }

      if (this.mode && this.mode !== this.currentModeId) {
        if (this.availableModes.length === 0 || this.availableModes.some((item) => item.modeId === this.mode)) {
          await rpcClient.request(
            'session/set_mode',
            {
              sessionId,
              modeId: this.mode,
            },
            this.startupTimeoutMs,
          );
          this.currentModeId = this.mode;
        }
      }

      this.sessionId = sessionId;
      if (this.getState() === 'starting') {
        this.state = 'ready';
      }

      logger.info('[AgyAcpSession] ACP session ready', {
        workingDirectory: this.workingDirectory,
        sessionId,
        resumed,
        currentModeId: this.currentModeId,
        selectedModelId: this.currentModelId,
        selectedModelFamily: this.currentModelFamily,
        selectedThoughtLevel: this.currentThoughtLevel,
        availableModelCount: this.availableModels.length,
      });

      this.emitActivity(onActivity, {
        phase: 'ready',
        reason: resumed ? 'agy ACP session resumed' : 'agy ACP session ready',
        method: resumed ? 'session/resume' : 'session/new',
        threadId: sessionId,
      });
    } catch (error) {
      const normalizedError = normalizeStartupError(error, acpProcess.getStderrTail());
      await this.abortFailedStart(acpProcess, normalizedError);
      throw normalizedError;
    }
  }

  private async requestSetConfigOption(
    rpcClient: AgyAcpRpcClient,
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<AcpSetConfigOptionResult> {
    try {
      return await rpcClient.request<AcpSetConfigOptionResult>(
        'session/set_config_option',
        {
          sessionId,
          configId,
          value,
        },
        this.startupTimeoutMs,
      );
    } catch (error) {
      if (configId === 'model' && isAcpInvalidModelError(error)) {
        throw new AgyInvalidModelError(value, asError(error, 'invalid model').message);
      }
      throw error;
    }
  }

  private applyConfigOptions(configOptions: AcpConfigOption[] | undefined): void {
    if (!Array.isArray(configOptions) || configOptions.length === 0) {
      return;
    }

    this.configOptions = configOptions;
    const modelFamily = readAcpConfigCurrentValue(configOptions, 'model');
    if (modelFamily) {
      this.currentModelFamily = modelFamily;
    }
    const thoughtLevel = readAcpConfigCurrentValue(configOptions, 'thought_level');
    if (thoughtLevel) {
      this.currentThoughtLevel = thoughtLevel;
    }
    const modeId = readAcpConfigCurrentValue(configOptions, 'mode');
    if (modeId) {
      this.currentModeId = modeId;
    }

    setCachedAgyCatalogSnapshot({
      modelFamilies: normalizeAcpConfigSelectOptions(configOptions, 'model'),
      thoughtLevels: normalizeAcpConfigSelectOptions(configOptions, 'thought_level'),
    }, this.commandOverride);
  }

  private syncDerivedModelId(): void {
    if (!this.currentModelFamily) {
      return;
    }

    if (this.currentThoughtLevel) {
      const composite = `${this.currentModelFamily}-${this.currentThoughtLevel}`;
      if (this.availableModels.some((item) => item.modelId === composite)) {
        this.currentModelId = composite;
        return;
      }
    }

    this.currentModelId = this.currentModelFamily;
  }

  private recordPromptUsage(promptUsage: AcpPromptResult['usage']): void {
    if (!promptUsage) {
      return;
    }

    const inputTokens = typeof promptUsage.inputTokens === 'number' && Number.isFinite(promptUsage.inputTokens)
      ? promptUsage.inputTokens
      : undefined;
    const outputTokens = typeof promptUsage.outputTokens === 'number' && Number.isFinite(promptUsage.outputTokens)
      ? promptUsage.outputTokens
      : undefined;
    const totalTokens = typeof promptUsage.totalTokens === 'number' && Number.isFinite(promptUsage.totalTokens)
      ? promptUsage.totalTokens
      : (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);

    if (inputTokens !== undefined) {
      this.usage.lastInputTokens = inputTokens;
    }
    if (outputTokens !== undefined) {
      this.usage.lastOutputTokens = outputTokens;
    }
    if (totalTokens !== undefined) {
      this.usage.lastTotalTokens = totalTokens;
      this.usage.totalTokens = (this.usage.totalTokens ?? 0) + totalTokens;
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
        if (isAcpAuthError(error)) {
          throw new AgyAuthError();
        }
        logger.warn('[AgyAcpSession] session/resume failed; falling back to session/new', {
          workingDirectory: this.workingDirectory,
          requestedResumeSessionId: this.resumeSessionId,
          error: asError(error, 'session/resume failed').message,
        });
      }
    }

    try {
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
    } catch (error) {
      if (isAcpAuthError(error)) {
        throw new AgyAuthError();
      }
      throw error;
    }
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

    const updateParams = params as AcpSessionUpdateParams;
    const eventSessionId = normalizeOptionalString(updateParams.sessionId);
    if (this.sessionId && eventSessionId && eventSessionId !== this.sessionId) {
      return;
    }

    const update = updateParams.update;
    if (!update || typeof update !== 'object') {
      return;
    }

    const kind = normalizeOptionalString(update.sessionUpdate);
    if (!kind) {
      return;
    }

    // Session-level state updates can arrive outside an active turn (e.g. after session/new or set_mode).
    if (kind === 'available_commands_update') {
      this.availableCommands = normalizeAcpCommands(update.availableCommands);
      setCachedAgyCatalogSnapshot({ commands: this.availableCommands }, this.commandOverride);
      return;
    }

    if (kind === 'config_option_update') {
      this.applyConfigOptions(update.configOptions);
      this.syncDerivedModelId();
      return;
    }

    if (kind === 'current_mode_update') {
      const nextMode = normalizeOptionalString(update.currentModeId);
      if (nextMode) {
        this.currentModeId = nextMode;
      }
      return;
    }

    if (kind === 'usage_update') {
      if (typeof update.used === 'number' && Number.isFinite(update.used)) {
        this.usage.contextUsed = update.used;
      }
      if (typeof update.size === 'number' && Number.isFinite(update.size)) {
        this.usage.contextSize = update.size;
      }
      return;
    }

    const activeTurn = this.activeTurn;
    if (!activeTurn) {
      return;
    }

    this.applyTurnSessionUpdate(activeTurn, update, kind);
  }

  private applyTurnSessionUpdate(activeTurn: ActiveTurn, update: AcpSessionUpdatePayload, kind: string): void {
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
      activeTurn.hadToolCalls = true;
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
    const sessionIdToClose = this.sessionId;

    if (rpcToClose && sessionIdToClose) {
      try {
        await rpcToClose.request(
          'session/close',
          { sessionId: sessionIdToClose },
          CLOSE_RPC_TIMEOUT_MS,
        );
      } catch (error) {
        logger.debug('[AgyAcpSession] Best-effort session/close did not complete cleanly', {
          workingDirectory: this.workingDirectory,
          sessionId: sessionIdToClose,
          error: asError(error, 'session/close failed').message,
        });
      }
    }

    this.detachProcessListeners();
    this.rpcClient = null;
    this.sessionId = null;

    rpcToClose?.closeAllPending(new Error('AGY ACP session closed.'));

    if (!processToStop) {
      this.acpProcess = null;
      this.state = 'closed';
      return;
    }

    try {
      await processToStop.stop();
    } catch (error) {
      // Keep acpProcess and mark broken so a retry close()/destroy() can stop it.
      this.state = 'broken';
      throw error;
    }

    this.acpProcess = null;
    this.state = 'closed';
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

function normalizeStartupError(error: unknown, stderrTail: string): Error {
  if (error instanceof AgyAuthError || error instanceof AgyInvalidModelError) {
    return error;
  }

  if (isAcpAuthError(error)) {
    return new AgyAuthError();
  }

  return appendStderrTail(asError(error, 'Failed to initialize AGY ACP session.'), stderrTail);
}

function buildPromptBlocks(text: string, imagePaths?: string[]): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [{ type: 'text', text }];

  for (const imagePath of imagePaths ?? []) {
    if (!existsSync(imagePath)) {
      throw new AgyInputValidationError(`图片文件不存在: ${imagePath}`);
    }

    const stat = statSync(imagePath);
    if (stat.size <= 0) {
      throw new AgyInputValidationError(`图片文件为空: ${imagePath}`);
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new AgyInputValidationError(`图片文件超过 20MB 限制: ${imagePath}`);
    }

    const buffer = readFileSync(imagePath);
    const mimeType = resolveImageMimeType(imagePath, buffer);
    if (!mimeType) {
      throw new AgyInputValidationError(`不支持的图片格式: ${path.basename(imagePath)}`);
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
