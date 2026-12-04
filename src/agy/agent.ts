import type { SessionSummary } from '../agent/session-history';
import type {
  AgentModelOption,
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
  AgyTurnAbortedError,
} from './session';
import { resolveAgySystemInstructions } from './system-instructions';

let agentCounter = 0;

export class AgyAgent implements ChatAgent {
  private readonly agentId: string;
  private readonly chatId: string;
  private readonly cwd: string;
  private readonly session: AgyAcpSession;
  private readonly startTime: number;
  private destroyed = false;
  private initialized = false;
  private onResponseCallback: OnResponseCallback | null = null;
  private onErrorCallback: OnErrorCallback | null = null;

  constructor(chatId: string, cwd: string, resumeSessionId?: string, modelOverride?: string) {
    this.agentId = `agy${++agentCounter}`;
    this.chatId = chatId;
    this.cwd = cwd;
    this.startTime = Date.now();

    const effectiveModel = modelOverride?.trim() || config.agy.model;
    const launchConfig = resolveAgyLaunchConfig();
    this.session = new AgyAcpSession({
      workingDirectory: cwd,
      model: effectiveModel,
      resumeSessionId,
      commandOverride: launchConfig.executablePath,
      systemInstructionsProvider: () => resolveAgySystemInstructions(this.chatId),
    });

    logger.info('[AgyAgent] Creating agent', {
      chatId,
      agentId: this.agentId,
      cwd,
      model: effectiveModel,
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

    try {
      const result = await this.session.sendMessage(text, {
        onActivity: options?.onActivity,
        imagePaths: options?.imagePaths,
      });
      this.initialized = true;
      logger.info('[AgyAgent] Received response', {
        chatId: this.chatId,
        agentId: this.agentId,
        sessionId: result.sessionId,
        stopReason: result.stopReason,
        textLength: result.text.length,
        responseText: result.text,
      });
      if (result.text) {
        this.onResponseCallback?.(result.text);
      }
      if (options?.onComplete) {
        await options.onComplete();
      }
    } catch (error) {
      if (error instanceof AgyTurnAbortedError) {
        logger.info('[AgyAgent] Turn aborted', {
          chatId: this.chatId,
          agentId: this.agentId,
          sessionId: this.getSessionId(),
        });
        return;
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

  getCurrentModel(): string | undefined {
    return this.session.getCurrentModelId();
  }

  async setModel(modelId: string): Promise<void> {
    if (this.destroyed) {
      throw new Error('Cannot change model on a destroyed AGY agent.');
    }

    await this.session.setModel(modelId);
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
    if (this.destroyed) {
      return;
    }

    this.destroyed = true;
    const hadRunningTurn = this.session.isRunning();
    if (hadRunningTurn) {
      this.session.interrupt();
    }

    let closeError: Error | null = null;
    try {
      await this.session.destroy();
    } catch (sessionError) {
      closeError = sessionError instanceof Error
        ? sessionError
        : new Error('Failed to destroy AGY session.');
      logger.error('[AgyAgent] Failed to close session', {
        chatId: this.chatId,
        agentId: this.agentId,
        error: closeError.message,
      });
    }

    logger.info('[AgyAgent] Destroying agent', {
      chatId: this.chatId,
      agentId: this.agentId,
      hadRunningTurn,
      hasError: !!error,
      error: error?.message,
    });

    if (error && this.onErrorCallback) {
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
