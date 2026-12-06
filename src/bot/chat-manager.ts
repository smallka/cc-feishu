import { randomUUID } from 'node:crypto';
import logger from '../utils/logger';
import feishuClient from './client';
import messageService, {
  FeishuDeliveryTimeoutError,
  isDeliveryOutcomeUnknownError,
} from '../services/message.service';
import { createAgent, type CreateAgentOptions } from '../agent/factory';
import { getProviderCapabilities } from '../agent/provider-capabilities';
import type { AgentProvider } from '../config';
import type {
  AgentConfigSelectOption,
  AgentModeOption,
  AgentModelOption,
  AgentSlashCommand,
  AgentUsageSnapshot,
  ChatAgent,
  SendMessageOptions,
} from '../agent/types';
import type { DirectorySummary, SessionSummary, SessionTarget } from '../agent/session-history';
import { AgyInvalidModelError } from '../agy/errors';
import {
  type AgyCatalogSnapshot,
  DEFAULT_AGY_MODES,
  DEFAULT_AGY_SLASH_COMMANDS,
  DEFAULT_AGY_THOUGHT_LEVELS,
  fetchAgyAvailableModels,
  fetchAgyCatalogSnapshot,
  fetchAgySessions,
  getAgyAllSessions,
  getAgyRecentDirectories,
  getAgySessionList,
  getAgyValidSessions,
  getCachedAgyCatalogSnapshot,
} from '../agy/session-history';
import {
  getRecentDirectories as getClaudeRecentDirectories,
  getSessionList as getClaudeSessionList,
  getValidSessions as getClaudeValidSessions,
} from '../claude/session-scanner';
import {
  getRecentDirectories as getCodexRecentDirectories,
  getSessionList as getCodexSessionList,
  getValidSessions as getCodexValidSessions,
} from '../codex/session-scanner';
import config from '../config';
import { chatBindingStore, type ChatBindingStore } from './chat-binding-store';
import {
  decideSession,
  formatSessionDecisionNotice,
  type SessionDecision,
} from './session-decision';

interface ChatData {
  cwd: string;
  provider: AgentProvider;
  sessionId: string | undefined;
  modelOverride?: string;
  modeOverride?: string;
  thoughtLevelOverride?: string;
  implicitResumeAllowed?: boolean;
  sessionNotified?: boolean;
  lastActiveAt?: number;
  idleReclaimedAt?: number;
}

export interface SessionSnapshot {
  sessions: SessionSummary[];
  total: number;
}

export interface ResumeSessionOptions {
  expectedCwd?: string;
  expectedControlGeneration?: number;
  beforeCommit?: () => Promise<number> | number;
}

export interface SwitchCwdOptions {
  beforeCommit?: () => Promise<number> | number;
}

export interface SwitchProviderOptions {
  beforeCommit?: () => Promise<number> | number;
}

const DEFAULT_DELIVERY_TIMEOUT_MS = 15_000;
const DEFAULT_CHUNK_DELAY_MS = 220;
const DEFAULT_RATE_LIMIT_RETRY_BASE_DELAY_MS = 300;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 2;
const EMPTY_RESPONSE_FALLBACK = '已完成处理，但模型未返回文本内容。';

type AgentFactory = (options: CreateAgentOptions) => ChatAgent;
type TimeoutHandle = ReturnType<typeof setTimeout>;
type SessionDecisionNotifier = (chatId: string, text: string) => Promise<void>;
type AgySessionListProvider = (cwd?: string, activeAgent?: ChatAgent) => Promise<SessionSummary[]>;
type AgyModelListProvider = (cwd: string, activeAgent?: ChatAgent) => Promise<AgentModelOption[]>;
type AgyCatalogProvider = (cwd: string, activeAgent?: ChatAgent) => Promise<AgyCatalogSnapshot>;

interface ChatManagerOptions {
  bindingStore?: ChatBindingStore;
  defaultCwd?: string;
  defaultProvider?: AgentProvider;
  agentFactory?: AgentFactory;
  agentIdleTtlMs?: number;
  deliveryTimeoutMs?: number;
  chunkDelayMs?: number;
  rateLimitRetryBaseDelayMs?: number;
  maxRateLimitRetries?: number;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimeoutHandle;
  clearTimeoutFn?: (handle: TimeoutHandle) => void;
  sessionDayCutoffHour?: number;
  sessionDecisionNotifier?: SessionDecisionNotifier;
  agySessionListProvider?: AgySessionListProvider;
  agyModelListProvider?: AgyModelListProvider;
  agyCatalogProvider?: AgyCatalogProvider;
}

export function splitTextIntoChunks(text: string, maxLen: number): string[] {
  if (!text) {
    return [];
  }

  const safeMaxLen = Math.max(2, Math.floor(maxLen));
  const chunks: string[] = [];

  for (let i = 0; i < text.length;) {
    let end = Math.min(i + safeMaxLen, text.length);
    if (
      end < text.length
      && text.charCodeAt(end - 1) >= 0xD800 && text.charCodeAt(end - 1) <= 0xDBFF
      && text.charCodeAt(end) >= 0xDC00 && text.charCodeAt(end) <= 0xDFFF
    ) {
      end -= 1;
    }

    chunks.push(text.slice(i, end));
    i = end;
  }

  return chunks;
}

export function isFeishuRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const record = error as {
    status?: unknown;
    code?: unknown;
    msg?: unknown;
    message?: unknown;
    response?: {
      status?: unknown;
      data?: {
        code?: unknown;
        msg?: unknown;
      };
    };
  };

  const status = record.response?.status ?? record.status;
  if (status === 429) {
    return true;
  }

  const code = record.response?.data?.code ?? record.code;
  if (code === 99991400 || code === '99991400' || code === 230020 || code === '230020') {
    return true;
  }

  const message = `${record.message ?? ''} ${record.msg ?? ''} ${record.response?.data?.msg ?? ''}`;
  return /rate\s*limit|too many requests|frequency\s*limit|\b429\b|99991400|230020/i.test(message);
}

function formatDuration(seconds: number): string {
  const wholeSeconds = Math.max(0, Math.floor(seconds));
  if (wholeSeconds < 60) {
    return `${wholeSeconds}秒`;
  }
  if (wholeSeconds < 3600) {
    const minutes = Math.floor(wholeSeconds / 60);
    const secs = wholeSeconds % 60;
    return `${minutes}分${secs}秒`;
  }
  if (wholeSeconds < 86400) {
    const hours = Math.floor(wholeSeconds / 3600);
    const minutes = Math.floor((wholeSeconds % 3600) / 60);
    return `${hours}小时${minutes}分`;
  }
  const days = Math.floor(wholeSeconds / 86400);
  const hours = Math.floor((wholeSeconds % 86400) / 3600);
  return `${days}天${hours}小时`;
}

function formatTokenCount(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString('en-US');
}

function formatUsageLines(usage: AgentUsageSnapshot | null | undefined): string[] {
  if (!usage) {
    return [];
  }

  const lines: string[] = [];
  if (
    typeof usage.contextUsed === 'number'
    && typeof usage.contextSize === 'number'
    && usage.contextSize > 0
  ) {
    const pct = ((usage.contextUsed / usage.contextSize) * 100).toFixed(1);
    lines.push(
      `- 上下文占用: ${formatTokenCount(usage.contextUsed)} / ${formatTokenCount(usage.contextSize)} (${pct}%)`,
    );
  }

  const tokenParts: string[] = [];
  if (typeof usage.lastTotalTokens === 'number') {
    if (typeof usage.lastInputTokens === 'number' && typeof usage.lastOutputTokens === 'number') {
      tokenParts.push(
        `本轮 ${formatTokenCount(usage.lastTotalTokens)} (输入 ${formatTokenCount(usage.lastInputTokens)} / 输出 ${formatTokenCount(usage.lastOutputTokens)})`,
      );
    } else {
      tokenParts.push(`本轮 ${formatTokenCount(usage.lastTotalTokens)}`);
    }
  }
  if (typeof usage.totalTokens === 'number') {
    tokenParts.push(`累计 ${formatTokenCount(usage.totalTokens)}`);
  }
  if (tokenParts.length > 0) {
    lines.push(`- Token 用量: ${tokenParts.join('，')}`);
  }

  return lines;
}

export class ChatManager {
  private chats = new Map<string, ChatData>();
  private agents = new Map<string, ChatAgent>();
  private readonly bindingStore: ChatBindingStore;
  private readonly defaultCwd: string;
  private readonly defaultProvider: AgentProvider;
  private readonly agentFactory: AgentFactory;
  private readonly startTime: number;
  private readonly agentIdleTtlMs: number;
  private readonly deliveryTimeoutMs: number;
  private readonly chunkDelayMs: number;
  private readonly rateLimitRetryBaseDelayMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly now: () => number;
  private readonly setTimeoutFn: (callback: () => void, delayMs: number) => TimeoutHandle;
  private readonly clearTimeoutFn: (handle: TimeoutHandle) => void;
  private readonly sessionDayCutoffHour: number;
  private readonly sessionDecisionNotifier: SessionDecisionNotifier;
  private readonly agySessionListProvider: AgySessionListProvider;
  private readonly agyModelListProvider?: AgyModelListProvider;
  private readonly agyCatalogProvider: AgyCatalogProvider;
  private readonly idleTimers = new Map<string, TimeoutHandle>();
  private readonly controlGenerations = new Map<string, number>();
  private readonly chatMutationQueues = new Map<string, Promise<void>>();
  private readonly activeActivities = new Map<string, {
    agent: ChatAgent;
    controlGeneration: number;
    onActivity: SendMessageOptions['onActivity'];
  }>();
  private readonly failedDestroyAgents = new Set<ChatAgent>();

  constructor(options: ChatManagerOptions = {}) {
    this.bindingStore = options.bindingStore ?? chatBindingStore;
    this.defaultCwd = options.defaultCwd ?? config.agent.workRoot;
    this.defaultProvider = options.defaultProvider ?? config.agent.provider;
    this.agentFactory = options.agentFactory ?? createAgent;
    this.agentIdleTtlMs = options.agentIdleTtlMs ?? config.agent.idleTtlMs;
    this.deliveryTimeoutMs = options.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
    this.chunkDelayMs = options.chunkDelayMs ?? DEFAULT_CHUNK_DELAY_MS;
    this.rateLimitRetryBaseDelayMs = options.rateLimitRetryBaseDelayMs ?? DEFAULT_RATE_LIMIT_RETRY_BASE_DELAY_MS;
    this.maxRateLimitRetries = options.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES;
    this.now = options.now ?? (() => Date.now());
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
    this.sessionDayCutoffHour = options.sessionDayCutoffHour ?? config.agent.sessionDayCutoffHour;
    this.sessionDecisionNotifier = options.sessionDecisionNotifier
      ?? ((chatId, text) => messageService.sendTextMessage(chatId, text, {
        uuid: randomUUID(),
        timeoutMs: this.deliveryTimeoutMs,
      }));
    this.agySessionListProvider = options.agySessionListProvider ?? fetchAgySessions;
    this.agyModelListProvider = options.agyModelListProvider;
    this.agyCatalogProvider = options.agyCatalogProvider ?? fetchAgyCatalogSnapshot;
    this.startTime = this.now();
  }

  getControlGeneration(chatId: string): number {
    return this.controlGenerations.get(chatId) ?? 0;
  }

  async start(): Promise<void> {
    logger.info('[ChatManager] Started', {
      provider: this.defaultProvider,
      agentIdleTtlMs: this.agentIdleTtlMs,
      sessionDayCutoffHour: this.sessionDayCutoffHour,
    });
  }

  getProvider(chatId?: string): AgentProvider {
    if (!chatId) {
      return this.defaultProvider;
    }
    return this.getChatProvider(chatId);
  }

  getCurrentCwd(chatId: string): string {
    return this.getChatCwd(chatId);
  }

  supportsSessionResume(chatId: string): boolean {
    const provider = this.getChatProvider(chatId);
    return getProviderCapabilities(provider).supportsSessionResume;
  }

  supportsModelSelection(chatId: string): boolean {
    const provider = this.getChatProvider(chatId);
    return getProviderCapabilities(provider).supportsModelSelection;
  }

  supportsModeSelection(chatId: string): boolean {
    const provider = this.getChatProvider(chatId);
    return getProviderCapabilities(provider).supportsModeSelection;
  }

  supportsThoughtLevel(chatId: string): boolean {
    const provider = this.getChatProvider(chatId);
    return getProviderCapabilities(provider).supportsThoughtLevel;
  }

  supportsNativeSlashCommands(chatId: string): boolean {
    const provider = this.getChatProvider(chatId);
    return getProviderCapabilities(provider).supportsNativeSlashCommands;
  }

  getCurrentModel(chatId: string): string | undefined {
    const agent = this.agents.get(chatId);
    const activeModel = agent?.isAlive() ? agent.getCurrentModel?.() : undefined;
    if (activeModel) {
      return activeModel;
    }

    const data = this.getHydratedChatData(chatId);
    if (data?.modelOverride) {
      return data.modelOverride;
    }

    return getDefaultModelForProvider(this.getChatProvider(chatId));
  }

  getCurrentModelFamily(chatId: string): string | undefined {
    const agent = this.agents.get(chatId);
    const activeFamily = agent?.isAlive() ? agent.getCurrentModelFamily?.() : undefined;
    if (activeFamily) {
      return activeFamily;
    }

    const current = this.getCurrentModel(chatId);
    if (!current) {
      return undefined;
    }

    const cachedFamilies = getCachedAgyCatalogSnapshot()?.modelFamilies ?? [];
    const direct = cachedFamilies.find((item) => item.value === current);
    if (direct) {
      return direct.value;
    }

    const prefixMatch = cachedFamilies.find((item) => current.startsWith(`${item.value}-`));
    return prefixMatch?.value;
  }

  async getModelFamilyOptions(chatId: string): Promise<AgentConfigSelectOption[]> {
    if (!this.supportsModelSelection(chatId)) {
      return [];
    }

    const provider = this.getChatProvider(chatId);
    const existingAgent = this.agents.get(chatId);
    if (
      existingAgent?.isAlive()
      && existingAgent.isInitialized()
      && typeof existingAgent.getModelFamilyOptions === 'function'
    ) {
      const families = await existingAgent.getModelFamilyOptions();
      this.scheduleIdleReclaim(chatId, existingAgent);
      return families;
    }

    if (provider === 'agy') {
      const snapshot = await this.agyCatalogProvider(this.getChatCwd(chatId), undefined);
      return snapshot.modelFamilies;
    }

    return [];
  }

  async getAvailableModels(chatId: string): Promise<AgentModelOption[]> {
    if (!this.supportsModelSelection(chatId)) {
      return [];
    }

    const provider = this.getChatProvider(chatId);
    const existingAgent = this.agents.get(chatId);
    if (
      existingAgent?.isAlive()
      && existingAgent.isInitialized()
      && typeof existingAgent.getAvailableModels === 'function'
    ) {
      const models = await existingAgent.getAvailableModels();
      this.scheduleIdleReclaim(chatId, existingAgent);
      return models;
    }

    if (provider === 'agy') {
      if (this.agyModelListProvider) {
        return this.agyModelListProvider(this.getChatCwd(chatId), undefined);
      }
      const snapshot = await this.agyCatalogProvider(this.getChatCwd(chatId), undefined);
      return snapshot.models.length > 0
        ? snapshot.models
        : fetchAgyAvailableModels(this.getChatCwd(chatId), undefined);
    }

    return [];
  }

  async getAvailableModes(chatId: string): Promise<AgentModeOption[]> {
    if (!this.supportsModeSelection(chatId)) {
      return [];
    }

    const existingAgent = this.agents.get(chatId);
    if (
      existingAgent?.isAlive()
      && existingAgent.isInitialized()
      && typeof existingAgent.getAvailableModes === 'function'
    ) {
      const modes = await existingAgent.getAvailableModes();
      if (modes.length > 0) {
        this.scheduleIdleReclaim(chatId, existingAgent);
        return modes;
      }
    }

    const cached = getCachedAgyCatalogSnapshot()?.modes;
    if (cached && cached.length > 0) {
      return [...cached];
    }

    return [...DEFAULT_AGY_MODES];
  }

  getCurrentMode(chatId: string): string | undefined {
    if (!this.supportsModeSelection(chatId)) {
      return undefined;
    }

    const agent = this.agents.get(chatId);
    const activeMode = agent?.isAlive() ? agent.getCurrentMode?.() : undefined;
    if (activeMode) {
      return activeMode;
    }

    const data = this.getHydratedChatData(chatId);
    return data?.modeOverride ?? 'default';
  }

  async switchMode(
    chatId: string,
    modeId: string,
  ): Promise<{ changed: boolean; modeId: string; appliedImmediately: boolean }> {
    const normalizedMode = modeId.trim();
    if (!normalizedMode) {
      throw new Error('模式名称不能为空。');
    }

    const provider = this.getChatProvider(chatId);
    const startGeneration = this.getControlGeneration(chatId);
    if (!getProviderCapabilities(provider).supportsModeSelection) {
      throw new Error(`当前 provider (${provider}) 暂不支持 /mode 切换。`);
    }

    const agent = this.agents.get(chatId);
    if (agent?.isRunning?.()) {
      throw new Error('当前有任务正在执行，请等待任务完成或先 /stop 后再切换执行模式。');
    }

    const validModes = await this.getAvailableModes(chatId);
    this.assertSettingContextCurrent(chatId, startGeneration, provider, agent);
    if (validModes.length > 0 && !validModes.some((item) => item.modeId === normalizedMode)) {
      const choices = validModes.map((item) => item.modeId).join(' / ');
      throw new Error(`不支持的模式 "${normalizedMode}"，可选模式: ${choices}`);
    }

    const previousMode = this.getCurrentMode(chatId);
    let appliedImmediately = false;

    if (agent?.isAlive() && typeof agent.setMode === 'function') {
      await agent.setMode(normalizedMode);
      appliedImmediately = true;
    }

    this.assertSettingContextCurrent(chatId, startGeneration, provider, agent);

    const latestData = this.getHydratedChatData(chatId);
    const cwd = latestData?.cwd ?? this.getStoredCwd(chatId) ?? this.defaultCwd;
    this.saveChatData(chatId, {
      ...latestData,
      cwd,
      provider,
      sessionId: latestData?.sessionId ?? agent?.getSessionId(),
      modeOverride: normalizedMode,
      implicitResumeAllowed: latestData?.implicitResumeAllowed ?? true,
      sessionNotified: latestData?.sessionNotified ?? false,
      lastActiveAt: latestData?.lastActiveAt,
    });

    if (agent?.isAlive() && this.agents.get(chatId) === agent) {
      this.scheduleIdleReclaim(chatId, agent);
    }

    logger.info('[ChatManager] Switched mode', {
      chatId,
      provider,
      previousMode,
      newMode: normalizedMode,
      appliedImmediately,
    });

    return {
      changed: previousMode !== normalizedMode,
      modeId: normalizedMode,
      appliedImmediately,
    };
  }

  async getAvailableThoughtLevels(chatId: string): Promise<AgentConfigSelectOption[]> {
    if (!this.supportsThoughtLevel(chatId)) {
      return [];
    }

    const existingAgent = this.agents.get(chatId);
    if (
      existingAgent?.isAlive()
      && existingAgent.isInitialized()
      && typeof existingAgent.getAvailableThoughtLevels === 'function'
    ) {
      const levels = await existingAgent.getAvailableThoughtLevels();
      if (levels.length > 0) {
        this.scheduleIdleReclaim(chatId, existingAgent);
        return levels;
      }
    }

    const cached = getCachedAgyCatalogSnapshot()?.thoughtLevels;
    if (cached && cached.length > 0) {
      return [...cached];
    }

    return [...DEFAULT_AGY_THOUGHT_LEVELS];
  }

  getCurrentThoughtLevel(chatId: string): string | undefined {
    if (!this.supportsThoughtLevel(chatId)) {
      return undefined;
    }

    const agent = this.agents.get(chatId);
    const activeLevel = agent?.isAlive() ? agent.getCurrentThoughtLevel?.() : undefined;
    if (activeLevel) {
      return activeLevel;
    }

    return this.getHydratedChatData(chatId)?.thoughtLevelOverride;
  }

  async switchThoughtLevel(
    chatId: string,
    level: string,
  ): Promise<{ changed: boolean; level: string; appliedImmediately: boolean }> {
    const normalizedLevel = level.trim().toLowerCase();
    if (!normalizedLevel) {
      throw new Error('思考强度不能为空。');
    }

    const provider = this.getChatProvider(chatId);
    const startGeneration = this.getControlGeneration(chatId);
    if (!getProviderCapabilities(provider).supportsThoughtLevel) {
      throw new Error(`当前 provider (${provider}) 暂不支持 /think（/effort）切换思考强度。`);
    }

    const agent = this.agents.get(chatId);
    if (agent?.isRunning?.()) {
      throw new Error('当前有任务正在执行，请等待任务完成或先 /stop 后再切换思考强度。');
    }

    const validLevels = await this.getAvailableThoughtLevels(chatId);
    this.assertSettingContextCurrent(chatId, startGeneration, provider, agent);
    if (validLevels.length > 0 && !validLevels.some((item) => item.value === normalizedLevel)) {
      const choices = validLevels.map((item) => item.value).join(' / ');
      throw new Error(`当前模型不支持思考强度 "${normalizedLevel}"，可选值: ${choices}`);
    }

    const previousLevel = this.getCurrentThoughtLevel(chatId);
    let appliedImmediately = false;
    let nextModelOverride: string | undefined;

    if (agent?.isAlive() && typeof agent.setThoughtLevel === 'function') {
      await agent.setThoughtLevel(normalizedLevel);
      appliedImmediately = true;
      nextModelOverride = agent.getCurrentModel?.();
    }

    this.assertSettingContextCurrent(chatId, startGeneration, provider, agent);

    const latestData = this.getHydratedChatData(chatId);
    const cwd = latestData?.cwd ?? this.getStoredCwd(chatId) ?? this.defaultCwd;
    this.saveChatData(chatId, {
      ...latestData,
      cwd,
      provider,
      sessionId: latestData?.sessionId ?? agent?.getSessionId(),
      modelOverride: nextModelOverride ?? latestData?.modelOverride,
      thoughtLevelOverride: normalizedLevel,
      implicitResumeAllowed: latestData?.implicitResumeAllowed ?? true,
      sessionNotified: latestData?.sessionNotified ?? false,
      lastActiveAt: latestData?.lastActiveAt,
    });

    if (agent?.isAlive() && this.agents.get(chatId) === agent) {
      this.scheduleIdleReclaim(chatId, agent);
    }

    logger.info('[ChatManager] Switched thought level', {
      chatId,
      provider,
      previousLevel,
      newLevel: normalizedLevel,
      appliedImmediately,
    });

    return {
      changed: previousLevel !== normalizedLevel,
      level: normalizedLevel,
      appliedImmediately,
    };
  }

  getNativeSlashCommands(chatId: string): AgentSlashCommand[] {
    if (!this.supportsNativeSlashCommands(chatId)) {
      return [];
    }

    const agent = this.agents.get(chatId);
    const liveCommands = agent?.isAlive() ? (agent.getAvailableCommands?.() ?? []) : [];
    if (liveCommands.length > 0) {
      return liveCommands;
    }

    const cachedCommands = getCachedAgyCatalogSnapshot()?.commands ?? [];
    if (cachedCommands.length > 0) {
      return cachedCommands;
    }

    return DEFAULT_AGY_SLASH_COMMANDS.map((name) => ({ name }));
  }

  canPassthroughSlashCommand(chatId: string, commandName: string): boolean {
    if (!this.supportsNativeSlashCommands(chatId)) {
      return false;
    }

    const normalized = commandName.trim().replace(/^\/+/, '').toLowerCase();
    if (!normalized) {
      return false;
    }

    return this.getNativeSlashCommands(chatId).some((cmd) => cmd.name.toLowerCase() === normalized);
  }

  async switchModel(
    chatId: string,
    modelId: string,
  ): Promise<{ changed: boolean; modelId: string; appliedImmediately: boolean }> {
    const normalizedModel = modelId.trim();
    if (!normalizedModel) {
      throw new Error('模型 ID 不能为空。');
    }

    const provider = this.getChatProvider(chatId);
    const startGeneration = this.getControlGeneration(chatId);
    if (!getProviderCapabilities(provider).supportsModelSelection) {
      throw new Error(`当前 provider (${provider}) 暂不支持 /model 动态切换。`);
    }

    const agent = this.agents.get(chatId);
    if (agent?.isRunning?.()) {
      throw new Error('当前有任务正在执行，请等待任务完成或先 /stop 后再切换模型。');
    }

    const previousModel = this.getCurrentModel(chatId);
    let appliedImmediately = false;
    let effectiveModelId = normalizedModel;
    let effectiveThoughtLevel: string | undefined;

    if (agent?.isAlive() && typeof agent.setModel === 'function') {
      await agent.setModel(normalizedModel);
      appliedImmediately = true;
      effectiveModelId = agent.getCurrentModel?.() ?? normalizedModel;
      effectiveThoughtLevel = agent.getCurrentThoughtLevel?.();
    } else if (provider === 'agy') {
      const cached = getCachedAgyCatalogSnapshot();
      const hasKnownCatalog = Boolean(
        cached && (cached.models.length > 0 || cached.modelFamilies.length > 0),
      );
      if (hasKnownCatalog) {
        const matchesFlat = cached!.models.some((item) => item.modelId === normalizedModel);
        const matchesFamily = cached!.modelFamilies.some((item) => item.value === normalizedModel);
        if (!matchesFlat && !matchesFamily) {
          throw new AgyInvalidModelError(normalizedModel);
        }
      }
    }

    this.assertSettingContextCurrent(chatId, startGeneration, provider, agent);

    const latestData = this.getHydratedChatData(chatId);
    const cwd = latestData?.cwd ?? this.getStoredCwd(chatId) ?? this.defaultCwd;
    this.saveChatData(chatId, {
      ...latestData,
      cwd,
      provider,
      sessionId: latestData?.sessionId ?? agent?.getSessionId(),
      modelOverride: effectiveModelId,
      thoughtLevelOverride: effectiveThoughtLevel ?? latestData?.thoughtLevelOverride,
      implicitResumeAllowed: latestData?.implicitResumeAllowed ?? true,
      sessionNotified: latestData?.sessionNotified ?? false,
      lastActiveAt: latestData?.lastActiveAt,
    });

    if (agent?.isAlive() && this.agents.get(chatId) === agent) {
      this.scheduleIdleReclaim(chatId, agent);
    }

    logger.info('[ChatManager] Switched model', {
      chatId,
      provider,
      previousModel,
      newModel: effectiveModelId,
      appliedImmediately,
    });

    return {
      changed: previousModel !== effectiveModelId,
      modelId: effectiveModelId,
      appliedImmediately,
    };
  }

  async sendMessage(chatId: string, text: string, options?: SendMessageOptions): Promise<void> {
    const expectedControlGen = options?.expectedControlGeneration ?? this.getControlGeneration(chatId);
    if (this.getControlGeneration(chatId) !== expectedControlGen) {
      logger.debug('[ChatManager] Skipping stale message before session decision', {
        chatId,
        expectedControlGen,
        currentControlGen: this.getControlGeneration(chatId),
      });
      return;
    }

    const sessionDecision = await this.applySessionDecision(
      chatId,
      text,
      options?.evaluateSessionIntent,
      expectedControlGen,
    );
    if (!sessionDecision || this.getControlGeneration(chatId) !== expectedControlGen) {
      logger.debug('[ChatManager] Skipping stale message after session decision', {
        chatId,
        expectedControlGen,
        currentControlGen: this.getControlGeneration(chatId),
      });
      return;
    }

    const provider = this.getChatProvider(chatId);
    const agent = this.getOrCreateAgent(chatId, expectedControlGen);
    this.cancelIdleTimer(chatId);
    this.touchChat(chatId, agent);
    logger.info('[ChatManager] Sending message', {
      chatId,
      provider,
      agentId: agent.getAgentId(),
      sessionId: agent.getSessionId(),
      sessionDecision,
      messageLength: text.length,
      messageText: text,
    });
    const activity = {
      agent,
      controlGeneration: expectedControlGen,
      onActivity: options?.onActivity,
    };
    this.activeActivities.set(chatId, activity);
    try {
      await agent.sendMessage(text, options);
    } catch (error) {
      if (
        this.agents.get(chatId) === agent
        && this.getControlGeneration(chatId) === expectedControlGen
        && error instanceof AgyInvalidModelError
      ) {
        this.clearModelOverride(chatId, error.modelId);
      }
      throw error;
    } finally {
      if (this.activeActivities.get(chatId) === activity) {
        this.activeActivities.delete(chatId);
      }
      if (
        this.agents.get(chatId) === agent
        && this.getControlGeneration(chatId) === expectedControlGen
      ) {
        this.touchChat(chatId, agent);
        this.scheduleIdleReclaim(chatId, agent);
      }
    }
  }

  async interrupt(chatId: string): Promise<'success' | 'timeout' | 'no_session' | 'error'> {
    const agent = this.agents.get(chatId);
    if (!agent) {
      logger.warn('[ChatManager] No agent to interrupt', { chatId });
      return 'no_session';
    }

    try {
      const sent = agent.interrupt();
      const result = sent ? 'success' : 'error';
      logger.info('[ChatManager] Interrupt result', {
        chatId,
        provider: this.getChatProvider(chatId),
        agentId: agent.getAgentId(),
        result,
      });
      return result;
    } catch (error: any) {
      logger.error('[ChatManager] Interrupt failed', { chatId, error: error.message });
      return 'error';
    }
  }

  async switchCwd(chatId: string, newCwd: string, options?: SwitchCwdOptions): Promise<void> {
    await this.withChatMutationLock(chatId, async () => {
      const data = this.getHydratedChatData(chatId);
      const currentBindingCwd = this.getStoredCwd(chatId);
      const currentCwd = data?.cwd ?? currentBindingCwd ?? this.defaultCwd;
      const provider = data?.provider ?? this.defaultProvider;
      if (currentCwd === newCwd) {
        if (currentBindingCwd !== newCwd) {
          this.bindingStore.set(chatId, newCwd);
          logger.info('[ChatManager] Persisted binding for current cwd without resetting agent', {
            chatId,
            cwd: newCwd,
            provider,
          });
        } else {
          logger.debug('[ChatManager] Cwd unchanged, skipping switch', { chatId, cwd: newCwd });
        }
        return;
      }

      const nextData: ChatData = {
        cwd: newCwd,
        provider,
        sessionId: undefined,
        modelOverride: data?.modelOverride,
        modeOverride: data?.modeOverride,
        thoughtLevelOverride: data?.thoughtLevelOverride,
        implicitResumeAllowed: true,
        sessionNotified: false,
        lastActiveAt: this.now(),
      };
      this.persistChatTransition(chatId, nextData, newCwd);
      this.bumpControlGeneration(chatId);
      this.chats.set(chatId, nextData);

      try {
        await options?.beforeCommit?.();
      } finally {
        const oldAgent = this.detachAgent(chatId);
        await this.destroyDetachedAgent(chatId, oldAgent, 'switching cwd', provider);
      }
      logger.info('[ChatManager] Switched cwd', { chatId, oldCwd: currentCwd, newCwd, provider });
    });
  }

  async bindCwdIfUnbound(chatId: string, newCwd: string): Promise<{ committed: boolean; cwd: string }> {
    return this.withChatMutationLock(chatId, async () => {
      const existingBindingCwd = this.getStoredCwd(chatId);
      if (existingBindingCwd) {
        logger.info('[ChatManager] Skipping auto-bind commit because binding already exists', {
          chatId,
          existingCwd: existingBindingCwd,
          attemptedCwd: newCwd,
        });
        return { committed: false, cwd: existingBindingCwd };
      }

      const data = this.getHydratedChatData(chatId);
      const currentCwd = data?.cwd ?? this.defaultCwd;
      const provider = data?.provider ?? this.defaultProvider;
      if (currentCwd === newCwd) {
        this.bindingStore.set(chatId, newCwd);
        logger.info('[ChatManager] Persisted auto-bind for current cwd without resetting agent', {
          chatId,
          cwd: newCwd,
          provider,
        });
        return { committed: true, cwd: newCwd };
      }

      const nextData: ChatData = {
        cwd: newCwd,
        provider,
        sessionId: undefined,
        modelOverride: data?.modelOverride,
        modeOverride: data?.modeOverride,
        thoughtLevelOverride: data?.thoughtLevelOverride,
        implicitResumeAllowed: true,
        sessionNotified: false,
        lastActiveAt: this.now(),
      };
      this.persistChatTransition(chatId, nextData, newCwd);
      this.bumpControlGeneration(chatId);
      this.chats.set(chatId, nextData);

      const oldAgent = this.detachAgent(chatId);
      await this.destroyDetachedAgent(chatId, oldAgent, 'auto-binding cwd', provider);
      logger.info('[ChatManager] Auto-bound cwd', { chatId, oldCwd: currentCwd, newCwd, provider });
      return { committed: true, cwd: newCwd };
    });
  }

  async switchProvider(
    chatId: string,
    provider: AgentProvider,
    options?: SwitchProviderOptions,
  ): Promise<{ changed: boolean; cwd: string }> {
    return this.withChatMutationLock(chatId, async () => {
      const data = this.getHydratedChatData(chatId);
      const currentProvider = data?.provider ?? this.defaultProvider;
      const cwd = data?.cwd ?? this.getStoredCwd(chatId) ?? this.defaultCwd;

      if (currentProvider === provider) {
        logger.debug('[ChatManager] Provider unchanged, skipping switch', { chatId, provider });
        return { changed: false, cwd };
      }

      const nextData: ChatData = {
        cwd,
        provider,
        sessionId: undefined,
        modelOverride: undefined,
        modeOverride: undefined,
        thoughtLevelOverride: undefined,
        implicitResumeAllowed: true,
        sessionNotified: false,
        lastActiveAt: this.now(),
      };
      this.persistChatTransition(chatId, nextData);
      this.bumpControlGeneration(chatId);
      this.chats.set(chatId, nextData);

      try {
        await options?.beforeCommit?.();
      } finally {
        const oldAgent = this.detachAgent(chatId);
        await this.destroyDetachedAgent(chatId, oldAgent, 'switching provider', currentProvider);
      }
      logger.info('[ChatManager] Switched provider', {
        chatId,
        oldProvider: currentProvider,
        newProvider: provider,
        cwd,
      });
      return { changed: true, cwd };
    });
  }

  async reset(chatId: string): Promise<string> {
    return this.withChatMutationLock(chatId, async () => {
      const previousData = this.getHydratedChatData(chatId);
      const cwd = this.getChatCwd(chatId);
      const provider = this.getChatProvider(chatId);
      const nextData: ChatData = {
        cwd,
        provider,
        sessionId: undefined,
        modelOverride: previousData?.modelOverride,
        modeOverride: previousData?.modeOverride,
        thoughtLevelOverride: previousData?.thoughtLevelOverride,
        implicitResumeAllowed: true,
        sessionNotified: false,
        lastActiveAt: this.now(),
      };
      this.persistChatTransition(chatId, nextData);
      this.bumpControlGeneration(chatId);
      this.chats.set(chatId, nextData);

      const oldAgent = this.detachAgent(chatId);
      await this.destroyDetachedAgent(chatId, oldAgent, 'reset', provider);
      logger.info('[ChatManager] Session reset', { chatId, cwd, provider });
      return cwd;
    });
  }

  getSessionInfo(chatId: string): string {
    const agent = this.agents.get(chatId);
    const data = this.getHydratedChatData(chatId);
    const provider = data?.provider ?? this.defaultProvider;
    const model = this.getCurrentModel(chatId);
    const mode = this.getCurrentMode(chatId);
    const thoughtLevel = this.getCurrentThoughtLevel(chatId);

    if (!agent) {
      const cwd = data?.cwd ?? this.getStoredCwd(chatId) ?? this.defaultCwd;
      const lines = [
        '当前没有活跃会话',
        `Provider: ${provider}`,
      ];
      if (model) {
        lines.push(`模型: ${model}`);
      }
      if (thoughtLevel) {
        lines.push(`思考强度: ${thoughtLevel}`);
      }
      if (mode) {
        lines.push(`执行模式: ${mode}`);
      }
      lines.push(`工作目录: ${cwd}`);
      return lines.join('\n');
    }

    const sessionId = agent.getSessionId() || '无';
    const cwd = agent.getCwd();
    const uptime = (this.now() - agent.getStartTime()) / 1000;
    const lastActiveAt = data?.lastActiveAt ?? agent.getStartTime();
    const idleFor = (this.now() - lastActiveAt) / 1000;

    const lines = [
      '会话信息:',
      `- Provider: ${provider}`,
    ];
    if (model) {
      lines.push(`- 模型: ${model}`);
    }
    if (thoughtLevel) {
      lines.push(`- 思考强度: ${thoughtLevel}`);
    }
    if (mode) {
      lines.push(`- 执行模式: ${mode}`);
    }
    lines.push(
      `- Session ID: ${sessionId === '无' ? sessionId : `${sessionId.slice(0, 16)}...`}`,
      `- 工作目录: ${cwd}`,
      `- 运行时长: ${formatDuration(uptime)}`,
    );

    const usageLines = formatUsageLines(agent.getUsage?.());
    if (usageLines.length > 0) {
      lines.push(...usageLines);
    }

    if (getProviderCapabilities(provider).supportsIdleReclaim) {
      lines.push(
        `- 空闲时长: ${formatDuration(idleFor)}`,
        `- 空闲回收: ${formatDuration(this.agentIdleTtlMs / 1000)}`,
      );
    }

    return lines.join('\n');
  }

  async getSessionSnapshot(chatId: string, limit = 9): Promise<SessionSnapshot> {
    if (!this.supportsSessionResume(chatId)) {
      return { sessions: [], total: 0 };
    }

    const allSessions = await this.getAllSessionsForChat(chatId);
    return {
      sessions: allSessions.slice(0, limit),
      total: allSessions.length,
    };
  }

  async listSessions(chatId: string): Promise<string> {
    const provider = this.getChatProvider(chatId);
    if (!this.supportsSessionResume(chatId)) {
      const cwd = this.getChatCwd(chatId);
      return [
        `当前 provider: ${provider}`,
        `工作目录: \`${cwd}\``,
        '',
        '当前 provider 暂不支持 /resume 和历史会话列表。',
      ].join('\n');
    }

    const chatData = this.getHydratedChatData(chatId);
    const cwd = this.getChatCwd(chatId);
    const { sessions, total: totalSessions } = await this.getSessionSnapshot(chatId, 9);

    if (sessions.length === 0) {
      return `工作目录: \`${cwd}\`\n\n暂无 session 记录`;
    }

    const currentSession = chatData?.sessionId;
    const lines: string[] = [];

    lines.push(`**Sessions（最近 ${sessions.length} 条）**`);
    lines.push(`工作目录: \`${cwd}\``);
    if (cwd === this.defaultCwd) {
      lines.push('当前为默认目录，已显示所有目录的最近会话。');
    }
    if (totalSessions > sessions.length) {
      lines.push(`仅显示最近 ${sessions.length} 条；更多会话请使用 /resume <session_id>。`);
    }
    lines.push('');

    sessions.forEach((session, index) => {
      lines.push(this.formatSessionLine(index + 1, session, currentSession));
      if (session.cwd !== cwd) {
        lines.push(`目录 ${session.cwd}`);
      }
      lines.push(`摘要 ${session.firstMessage}`);
      lines.push('');
    });
    return lines.join('\n');
  }

  async getRecentSessions(chatId: string, limit = 9): Promise<SessionSummary[]> {
    if (!this.supportsSessionResume(chatId)) {
      return [];
    }
    return this.getValidSessionsForChat(chatId, limit);
  }

  async getSessionCount(chatId: string): Promise<number> {
    if (!this.supportsSessionResume(chatId)) {
      return 0;
    }
    return (await this.getSessionListForChat(chatId)).length;
  }

  async getRecentDirectories(chatId: string, limit = 9): Promise<DirectorySummary[]> {
    switch (this.getChatProvider(chatId)) {
      case 'codex':
        return getCodexRecentDirectories(limit);
      case 'claude':
        return getClaudeRecentDirectories(limit);
      case 'agy':
        return getAgyRecentDirectories(limit, this.agents.get(chatId), this.agySessionListProvider);
      default:
        return [];
    }
  }

  async resolveResumeTarget(chatId: string, index: number): Promise<SessionTarget | null> {
    if (!this.supportsSessionResume(chatId)) {
      return null;
    }

    const sessions = await this.getSessionListForChat(chatId);
    if (index < 1 || index > sessions.length) {
      return null;
    }

    const target = sessions[index - 1];
    return {
      sessionId: target.sessionId,
      cwd: target.cwd,
    };
  }

  async resolveResumeTargetBySessionId(chatId: string, sessionId: string): Promise<SessionTarget | null> {
    const normalizedId = sessionId.trim();
    if (!normalizedId) {
      return null;
    }

    const sessions = await this.getSessionListForChat(chatId);
    return sessions.find(item => item.sessionId === normalizedId) ?? null;
  }

  async resumeSession(chatId: string, sessionId: string, options?: ResumeSessionOptions): Promise<string> {
    return this.withChatMutationLock(chatId, async () => {
      if (
        options?.expectedControlGeneration !== undefined
        && this.getControlGeneration(chatId) !== options.expectedControlGeneration
      ) {
        logger.info('[ChatManager] Skipping stale resumeSession before target lookup', {
          chatId,
          sessionId,
          expectedControlGeneration: options.expectedControlGeneration,
          currentControlGeneration: this.getControlGeneration(chatId),
        });
        return '会话已切换，本次恢复已取消。';
      }

      const provider = this.getChatProvider(chatId);
      if (!this.supportsSessionResume(chatId)) {
        return `当前 provider (${provider}) 暂不支持 /resume。`;
      }

      const target = await this.resolveResumeTargetForCommit(chatId, sessionId, options?.expectedCwd);
      if (
        options?.expectedControlGeneration !== undefined
        && this.getControlGeneration(chatId) !== options.expectedControlGeneration
      ) {
        logger.info('[ChatManager] Skipping stale resumeSession after target lookup', {
          chatId,
          sessionId,
          expectedControlGeneration: options.expectedControlGeneration,
          currentControlGeneration: this.getControlGeneration(chatId),
        });
        return '会话已切换，本次恢复已取消。';
      }
      if (!target) {
        return `会话不存在: ${sessionId}\n使用 /resume 查看可用的 sessions`;
      }

      const previousData = this.getHydratedChatData(chatId);
      const nextData: ChatData = {
        cwd: target.cwd,
        provider,
        sessionId: target.sessionId,
        modelOverride: previousData?.modelOverride,
        modeOverride: previousData?.modeOverride,
        thoughtLevelOverride: previousData?.thoughtLevelOverride,
        implicitResumeAllowed: true,
        sessionNotified: false,
        lastActiveAt: this.now(),
      };
      const cwdToBind = target.cwd !== this.getStoredCwd(chatId) ? target.cwd : undefined;
      this.persistChatTransition(chatId, nextData, cwdToBind);
      this.bumpControlGeneration(chatId);
      this.chats.set(chatId, nextData);

      let droppedCount = 0;
      try {
        droppedCount = (await options?.beforeCommit?.()) ?? 0;
      } finally {
        const oldAgent = this.detachAgent(chatId);
        await this.destroyDetachedAgent(chatId, oldAgent, 'resuming session', provider);
      }

      logger.info('[ChatManager] Resumed session', {
        chatId,
        cwd: target.cwd,
        provider,
        sessionId: target.sessionId,
        droppedCount,
      });
      const droppedLine = droppedCount > 0 ? `\n已清空 ${droppedCount} 条排队消息。` : '';
      return `已切换到 session: ${target.sessionId}\n工作目录: ${target.cwd}${droppedLine}`;
    });
  }

  getDebugInfo(): string {
    const uptime = (this.now() - this.startTime) / 1000;
    const info = [
      '**系统状态**',
      `- 默认 Provider: ${this.defaultProvider}`,
      `- 运行时长: ${formatDuration(uptime)}`,
      `- 活跃会话: ${this.chats.size}`,
      `- 活跃 Agent: ${this.agents.size}`,
      '',
      '**会话列表**',
    ];

    if (this.chats.size === 0) {
      info.push('当前没有活跃会话');
    }

    for (const [chatId, data] of this.chats) {
      const agent = this.agents.get(chatId);
      const provider = data.provider;
      let sessionId = data.sessionId || '无';
      if (sessionId !== '无') {
        sessionId = `${sessionId.slice(0, 8)}...`;
      }

      if (agent) {
        const agentId = agent.getAgentId();
        const agentIdShort = agentId.length > 12 ? `${agentId.slice(0, 12)}...` : agentId;
        const status = agent.isInitialized() ? '空闲' : '未连接';
        const lastActiveAt = data.lastActiveAt ?? agent.getStartTime();
        const idleFor = (this.now() - lastActiveAt) / 1000;
        const idleLine = getProviderCapabilities(provider).supportsIdleReclaim
          ? `  - Idle: ${formatDuration(idleFor)} / ${formatDuration(this.agentIdleTtlMs / 1000)}\n`
          : '';

        info.push(
          `- Chat: \`${chatId.slice(0, 8)}...\`\n`
          + `  - Agent: ${status} \`${agentIdShort}\`\n`
          + idleLine
          + `  - Provider: ${provider}\n`
          + `  - Session: \`${sessionId}\`\n`
          + `  - CWD: \`${data.cwd}\``,
        );
      } else {
        const reclaimText = data.idleReclaimedAt
          ? `\n  - 上次空闲回收: ${formatDuration((this.now() - data.idleReclaimedAt) / 1000)}前`
          : '';
        info.push(
          `- Chat: \`${chatId.slice(0, 8)}...\`\n`
          + '  - Agent: 未启动\n'
          + `  - Provider: ${provider}\n`
          + `  - Session: \`${sessionId}\`\n`
          + `  - CWD: \`${data.cwd}\``
          + reclaimText,
        );
      }
    }

    return info.join('\n');
  }

  async stop(): Promise<void> {
    for (const chatId of this.idleTimers.keys()) {
      this.cancelIdleTimer(chatId);
    }
    const activeAgents = Array.from(this.agents.values());
    this.agents.clear();
    const previouslyFailedAgents = Array.from(this.failedDestroyAgents);

    for (const agent of activeAgents) {
      try {
        await agent.destroy();
        this.failedDestroyAgents.delete(agent);
      } catch (error: any) {
        this.failedDestroyAgents.add(agent);
        logger.error('[ChatManager] Error destroying active agent during stop', {
          agentId: agent.getAgentId(),
          error: error?.message ?? String(error),
        });
      }
    }

    for (const agent of previouslyFailedAgents) {
      try {
        await agent.destroy();
        this.failedDestroyAgents.delete(agent);
      } catch (error: any) {
        this.failedDestroyAgents.add(agent);
        logger.error('[ChatManager] Retry destroy failed during stop', {
          agentId: agent.getAgentId(),
          error: error?.message ?? String(error),
        });
      }
    }

    logger.info('[ChatManager] Stopped', {
      remainingFailedDestroyAgents: this.failedDestroyAgents.size,
    });
  }

  private getOrCreateAgent(chatId: string, agentControlGen = this.getControlGeneration(chatId)): ChatAgent {
    let agent = this.agents.get(chatId);
    const provider = this.getChatProvider(chatId);
    if (agent?.isAlive()) {
      logger.debug('[ChatManager] Reusing existing agent', {
        chatId,
        provider,
        agentId: agent.getAgentId(),
        sessionId: agent.getSessionId(),
      });
      return agent;
    }

    if (agent) {
      logger.info('[ChatManager] Cleaning up dead agent', {
        chatId,
        provider,
        agentId: agent.getAgentId(),
        sessionId: agent.getSessionId(),
      });
      const deadAgent = this.detachAgent(chatId);
      void this.destroyDetachedAgent(chatId, deadAgent, 'cleaning up dead agent', provider);
    }

    const data = this.getHydratedChatData(chatId);
    const cwd = data?.cwd ?? this.getStoredCwd(chatId) ?? this.defaultCwd;
    const storedSessionId = data?.sessionId;
    const resumeSessionId = this.supportsSessionResume(chatId) && storedSessionId && data?.implicitResumeAllowed !== false
      ? storedSessionId
      : undefined;

    logger.info('[ChatManager] Creating new agent', {
      chatId,
      provider,
      cwd,
      resumeSessionId,
      willResume: !!resumeSessionId,
    });

    agent = this.agentFactory({
      provider,
      chatId,
      cwd,
      resumeSessionId,
      modelOverride: data?.modelOverride,
      modeOverride: data?.modeOverride,
      thoughtLevelOverride: data?.thoughtLevelOverride,
    });
    this.agents.set(chatId, agent);

    const expectedSessionId = resumeSessionId ?? agent.getSessionId();
    const isStillCurrent = (): boolean => (
      this.agents.get(chatId) === agent && this.getControlGeneration(chatId) === agentControlGen
    );

    agent.onResponse(async (text) => {
      if (!isStillCurrent()) {
        logger.debug('[ChatManager] Ignoring stale agent response', {
          chatId,
          agentId: agent.getAgentId(),
        });
        return;
      }

      const activity = this.activeActivities.get(chatId);
      if (activity?.agent === agent && activity.controlGeneration === agentControlGen) {
        activity.onActivity?.({
          phase: 'sending_response',
          reason: 'sending response to feishu',
          threadId: agent.getSessionId() ?? null,
        });
      }

      const currentData = this.chats.get(chatId);

      if (currentData && !currentData.sessionNotified) {
        const actualSessionId = agent.getSessionId();
        const sessionChanged = actualSessionId !== expectedSessionId;

        this.saveChatData(chatId, {
          ...currentData,
          sessionNotified: true,
          sessionId: actualSessionId,
          implicitResumeAllowed: true,
          lastActiveAt: this.now(),
        });

        if (sessionChanged || !resumeSessionId) {
          let message = '';
          if (!resumeSessionId) {
            message = `新会话已创建: ${cwd} (${actualSessionId ?? 'pending'})`;
          } else if (sessionChanged) {
            message = `恢复失败，已创建新会话: ${cwd} (${actualSessionId ?? 'pending'})`;
          }

          if (message) {
            try {
              const noticeUuid = randomUUID();
              await this.runWithDeliveryTimeout(
                () => messageService.sendTextMessage(chatId, message, {
                  uuid: noticeUuid,
                  timeoutMs: this.deliveryTimeoutMs,
                }),
                'sendSessionNotice',
              );
            } catch (error) {
              logger.warn('[ChatManager] Failed to send session notice', { chatId, error });
            }
          }
        }
      }

      if (!isStillCurrent()) {
        logger.debug('[ChatManager] Aborting response delivery because session switched', {
          chatId,
          agentId: agent.getAgentId(),
        });
        return;
      }

      logger.info('[ChatManager] Agent response received', {
        chatId,
        provider,
        agentId: agent.getAgentId(),
        textLength: text.length,
        responseText: text,
      });
      await this.sendResponse(chatId, text, isStillCurrent);
    });

    agent.onError((error) => {
      if (!isStillCurrent()) {
        logger.debug('[ChatManager] Ignoring stale agent error', {
          chatId,
          agentId: agent.getAgentId(),
        });
        return;
      }

      logger.error('[ChatManager] Agent error', { chatId, provider, error: error.message });
      if (error instanceof AgyInvalidModelError) {
        this.clearModelOverride(chatId, error.modelId);
        const errorNoticeUuid = randomUUID();
        void this.runWithDeliveryTimeout(
          () => messageService.sendTextMessage(
            chatId,
            `错误: ${error.message}\n已自动清除该失效模型预设，下次发送消息将恢复默认模型。`,
            { uuid: errorNoticeUuid, timeoutMs: this.deliveryTimeoutMs },
          ),
          'sendAgyInvalidModelErrorNotice',
        ).catch(() => {});
        return;
      }
      const errorNoticeUuid = randomUUID();
      void this.runWithDeliveryTimeout(
        () => messageService.sendTextMessage(
          chatId,
          `错误: ${error.message}`,
          { uuid: errorNoticeUuid, timeoutMs: this.deliveryTimeoutMs },
        ),
        'sendAgentErrorNotice',
      ).catch(() => {});
    });

    this.saveChatData(chatId, {
      cwd,
      provider,
      sessionId: agent.getSessionId() ?? resumeSessionId,
      modelOverride: data?.modelOverride,
      modeOverride: data?.modeOverride,
      thoughtLevelOverride: data?.thoughtLevelOverride,
      implicitResumeAllowed: true,
      sessionNotified: false,
      lastActiveAt: this.now(),
    });
    return agent;
  }

  private getHydratedChatData(chatId: string): ChatData | undefined {
    const existing = this.chats.get(chatId);
    if (existing) {
      return existing;
    }

    if (typeof this.bindingStore.getChatState !== 'function') {
      return undefined;
    }

    let persisted = null;
    try {
      persisted = this.bindingStore.getChatState(chatId);
    } catch (error: any) {
      logger.warn('[ChatManager] Failed to load persisted chat state', {
        chatId,
        error: error?.message ?? String(error),
      });
      return undefined;
    }

    if (!persisted) {
      return undefined;
    }

    const hydrated: ChatData = {
      cwd: this.getStoredCwd(chatId) ?? this.defaultCwd,
      provider: persisted.provider ?? this.defaultProvider,
      sessionId: persisted.sessionId,
      modelOverride: persisted.modelOverride,
      modeOverride: persisted.modeOverride,
      thoughtLevelOverride: persisted.thoughtLevelOverride,
      implicitResumeAllowed: true,
      sessionNotified: false,
      lastActiveAt: persisted.lastActiveAt,
    };
    this.chats.set(chatId, hydrated);
    return hydrated;
  }

  private persistChatTransition(chatId: string, data: ChatData, cwdToBind?: string): void {
    const stateInput = {
      provider: data.provider,
      modelOverride: data.modelOverride,
      modeOverride: data.modeOverride,
      thoughtLevelOverride: data.thoughtLevelOverride,
      sessionId: data.sessionId,
      lastActiveAt: data.lastActiveAt,
    };
    const hasPatchedIndividualMethods = Object.prototype.hasOwnProperty.call(this.bindingStore, 'set')
      || Object.prototype.hasOwnProperty.call(this.bindingStore, 'setChatState');

    if (cwdToBind !== undefined) {
      if (
        !hasPatchedIndividualMethods
        && typeof this.bindingStore.setBindingAndChatState === 'function'
      ) {
        this.bindingStore.setBindingAndChatState(chatId, cwdToBind, stateInput);
        return;
      }

      this.bindingStore.set(chatId, cwdToBind);
      if (typeof this.bindingStore.setChatState === 'function') {
        this.bindingStore.setChatState(chatId, stateInput);
      }
      return;
    }

    if (typeof this.bindingStore.setChatState === 'function') {
      this.bindingStore.setChatState(chatId, stateInput);
    }
  }

  private saveChatData(chatId: string, data: ChatData): void {
    this.chats.set(chatId, data);

    if (typeof this.bindingStore.setChatState !== 'function') {
      return;
    }

    try {
      this.bindingStore.setChatState(chatId, {
        provider: data.provider,
        modelOverride: data.modelOverride,
        modeOverride: data.modeOverride,
        thoughtLevelOverride: data.thoughtLevelOverride,
        sessionId: data.sessionId,
        lastActiveAt: data.lastActiveAt,
      });
    } catch (error: any) {
      logger.warn('[ChatManager] Failed to persist chat state', {
        chatId,
        error: error?.message ?? String(error),
      });
    }
  }

  private clearModelOverride(chatId: string, invalidModelId?: string): void {
    const data = this.getHydratedChatData(chatId);
    if (!data?.modelOverride) {
      return;
    }

    if (invalidModelId && data.modelOverride !== invalidModelId) {
      return;
    }

    this.saveChatData(chatId, {
      ...data,
      modelOverride: undefined,
    });
    logger.warn('[ChatManager] Cleared invalid modelOverride', {
      chatId,
      clearedModelId: data.modelOverride,
    });
  }

  private getChatCwd(chatId: string): string {
    return this.getHydratedChatData(chatId)?.cwd ?? this.getStoredCwd(chatId) ?? this.defaultCwd;
  }

  private getChatProvider(chatId: string): AgentProvider {
    return this.getHydratedChatData(chatId)?.provider ?? this.defaultProvider;
  }

  private getStoredCwd(chatId: string): string | null {
    return this.bindingStore.get(chatId)?.cwd ?? null;
  }

  private async getAllSessionsForChat(chatId: string): Promise<SessionSummary[]> {
    const cwd = this.getChatCwd(chatId);
    switch (this.getChatProvider(chatId)) {
      case 'codex':
        return getCodexValidSessions(cwd, this.defaultCwd, Number.MAX_SAFE_INTEGER);
      case 'claude':
        return getClaudeValidSessions(cwd, this.defaultCwd, Number.POSITIVE_INFINITY);
      case 'agy':
        return getAgyAllSessions(
          cwd,
          this.defaultCwd,
          this.agents.get(chatId),
          this.agySessionListProvider,
        );
      default:
        return [];
    }
  }

  private async getValidSessionsForChat(chatId: string, limit = 9): Promise<SessionSummary[]> {
    const cwd = this.getChatCwd(chatId);
    switch (this.getChatProvider(chatId)) {
      case 'codex':
        return getCodexValidSessions(cwd, this.defaultCwd, limit);
      case 'claude':
        return getClaudeValidSessions(cwd, this.defaultCwd, limit);
      case 'agy':
        return getAgyValidSessions(
          cwd,
          this.defaultCwd,
          limit,
          this.agents.get(chatId),
          this.agySessionListProvider,
        );
      default:
        return [];
    }
  }

  private async getSessionListForChat(chatId: string, cwdOverride?: string): Promise<SessionTarget[]> {
    const cwd = cwdOverride ?? this.getChatCwd(chatId);
    switch (this.getChatProvider(chatId)) {
      case 'codex':
        return getCodexSessionList(cwd, this.defaultCwd);
      case 'claude':
        return getClaudeSessionList(cwd, this.defaultCwd);
      case 'agy':
        return getAgySessionList(
          cwd,
          this.defaultCwd,
          this.agents.get(chatId),
          this.agySessionListProvider,
        );
      default:
        return [];
    }
  }

  private async resolveResumeTargetForCommit(
    chatId: string,
    sessionId: string,
    expectedCwd?: string,
  ): Promise<SessionTarget | null> {
    const normalizedId = sessionId.trim();
    if (!normalizedId) {
      return null;
    }

    if (expectedCwd) {
      const targetSessions = await this.getSessionListForChat(chatId, expectedCwd);
      const matchedInExpectedCwd = targetSessions.find(item => item.sessionId === normalizedId);
      if (matchedInExpectedCwd) {
        return matchedInExpectedCwd;
      }
    }

    const currentCwd = this.getChatCwd(chatId);
    if (expectedCwd && expectedCwd === currentCwd) {
      return null;
    }

    const currentSessions = await this.getSessionListForChat(chatId);
    return currentSessions.find(item => item.sessionId === normalizedId) ?? null;
  }

  private formatSessionLine(index: number, session: SessionSummary, currentSession?: string): string {
    const marker = session.sessionId === currentSession ? ' 当前' : '';
    const age = formatDuration((this.now() - session.mtimeMs) / 1000);
    return `**${index}.** \`${session.sessionId.slice(0, 8)}...\`${marker}  ${age}前`;
  }

  private async sendResponse(chatId: string, text: string, isStillCurrent: () => boolean): Promise<void> {
    if (!isStillCurrent()) {
      return;
    }

    const content = text.trim() ? text : EMPTY_RESPONSE_FALLBACK;
    const maxLen = 4000;
    if (content.length <= maxLen) {
      try {
        await this.sendWithTimeoutAndRetry(
          (uuid) => messageService.sendCardMessage(chatId, content, {
            uuid,
            timeoutMs: this.deliveryTimeoutMs,
          }),
          isStillCurrent,
          'sendCardMessage',
        );
        logger.debug('[ChatManager] Response sent', { chatId, textLength: content.length });
        return;
      } catch (error) {
        if (!isStillCurrent()) {
          return;
        }
        if (isDeliveryOutcomeUnknownError(error)) {
          logger.warn('[ChatManager] Response card timed out with unknown outcome; skipping plain-text fallback', {
            chatId,
            error,
          });
          try {
            const timeoutNoticeUuid = randomUUID();
            await this.runWithDeliveryTimeout(
              () => messageService.sendTextMessage(
                chatId,
                '回复发送超时，若未收到完整内容请稍后重试。',
                { uuid: timeoutNoticeUuid, timeoutMs: this.deliveryTimeoutMs },
              ),
              'sendDeliveryTimeoutNotice',
            );
          } catch (noticeError) {
            logger.warn('[ChatManager] Failed to send delivery timeout notice', { chatId, error: noticeError });
          }
          return;
        }
        logger.error('[ChatManager] Failed to send response card, falling back to text', { chatId, error });
      }
    }

    await this.sendLongMessage(chatId, content, maxLen, isStillCurrent);
  }

  private async sendLongMessage(
    chatId: string,
    text: string,
    maxLen: number,
    isStillCurrent: () => boolean,
  ): Promise<void> {
    const chunks = splitTextIntoChunks(text, maxLen);
    let definiteFailure = false;
    let unknownOutcome = false;

    for (let index = 0; index < chunks.length; index += 1) {
      if (!isStillCurrent()) {
        return;
      }

      if (index > 0 && this.chunkDelayMs > 0) {
        await this.delay(this.chunkDelayMs);
        if (!isStillCurrent()) {
          return;
        }
      }

      const chunk = chunks[index];
      try {
        await this.sendWithTimeoutAndRetry(
          (uuid) => messageService.sendTextMessage(chatId, chunk, {
            uuid,
            timeoutMs: this.deliveryTimeoutMs,
          }),
          isStillCurrent,
          'sendTextMessage',
        );
      } catch (err: any) {
        if (isDeliveryOutcomeUnknownError(err)) {
          unknownOutcome = true;
        } else {
          definiteFailure = true;
        }
        logger.error('[ChatManager] Failed to send chunk', {
          chatId,
          chunkIndex: index,
          totalChunks: chunks.length,
          outcome: isDeliveryOutcomeUnknownError(err) ? 'unknown' : 'failed',
          error: err?.message ?? String(err),
        });
      }
    }

    if ((definiteFailure || unknownOutcome) && isStillCurrent()) {
      const notice = definiteFailure
        ? '回复发送失败，请稍后重试。'
        : '回复发送超时，若未收到完整内容请稍后重试。';
      try {
        const failureNoticeUuid = randomUUID();
        await this.runWithDeliveryTimeout(
          () => messageService.sendTextMessage(chatId, notice, {
            uuid: failureNoticeUuid,
            timeoutMs: this.deliveryTimeoutMs,
          }),
          'sendDeliveryFailureNotice',
        );
      } catch (error) {
        logger.warn('[ChatManager] Failed to send delivery failure notice', { chatId, error });
      }
    }
  }

  private async sendWithTimeoutAndRetry(
    action: (uuid: string) => Promise<void>,
    isStillCurrent: () => boolean,
    label: string,
  ): Promise<void> {
    const uuid = randomUUID();
    let attempt = 0;
    while (true) {
      if (!isStillCurrent()) {
        return;
      }

      try {
        await this.runWithDeliveryTimeout(() => action(uuid), label);
        return;
      } catch (error) {
        if (!isFeishuRateLimitError(error) || attempt >= this.maxRateLimitRetries || !isStillCurrent()) {
          throw error;
        }

        const backoffMs = this.rateLimitRetryBaseDelayMs * (attempt + 1);
        attempt += 1;
        logger.warn('[ChatManager] Feishu rate limited, retrying send', {
          label,
          attempt,
          backoffMs,
          uuid,
        });
        if (backoffMs > 0) {
          await this.delay(backoffMs);
        }
      }
    }
  }

  private async runWithDeliveryTimeout<T>(action: () => Promise<T>, label: string): Promise<T> {
    const timeoutMs = this.deliveryTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return action();
    }

    const controller = new AbortController();
    const deadlineAt = Date.now() + timeoutMs;
    let timer: TimeoutHandle | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new FeishuDeliveryTimeoutError(label, timeoutMs));
      }, timeoutMs);
    });

    const actionPromise = feishuClient.runWithRequestContext(
      { deadlineAt, signal: controller.signal },
      action,
    );
    actionPromise.catch(() => {});

    try {
      return await Promise.race([actionPromise, timeoutPromise]);
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(() => resolve(), ms);
    });
  }

  private bumpControlGeneration(chatId: string): number {
    const next = this.getControlGeneration(chatId) + 1;
    this.controlGenerations.set(chatId, next);
    return next;
  }

  private assertSettingContextCurrent(
    chatId: string,
    expectedGeneration: number,
    expectedProvider: AgentProvider,
    expectedAgent: ChatAgent | undefined,
  ): void {
    if (
      this.getControlGeneration(chatId) !== expectedGeneration
      || this.getChatProvider(chatId) !== expectedProvider
      || (expectedAgent && this.agents.get(chatId) !== expectedAgent)
    ) {
      throw new Error('会话已切换，本次设置已取消。');
    }
  }

  private withChatMutationLock<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chatMutationQueues.get(chatId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.chatMutationQueues.set(chatId, tail);
    void tail.finally(() => {
      if (this.chatMutationQueues.get(chatId) === tail) {
        this.chatMutationQueues.delete(chatId);
      }
    });
    return run;
  }

  private detachAgent(chatId: string): ChatAgent | undefined {
    this.cancelIdleTimer(chatId);
    const agent = this.agents.get(chatId);
    if (agent) {
      this.agents.delete(chatId);
      this.failedDestroyAgents.add(agent);
    }
    return agent;
  }

  private async destroyDetachedAgent(
    chatId: string,
    agent: ChatAgent | undefined,
    reason: string,
    provider: AgentProvider,
  ): Promise<void> {
    if (!agent) {
      return;
    }

    try {
      await agent.destroy();
      this.failedDestroyAgents.delete(agent);
    } catch (error: any) {
      this.failedDestroyAgents.add(agent);
      logger.error(`[ChatManager] Error destroying agent while ${reason}`, {
        chatId,
        provider,
        agentId: agent.getAgentId(),
        error: error?.message ?? String(error),
      });
    }
  }

  private async applySessionDecision(
    chatId: string,
    text: string,
    evaluateSessionIntent = true,
    expectedControlGen?: number,
  ): Promise<SessionDecision | null> {
    if (expectedControlGen !== undefined && this.getControlGeneration(chatId) !== expectedControlGen) {
      return null;
    }

    const currentData = this.getHydratedChatData(chatId);
    const currentAgent = this.agents.get(chatId);
    const hasKnownSession = !!currentAgent?.isAlive()
      || (this.supportsSessionResume(chatId) && !!currentData?.sessionId);
    const previousAtMs = hasKnownSession
      ? currentData?.lastActiveAt ?? currentAgent?.getStartTime() ?? this.now()
      : undefined;
    const decision = decideSession({
      previousAtMs,
      currentAtMs: this.now(),
      text,
      evaluateSessionIntent,
      workdayCutoffHour: this.sessionDayCutoffHour,
      allowImplicitContinue: currentData?.implicitResumeAllowed !== false,
    });

    if (decision.mode === 'new') {
      await this.prepareNewSession(chatId, currentData, expectedControlGen);
      if (expectedControlGen !== undefined && this.getControlGeneration(chatId) !== expectedControlGen) {
        return null;
      }
    } else if (decision.reason === 'explicit_continue' && currentData?.implicitResumeAllowed === false) {
      this.saveChatData(chatId, {
        ...currentData,
        implicitResumeAllowed: true,
      });
    }

    if (expectedControlGen !== undefined && this.getControlGeneration(chatId) !== expectedControlGen) {
      return null;
    }

    await this.notifySessionDecision(chatId, decision);
    return decision;
  }

  private async prepareNewSession(
    chatId: string,
    currentData: ChatData | undefined,
    expectedControlGen?: number,
  ): Promise<void> {
    if (expectedControlGen !== undefined && this.getControlGeneration(chatId) !== expectedControlGen) {
      return;
    }

    const latestData = this.chats.get(chatId) ?? currentData;
    const cwd = latestData?.cwd ?? this.getStoredCwd(chatId) ?? this.defaultCwd;
    const provider = latestData?.provider ?? this.defaultProvider;
    const oldAgent = this.detachAgent(chatId);

    this.saveChatData(chatId, {
      ...latestData,
      cwd,
      provider,
      sessionId: undefined,
      implicitResumeAllowed: true,
      sessionNotified: false,
      idleReclaimedAt: undefined,
      lastActiveAt: latestData?.lastActiveAt,
    });

    await this.destroyDetachedAgent(chatId, oldAgent, 'starting new session by session decision', provider);
  }

  private async notifySessionDecision(chatId: string, decision: SessionDecision): Promise<void> {
    const text = formatSessionDecisionNotice(decision);
    if (!text) {
      return;
    }

    try {
      await this.runWithDeliveryTimeout(
        () => this.sessionDecisionNotifier(chatId, text),
        'notifySessionDecision',
      );
    } catch (error: any) {
      logger.warn('[ChatManager] Failed to notify session decision', {
        chatId,
        decision,
        error: error?.message ?? String(error),
      });
    }
  }

  private touchChat(chatId: string, agent: ChatAgent): void {
    const currentData = this.getHydratedChatData(chatId);
    const cwd = currentData?.cwd ?? agent.getCwd();
    const provider = currentData?.provider ?? this.getChatProvider(chatId);
    const sessionId = agent.getSessionId() ?? currentData?.sessionId;

    this.saveChatData(chatId, {
      ...currentData,
      cwd,
      provider,
      sessionId,
      implicitResumeAllowed: true,
      lastActiveAt: this.now(),
    });
  }

  private scheduleIdleReclaim(chatId: string, agent: ChatAgent): void {
    if (this.agents.get(chatId) !== agent) {
      return;
    }

    this.cancelIdleTimer(chatId);

    if (
      !getProviderCapabilities(this.getChatProvider(chatId)).supportsIdleReclaim
      || this.agentIdleTtlMs <= 0
      || !agent.isAlive()
    ) {
      return;
    }

    const timer = this.setTimeoutFn(() => {
      void this.reclaimIdleAgent(chatId, agent);
    }, this.agentIdleTtlMs);
    if (typeof (timer as { unref?: () => unknown }).unref === 'function') {
      (timer as { unref: () => unknown }).unref();
    }
    this.idleTimers.set(chatId, timer);
  }

  private cancelIdleTimer(chatId: string): void {
    const timer = this.idleTimers.get(chatId);
    if (!timer) {
      return;
    }

    this.clearTimeoutFn(timer);
    this.idleTimers.delete(chatId);
  }

  private async reclaimIdleAgent(chatId: string, expectedAgent: ChatAgent): Promise<void> {
    const agent = this.agents.get(chatId);
    if (!agent || agent !== expectedAgent) {
      return;
    }
    this.idleTimers.delete(chatId);

    if (!agent.isAlive() || agent.isRunning?.()) {
      this.scheduleIdleReclaim(chatId, agent);
      return;
    }

    const currentData = this.chats.get(chatId);
    const provider = currentData?.provider ?? this.getChatProvider(chatId);
    const sessionId = agent.getSessionId() ?? currentData?.sessionId;

    logger.info('[ChatManager] Reclaiming idle agent', {
      chatId,
      provider,
      agentId: agent.getAgentId(),
      sessionId,
      idleTtlMs: this.agentIdleTtlMs,
    });

    const detachedAgent = this.detachAgent(chatId);
    if (currentData) {
      this.saveChatData(chatId, {
        ...currentData,
        sessionId,
        implicitResumeAllowed: false,
        lastActiveAt: this.now(),
        idleReclaimedAt: this.now(),
      });
    }

    await this.destroyDetachedAgent(chatId, detachedAgent, 'reclaiming idle agent', provider);
  }
}

function getDefaultModelForProvider(provider: AgentProvider): string | undefined {
  switch (provider) {
    case 'claude':
      return config.claude.model;
    case 'codex':
      return config.codex.model;
    case 'agy':
      return config.agy.model;
  }
}

export const chatManager = new ChatManager();
