import type { DirectorySummary, SessionSummary, SessionTarget } from '../agent/session-history';
import type {
  AgentConfigSelectOption,
  AgentModeOption,
  AgentModelOption,
  AgentSlashCommand,
  ChatAgent,
} from '../agent/types';
import logger from '../utils/logger';
import { AgyAcpProcess } from './acp-process';
import { AgyAcpRpcClient } from './acp-rpc';
import type {
  AcpAvailableCommand,
  AcpConfigOption,
  AcpModeInfo,
  AcpModelInfo,
  AcpNewSessionResult,
  AcpSessionListItem,
  AcpSessionListResult,
  AcpSessionUpdateParams,
} from './acp-types';
import { AgyAuthError, isAcpAuthError } from './errors';
import { resolveAgyAcpSpawnTarget, resolveAgyLaunchConfig } from './launch';

const EPHEMERAL_QUERY_TIMEOUT_MS = 10_000;
const EPHEMERAL_CLOSE_TIMEOUT_MS = 1_500;
const ACP_PROTOCOL_VERSION = 1;
const MAX_SESSION_LIST_PAGES = 20;
const MODEL_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

export const DEFAULT_AGY_MODES: readonly AgentModeOption[] = [
  { modeId: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
  { modeId: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
  { modeId: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
];

export const DEFAULT_AGY_THOUGHT_LEVELS: readonly AgentConfigSelectOption[] = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra' },
];

export const DEFAULT_AGY_SLASH_COMMANDS: readonly string[] = [
  'compact',
  'plan',
  'goal',
  'grill-me',
  'learn',
  'browser',
  'schedule',
  'swarm',
  'run-workflow',
  'agy-customizations',
  'antigravity-guide',
];

export interface AgyCatalogSnapshot {
  models: AgentModelOption[];
  modelFamilies: AgentConfigSelectOption[];
  modes: AgentModeOption[];
  thoughtLevels: AgentConfigSelectOption[];
  commands: AgentSlashCommand[];
}

export interface EphemeralAgySessionQueryOptions {
  cwd?: string;
  commandOverride?: string;
  authMethodId?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface EphemeralAgyModelQueryOptions {
  cwd: string;
  commandOverride?: string;
  authMethodId?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

interface CatalogCacheEntry {
  snapshot: AgyCatalogSnapshot;
  expiresAt: number;
}

const catalogCache = new Map<string, CatalogCacheEntry>();

export function normalizeAcpModels(models: AcpModelInfo[] | undefined): AgentModelOption[] {
  if (!Array.isArray(models)) {
    return [];
  }

  const normalized: AgentModelOption[] = [];
  for (const item of models) {
    const modelId = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
    if (!modelId) {
      continue;
    }
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : modelId;
    const description = typeof item?.description === 'string' && item.description.trim()
      ? item.description.trim()
      : undefined;
    normalized.push({
      modelId,
      name,
      description,
    });
  }

  return normalized;
}

export function normalizeAcpModes(modes: AcpModeInfo[] | undefined): AgentModeOption[] {
  if (!Array.isArray(modes)) {
    return [];
  }

  const normalized: AgentModeOption[] = [];
  for (const item of modes) {
    const modeId = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!modeId) {
      continue;
    }
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : modeId;
    const description = typeof item?.description === 'string' && item.description.trim()
      ? item.description.trim()
      : undefined;
    normalized.push({ modeId, name, description });
  }

  return normalized;
}

export function normalizeAcpConfigSelectOptions(
  configOptions: AcpConfigOption[] | undefined,
  configId: string,
): AgentConfigSelectOption[] {
  if (!Array.isArray(configOptions)) {
    return [];
  }

  const match = configOptions.find((option) => option?.id === configId);
  if (!match || !Array.isArray(match.options)) {
    return [];
  }

  const normalized: AgentConfigSelectOption[] = [];
  for (const item of match.options) {
    const value = typeof item?.value === 'string' ? item.value.trim() : '';
    if (!value) {
      continue;
    }
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : value;
    const description = typeof item?.description === 'string' && item.description.trim()
      ? item.description.trim()
      : undefined;
    normalized.push({ value, name, description });
  }

  return normalized;
}

export function readAcpConfigCurrentValue(
  configOptions: AcpConfigOption[] | undefined,
  configId: string,
): string | undefined {
  if (!Array.isArray(configOptions)) {
    return undefined;
  }

  const match = configOptions.find((option) => option?.id === configId);
  const value = typeof match?.currentValue === 'string' ? match.currentValue.trim() : '';
  return value || undefined;
}

export function normalizeAcpCommands(commands: AcpAvailableCommand[] | undefined): AgentSlashCommand[] {
  if (!Array.isArray(commands)) {
    return [];
  }

  const seen = new Set<string>();
  const normalized: AgentSlashCommand[] = [];
  for (const item of commands) {
    const rawName = typeof item?.name === 'string' ? item.name.trim().replace(/^\/+/, '') : '';
    if (!rawName) {
      continue;
    }
    const key = rawName.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const description = typeof item?.description === 'string' && item.description.trim()
      ? item.description.trim()
      : undefined;
    normalized.push({ name: rawName, description });
  }

  return normalized;
}

export function mapAcpSessionListToSummaries(items: AcpSessionListItem[] | undefined): SessionSummary[] {
  if (!Array.isArray(items)) {
    return [];
  }

  const seenSessionIds = new Set<string>();
  const summaries: SessionSummary[] = [];
  for (const item of items) {
    const sessionId = typeof item?.sessionId === 'string' ? item.sessionId.trim() : '';
    const cwd = typeof item?.cwd === 'string' ? item.cwd.trim() : '';
    if (!sessionId || !cwd || seenSessionIds.has(sessionId)) {
      continue;
    }
    seenSessionIds.add(sessionId);

    const rawTitle = typeof item.title === 'string' ? item.title.trim().replace(/\s+/g, ' ') : '';
    const firstMessage = rawTitle
      ? (rawTitle.length > 50 ? `${rawTitle.slice(0, 50)}...` : rawTitle)
      : '无摘要';
    const parsedTime = typeof item.updatedAt === 'string' ? Date.parse(item.updatedAt) : Number.NaN;
    const mtimeMs = Number.isFinite(parsedTime) ? parsedTime : 0;

    summaries.push({
      sessionId,
      cwd,
      filePath: '',
      firstMessage,
      mtimeMs,
    });
  }

  return summaries.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function deriveRecentDirectories(sessions: SessionSummary[], limit = 9): DirectorySummary[] {
  const directories = new Map<string, DirectorySummary>();

  for (const session of sessions) {
    if (directories.has(session.cwd)) {
      continue;
    }

    directories.set(session.cwd, {
      cwd: session.cwd,
      mtimeMs: session.mtimeMs,
    });

    if (directories.size >= limit) {
      break;
    }
  }

  return Array.from(directories.values());
}

export async function listAllAcpSessions(
  rpcClient: Pick<AgyAcpRpcClient, 'request'>,
  cwd?: string,
  timeoutMs = EPHEMERAL_QUERY_TIMEOUT_MS,
): Promise<SessionSummary[]> {
  const allItems: AcpSessionListItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_SESSION_LIST_PAGES; page += 1) {
    const params: Record<string, unknown> = {};
    if (cwd) {
      params.cwd = cwd;
    }
    if (cursor) {
      params.cursor = cursor;
    }

    let result: AcpSessionListResult;
    try {
      result = await rpcClient.request<AcpSessionListResult>(
        'session/list',
        params,
        timeoutMs,
      );
    } catch (error) {
      if (isAcpAuthError(error)) {
        throw new AgyAuthError();
      }
      throw error;
    }

    if (Array.isArray(result?.sessions) && result.sessions.length > 0) {
      allItems.push(...result.sessions);
    }

    const nextCursor = typeof result?.nextCursor === 'string' && result.nextCursor.trim()
      ? result.nextCursor.trim()
      : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }

    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return mapAcpSessionListToSummaries(allItems);
}

export async function queryAgySessionsViaEphemeralProcess(
  options: EphemeralAgySessionQueryOptions = {},
): Promise<SessionSummary[]> {
  const timeoutMs = options.timeoutMs ?? EPHEMERAL_QUERY_TIMEOUT_MS;
  const launchConfig = resolveAgyLaunchConfig();
  const spawnTarget = resolveAgyAcpSpawnTarget({
    commandOverride: options.commandOverride ?? launchConfig.executablePath,
  });

  const acpProcess = new AgyAcpProcess({
    cwd: options.cwd,
    env: options.env,
    spawnTarget,
  });

  let rpcClient: AgyAcpRpcClient | null = null;
  let unsubscribeLines: (() => void) | null = null;

  try {
    acpProcess.start();
    rpcClient = new AgyAcpRpcClient({
      stdin: acpProcess.stdin,
      autoApprovePermissions: true,
    });
    unsubscribeLines = acpProcess.onLine((line) => {
      rpcClient?.handleLine(line);
    });
    void acpProcess.onExit(() => {
      rpcClient?.closeAllPending(new Error('Ephemeral AGY ACP query process exited.'));
    });

    await rpcClient.request(
      'initialize',
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: {
          name: 'cc-feishu',
          version: '1.0.0',
        },
      },
      timeoutMs,
    );

    if (options.authMethodId) {
      await rpcClient.request('authenticate', { methodId: options.authMethodId }, timeoutMs);
    }

    return await listAllAcpSessions(rpcClient, options.cwd, timeoutMs);
  } catch (error) {
    if (isAcpAuthError(error)) {
      throw new AgyAuthError();
    }

    logger.warn('[AgySessionHistory] Failed to query sessions via ephemeral ACP process', {
      cwd: options.cwd,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  } finally {
    unsubscribeLines?.();
    rpcClient?.closeAllPending(new Error('Ephemeral AGY ACP query closed.'));
    try {
      await acpProcess.stop();
    } catch {
      // ignore stop errors on ephemeral helper
    }
  }
}

export function getCachedAgyCatalogSnapshot(commandOverride?: string): AgyCatalogSnapshot | null {
  const cacheKey = getModelCatalogCacheKey(commandOverride);
  const entry = catalogCache.get(cacheKey);
  if (!entry) {
    return null;
  }

  if (entry.expiresAt <= Date.now()) {
    catalogCache.delete(cacheKey);
    return null;
  }

  return cloneCatalogSnapshot(entry.snapshot);
}

export function setCachedAgyCatalogSnapshot(
  partial: Partial<AgyCatalogSnapshot>,
  commandOverride?: string,
): void {
  const cacheKey = getModelCatalogCacheKey(commandOverride);
  const existing = getCachedAgyCatalogSnapshot(commandOverride);
  const merged: AgyCatalogSnapshot = {
    models: partial.models !== undefined ? [...partial.models] : (existing?.models ?? []),
    modelFamilies: partial.modelFamilies !== undefined ? [...partial.modelFamilies] : (existing?.modelFamilies ?? []),
    modes: partial.modes !== undefined ? [...partial.modes] : (existing?.modes ?? []),
    thoughtLevels: partial.thoughtLevels !== undefined ? [...partial.thoughtLevels] : (existing?.thoughtLevels ?? []),
    commands: partial.commands !== undefined ? [...partial.commands] : (existing?.commands ?? []),
  };

  if (
    merged.models.length === 0
    && merged.modelFamilies.length === 0
    && merged.modes.length === 0
    && merged.thoughtLevels.length === 0
    && merged.commands.length === 0
  ) {
    return;
  }

  catalogCache.set(cacheKey, {
    snapshot: merged,
    expiresAt: Date.now() + MODEL_CATALOG_CACHE_TTL_MS,
  });
}

export function getCachedAgyAvailableModels(commandOverride?: string): AgentModelOption[] | null {
  const snapshot = getCachedAgyCatalogSnapshot(commandOverride);
  if (!snapshot || snapshot.models.length === 0) {
    return null;
  }
  return [...snapshot.models];
}

export function setCachedAgyAvailableModels(models: AgentModelOption[], commandOverride?: string): void {
  if (models.length === 0) {
    return;
  }
  setCachedAgyCatalogSnapshot({ models }, commandOverride);
}

export function clearAgyModelCatalogCache(): void {
  catalogCache.clear();
}

export async function queryAgyCatalogViaEphemeralProcess(
  options: EphemeralAgyModelQueryOptions,
): Promise<AgyCatalogSnapshot> {
  const timeoutMs = options.timeoutMs ?? EPHEMERAL_QUERY_TIMEOUT_MS;
  const launchConfig = resolveAgyLaunchConfig();
  const executablePath = options.commandOverride ?? launchConfig.executablePath;
  const spawnTarget = resolveAgyAcpSpawnTarget({
    commandOverride: executablePath,
  });

  const acpProcess = new AgyAcpProcess({
    cwd: options.cwd,
    env: options.env,
    spawnTarget,
  });

  let rpcClient: AgyAcpRpcClient | null = null;
  let unsubscribeLines: (() => void) | null = null;
  let unsubscribeNotifications: (() => void) | null = null;
  let openedSessionId: string | null = null;
  let capturedCommands: AgentSlashCommand[] = [];

  try {
    acpProcess.start();
    rpcClient = new AgyAcpRpcClient({
      stdin: acpProcess.stdin,
      autoApprovePermissions: true,
    });
    unsubscribeLines = acpProcess.onLine((line) => {
      rpcClient?.handleLine(line);
    });
    unsubscribeNotifications = rpcClient.onNotification((method, params) => {
      if (method !== 'session/update') {
        return;
      }
      const updateParams = params as AcpSessionUpdateParams;
      if (updateParams.update?.sessionUpdate === 'available_commands_update') {
        capturedCommands = normalizeAcpCommands(updateParams.update.availableCommands);
      }
    });
    void acpProcess.onExit(() => {
      rpcClient?.closeAllPending(new Error('Ephemeral AGY catalog query process exited.'));
    });

    await rpcClient.request(
      'initialize',
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: {
          name: 'cc-feishu',
          version: '1.0.0',
        },
      },
      timeoutMs,
    );

    if (options.authMethodId) {
      await rpcClient.request('authenticate', { methodId: options.authMethodId }, timeoutMs);
    }

    const sessionResult = await rpcClient.request<AcpNewSessionResult>(
      'session/new',
      {
        cwd: options.cwd,
        mcpServers: [],
      },
      timeoutMs,
    );

    openedSessionId = typeof sessionResult?.sessionId === 'string' && sessionResult.sessionId.trim()
      ? sessionResult.sessionId.trim()
      : null;

    const snapshot: AgyCatalogSnapshot = {
      models: normalizeAcpModels(sessionResult?.models?.availableModels),
      modelFamilies: normalizeAcpConfigSelectOptions(sessionResult?.configOptions, 'model'),
      modes: normalizeAcpModes(sessionResult?.modes?.availableModes),
      thoughtLevels: normalizeAcpConfigSelectOptions(sessionResult?.configOptions, 'thought_level'),
      commands: capturedCommands,
    };
    setCachedAgyCatalogSnapshot(snapshot, executablePath);
    return snapshot;
  } catch (error) {
    if (isAcpAuthError(error)) {
      throw new AgyAuthError();
    }
    throw error;
  } finally {
    if (rpcClient && openedSessionId) {
      try {
        await rpcClient.request('session/close', { sessionId: openedSessionId }, EPHEMERAL_CLOSE_TIMEOUT_MS);
      } catch {
        // best-effort session close on ephemeral helper
      }
    }
    unsubscribeNotifications?.();
    unsubscribeLines?.();
    rpcClient?.closeAllPending(new Error('Ephemeral AGY catalog query closed.'));
    try {
      await acpProcess.stop();
    } catch {
      // ignore stop errors on ephemeral helper
    }
  }
}

export async function queryAgyModelsViaEphemeralProcess(
  options: EphemeralAgyModelQueryOptions,
): Promise<AgentModelOption[]> {
  const snapshot = await queryAgyCatalogViaEphemeralProcess(options);
  return snapshot.models;
}

export async function fetchAgyCatalogSnapshot(
  cwd: string,
  activeAgent?: ChatAgent,
): Promise<AgyCatalogSnapshot> {
  if (activeAgent?.isAlive() && activeAgent.isInitialized()) {
    const [models, modelFamilies, modes, thoughtLevels] = await Promise.all([
      activeAgent.getAvailableModels ? activeAgent.getAvailableModels() : Promise.resolve([]),
      activeAgent.getModelFamilyOptions ? activeAgent.getModelFamilyOptions() : Promise.resolve([]),
      activeAgent.getAvailableModes ? activeAgent.getAvailableModes() : Promise.resolve([]),
      activeAgent.getAvailableThoughtLevels ? activeAgent.getAvailableThoughtLevels() : Promise.resolve([]),
    ]);
    const commands = activeAgent.getAvailableCommands ? activeAgent.getAvailableCommands() : [];
    const snapshot: AgyCatalogSnapshot = { models, modelFamilies, modes, thoughtLevels, commands };
    setCachedAgyCatalogSnapshot(snapshot);
    return snapshot;
  }

  const cached = getCachedAgyCatalogSnapshot();
  if (cached && (cached.models.length > 0 || cached.modelFamilies.length > 0)) {
    return cached;
  }

  return queryAgyCatalogViaEphemeralProcess({ cwd });
}

export async function fetchAgyAvailableModels(
  cwd: string,
  activeAgent?: ChatAgent,
): Promise<AgentModelOption[]> {
  const snapshot = await fetchAgyCatalogSnapshot(cwd, activeAgent);
  return snapshot.models;
}

export async function fetchAgySessions(
  cwd?: string,
  activeAgent?: ChatAgent,
): Promise<SessionSummary[]> {
  if (activeAgent?.isAlive() && activeAgent.isInitialized() && typeof activeAgent.listSessions === 'function') {
    try {
      return await activeAgent.listSessions(cwd);
    } catch (error) {
      if (isAcpAuthError(error)) {
        throw new AgyAuthError();
      }
      logger.warn('[AgySessionHistory] Active agent session/list failed; falling back to ephemeral query', {
        cwd,
        agentId: activeAgent.getAgentId(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return queryAgySessionsViaEphemeralProcess({ cwd });
}

export async function getAgyAllSessions(
  cwd: string,
  defaultCwd: string,
  activeAgent?: ChatAgent,
  listProvider: (queryCwd?: string, agent?: ChatAgent) => Promise<SessionSummary[]> = fetchAgySessions,
): Promise<SessionSummary[]> {
  const queryCwd = cwd === defaultCwd ? undefined : cwd;
  return listProvider(queryCwd, activeAgent);
}

export async function getAgyValidSessions(
  cwd: string,
  defaultCwd: string,
  limit = 9,
  activeAgent?: ChatAgent,
  listProvider: (queryCwd?: string, agent?: ChatAgent) => Promise<SessionSummary[]> = fetchAgySessions,
): Promise<SessionSummary[]> {
  const sessions = await getAgyAllSessions(cwd, defaultCwd, activeAgent, listProvider);
  return sessions.slice(0, limit);
}

export async function getAgySessionList(
  cwd: string,
  defaultCwd: string,
  activeAgent?: ChatAgent,
  listProvider: (queryCwd?: string, agent?: ChatAgent) => Promise<SessionSummary[]> = fetchAgySessions,
): Promise<SessionTarget[]> {
  const sessions = await getAgyAllSessions(cwd, defaultCwd, activeAgent, listProvider);
  return sessions.map((session) => ({
    sessionId: session.sessionId,
    cwd: session.cwd,
  }));
}

export async function getAgyRecentDirectories(
  limit = 9,
  activeAgent?: ChatAgent,
  listProvider: (queryCwd?: string, agent?: ChatAgent) => Promise<SessionSummary[]> = fetchAgySessions,
): Promise<DirectorySummary[]> {
  const sessions = await listProvider(undefined, activeAgent);
  return deriveRecentDirectories(sessions, limit);
}

function cloneCatalogSnapshot(snapshot: AgyCatalogSnapshot): AgyCatalogSnapshot {
  return {
    models: [...snapshot.models],
    modelFamilies: [...snapshot.modelFamilies],
    modes: [...snapshot.modes],
    thoughtLevels: [...snapshot.thoughtLevels],
    commands: [...snapshot.commands],
  };
}

function getModelCatalogCacheKey(commandOverride?: string): string {
  const override = commandOverride?.trim();
  if (override) {
    return override;
  }
  return resolveAgyLaunchConfig().executablePath;
}
