import type { DirectorySummary, SessionSummary, SessionTarget } from '../agent/session-history';
import type { ChatAgent } from '../agent/types';
import logger from '../utils/logger';
import { AgyAcpProcess } from './acp-process';
import { AgyAcpRpcClient } from './acp-rpc';
import type { AcpSessionListItem, AcpSessionListResult } from './acp-types';
import { resolveAgyAcpSpawnTarget, resolveAgyLaunchConfig } from './launch';

const EPHEMERAL_QUERY_TIMEOUT_MS = 10_000;
const ACP_PROTOCOL_VERSION = 1;

export interface EphemeralAgySessionQueryOptions {
  cwd?: string;
  commandOverride?: string;
  authMethodId?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export function mapAcpSessionListToSummaries(items: AcpSessionListItem[] | undefined): SessionSummary[] {
  if (!Array.isArray(items)) {
    return [];
  }

  const summaries: SessionSummary[] = [];
  for (const item of items) {
    const sessionId = typeof item?.sessionId === 'string' ? item.sessionId.trim() : '';
    const cwd = typeof item?.cwd === 'string' ? item.cwd.trim() : '';
    if (!sessionId || !cwd) {
      continue;
    }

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

    const result = await rpcClient.request<AcpSessionListResult>(
      'session/list',
      options.cwd ? { cwd: options.cwd } : {},
      timeoutMs,
    );
    return mapAcpSessionListToSummaries(result?.sessions);
  } catch (error) {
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

export async function fetchAgySessions(
  cwd?: string,
  activeAgent?: ChatAgent,
): Promise<SessionSummary[]> {
  if (activeAgent?.isAlive() && activeAgent.isInitialized() && typeof activeAgent.listSessions === 'function') {
    try {
      return await activeAgent.listSessions(cwd);
    } catch (error) {
      logger.warn('[AgySessionHistory] Active agent session/list failed; falling back to ephemeral query', {
        cwd,
        agentId: activeAgent.getAgentId(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return queryAgySessionsViaEphemeralProcess({ cwd });
}

export async function getAgyValidSessions(
  cwd: string,
  defaultCwd: string,
  limit = 9,
  activeAgent?: ChatAgent,
  listProvider: (queryCwd?: string, agent?: ChatAgent) => Promise<SessionSummary[]> = fetchAgySessions,
): Promise<SessionSummary[]> {
  const queryCwd = cwd === defaultCwd ? undefined : cwd;
  const sessions = await listProvider(queryCwd, activeAgent);
  return sessions.slice(0, limit);
}

export async function getAgySessionList(
  cwd: string,
  defaultCwd: string,
  activeAgent?: ChatAgent,
  listProvider: (queryCwd?: string, agent?: ChatAgent) => Promise<SessionSummary[]> = fetchAgySessions,
): Promise<SessionTarget[]> {
  const queryCwd = cwd === defaultCwd ? undefined : cwd;
  const sessions = await listProvider(queryCwd, activeAgent);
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
