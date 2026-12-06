import type { SessionSummary } from '../agent/session-history';
import type {
  AgentConfigSelectOption,
  AgentModeOption,
  AgentModelOption,
  AgentSlashCommand,
  AgentUsageSnapshot,
  ChatAgent,
  OnErrorCallback,
  OnResponseCallback,
  SendMessageOptions,
} from '../agent/types';
import config from '../config';
import logger from '../utils/logger';
import { resolveAgyLaunchConfig } from './launch';
import {
  AgyAcpSession,
  AgyConcurrentTurnError,
  AgyInputValidationError,
  AgySendMessageResult,
  AgyTurnAbortedError,
} from './session';
import { resolveAgySystemInstructions } from './system-instructions';

let agentCounter = 0;

export function formatAgyTurnResponse(result: Pick<AgySendMessageResult, 'text' | 'stopReason' | 'hadToolCalls'>): string {
  const trimmedText = result.text.trim();
  const stopReason = result.stopReason?.trim() || 'end_turn';

  if (stopReason === 'end_turn') {
    if (trimmedText) {
      return result.text;
    }

    return result.hadToolCalls
      ? '已完成处理（本轮仅执行了工具调用，未输出额外文本）。'
      : '已完成处理，但模型未返回文本内容。';
  }

  const stopNotice = describeAbnormalStopReason(stopReason);
  if (trimmedText) {
    return `${result.text}\n\n（注意：${stopNotice}。）`;
  }

  return `${stopNotice}，未返回正文内容。`;
}

function describeAbnormalStopReason(stopReason: string): string {
  switch (stopReason) {
    case 'max_tokens':
      return '本轮因达到输出长度上限（max_tokens）而停止';
    case 'max_turn_requests':
      return '本轮因达到单轮最大工具调用步数上限（max_turn_requests）而停止';
    case 'refusal':
      return '本轮请求被模型拒绝（refusal）';
    default:
      return `本轮未正常结束（stopReason=${stopReason}）`;
  }
}

export class AgyAgent implements ChatAgent {
  private readonly agentId: string;
  private readonly chatId: string;
  private readonly cwd: string;
  private readonly session: AgyAcpSession;
  private readonly startTime: number;
  private destroyed = false;
  private sessionClosed = false;
  private initialized = false;
  private onResponseCallback: OnResponseCallback | null = null;
  private onErrorCallback: OnErrorCallback | null = null;

  constructor(
    chatId: string,
    cwd: string,
    resumeSessionId?: string,
    modelOverride?: string,
    modeOverride?: string,
    thoughtLevelOverride?: string,
  ) {
    this.agentId = `agy${++agentCounter}`;
    this.chatId = chatId;
    this.cwd = cwd;
    this.startTime = Date.now();

    const effectiveModel = modelOverride?.trim() || config.agy.model;
    const launchConfig = resolveAgyLaunchConfig();
    this.session = new AgyAcpSession({
      workingDirectory: cwd,
      model: effectiveModel,
      mode: modeOverride,
      thoughtLevel: thoughtLevelOverride,
      resumeSessionId,
      commandOverride: launchConfig.executablePath,
      systemInstructionsProvider: () => resolveAgySystemInstructions(this.chatId),
    });

    logger.info('[AgyAgent] Creating agent', {
      chatId,
      agentId: this.agentId,
      cwd,
      model: effectiveModel,
      mode: modeOverride,
      thoughtLevel: thoughtLevelOverride,
      executablePath: launchConfig.executablePath,
      requestedResumeSessionId: resumeSessionId,
      resumeSupported: true,
    });
  }

  async sendMessage(text: string, options?: SendMessageOptions): Promise<void> {
    if (this.destroyed) {
      logger.warn('[AgyAgent] Cannot send message, agent destroyed', {
        chatId: this.chatId,
        agentId: this.agentId,
      });
      return;
    }

    logger.info('[AgyAgent] Sending message', {
      chatId: this.chatId,
      agentId: this.agentId,
      messageLength: text.length,
      messageText: text,
      imageCount: options?.imagePaths?.length ?? 0,
    });

    let result: AgySendMessageResult;
    try {
      result = await this.session.sendMessage(text, {
        onActivity: options?.onActivity,
        imagePaths: options?.imagePaths,
      });
    } catch (error) {
      if (error instanceof AgyTurnAbortedError) {
        logger.info('[AgyAgent] Turn aborted', {
          chatId: this.chatId,
          agentId: this.agentId,
          sessionId: this.getSessionId(),
        });
        return;
      }

      if (error instanceof AgyInputValidationError) {
        logger.warn('[AgyAgent] Input validation failed; preserving active session', {
          chatId: this.chatId,
          agentId: this.agentId,
          sessionId: this.getSessionId(),
          error: error.message,
        });
        if (this.onErrorCallback) {
          try {
            this.onErrorCallback(error);
          } catch (callbackError) {
            logger.error('[AgyAgent] Error in onError callback', {
              agentId: this.agentId,
              error: callbackError,
            });
          }
        }
        throw error;
      }

      if (error instanceof AgyConcurrentTurnError) {
        logger.warn('[AgyAgent] Concurrent turn rejected', {
          chatId: this.chatId,
          agentId: this.agentId,
        });
      }

      await this.destroy(error as Error);
      throw error;
    }

    this.initialized = true;
    const responseText = formatAgyTurnResponse(result);
    logger.info('[AgyAgent] Received response', {
      chatId: this.chatId,
      agentId: this.agentId,
      sessionId: result.sessionId,
      stopReason: result.stopReason,
      hadToolCalls: result.hadToolCalls,
      textLength: responseText.length,
      responseText,
    });
    if (this.onResponseCallback) {
      try {
        await this.onResponseCallback(responseText);
      } catch (callbackError) {
        logger.error('[AgyAgent] Error in onResponse callback', {
          chatId: this.chatId,
          agentId: this.agentId,
          error: callbackError,
        });
      }
    }
    if (options?.onComplete) {
      try {
        await options.onComplete();
      } catch (completeError) {
        logger.error('[AgyAgent] Error in onComplete callback', {
          chatId: this.chatId,
          agentId: this.agentId,
          error: completeError,
        });
      }
    }
  }

  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    if (this.destroyed) {
      return [];
    }

    const sessions = await this.session.listSessions(cwd);
    this.initialized = true;
    return sessions;
  }

  async getAvailableModels(): Promise<AgentModelOption[]> {
    if (this.destroyed) {
      return [];
    }

    const models = await this.session.getAvailableModels();
    this.initialized = true;
    return models;
  }

  async getModelFamilyOptions(): Promise<AgentConfigSelectOption[]> {
    if (this.destroyed) {
      return [];
    }

    const families = await this.session.getModelFamilyOptions();
    this.initialized = true;
    return families;
  }

  getCurrentModelFamily(): string | undefined {
    return this.session.getCurrentModelFamily();
  }

  getCurrentModel(): string | undefined {
    return this.session.getCurrentModelId();
  }

  async setModel(modelId: string): Promise<void> {
    if (this.destroyed) {
      throw new Error('Cannot change model on a destroyed AGY agent.');
    }

    await this.session.setModel(modelId);
  }

  async getAvailableModes(): Promise<AgentModeOption[]> {
    if (this.destroyed) {
      return [];
    }

    const modes = await this.session.getAvailableModes();
    this.initialized = true;
    return modes;
  }

  getCurrentMode(): string | undefined {
    return this.session.getCurrentModeId();
  }

  async setMode(modeId: string): Promise<void> {
    if (this.destroyed) {
      throw new Error('Cannot change mode on a destroyed AGY agent.');
    }

    await this.session.setMode(modeId);
  }

  async getAvailableThoughtLevels(): Promise<AgentConfigSelectOption[]> {
    if (this.destroyed) {
      return [];
    }

    const levels = await this.session.getAvailableThoughtLevels();
    this.initialized = true;
    return levels;
  }

  getCurrentThoughtLevel(): string | undefined {
    return this.session.getCurrentThoughtLevel();
  }

  async setThoughtLevel(level: string): Promise<void> {
    if (this.destroyed) {
      throw new Error('Cannot change thought level on a destroyed AGY agent.');
    }

    await this.session.setThoughtLevel(level);
  }

  getAvailableCommands(): AgentSlashCommand[] {
    return this.session.getAvailableCommands();
  }

  getUsage(): AgentUsageSnapshot | null {
    return this.session.getUsage();
  }

  interrupt(): boolean {
    if (this.destroyed) {
      logger.warn('[AgyAgent] Cannot interrupt, agent destroyed', {
        chatId: this.chatId,
        agentId: this.agentId,
      });
      return false;
    }

    logger.info('[AgyAgent] Interrupting', {
      chatId: this.chatId,
      agentId: this.agentId,
      sessionId: this.getSessionId(),
    });

    return this.session.interrupt();
  }

  async destroy(error?: Error): Promise<void> {
    if (this.destroyed && this.sessionClosed) {
      return;
    }

    const firstDestroy = !this.destroyed;
    this.destroyed = true;
    const hadRunningTurn = firstDestroy && this.session.isRunning();
    if (hadRunningTurn) {
      this.session.interrupt();
    }

    let closeError: Error | null = null;
    try {
      await this.session.destroy();
      this.sessionClosed = true;
    } catch (sessionError) {
      closeError = sessionError instanceof Error
        ? sessionError
        : new Error('Failed to destroy AGY session.');
      logger.error('[AgyAgent] Failed to close session', {
        chatId: this.chatId,
        agentId: this.agentId,
        isRetry: !firstDestroy,
        error: closeError.message,
      });
    }

    logger.info('[AgyAgent] Destroying agent', {
      chatId: this.chatId,
      agentId: this.agentId,
      hadRunningTurn,
      isRetry: !firstDestroy,
      hasError: !!error,
      error: error?.message,
    });

    if (firstDestroy && error && this.onErrorCallback) {
      try {
        this.onErrorCallback(error);
      } catch (callbackError) {
        logger.error('[AgyAgent] Error in onError callback', {
          agentId: this.agentId,
          error: callbackError,
        });
      }
    }

    if (closeError) {
      throw closeError;
    }
  }

  getAgentId(): string {
    return this.agentId;
  }

  getCwd(): string {
    return this.cwd;
  }

  getSessionId(): string | undefined {
    return this.session.getSessionId() ?? undefined;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  isAlive(): boolean {
    return !this.destroyed && this.session.isAlive();
  }

  isRunning(): boolean {
    return this.session.isRunning();
  }

  onResponse(callback: OnResponseCallback): void {
    this.onResponseCallback = callback;
  }

  onError(callback: OnErrorCallback): void {
    this.onErrorCallback = callback;
  }

  getStartTime(): number {
    return this.startTime;
  }
}
