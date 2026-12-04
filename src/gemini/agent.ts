import type { ChatAgent, OnErrorCallback, OnResponseCallback, SendMessageOptions } from '../agent/types';
import config from '../config';
import logger from '../utils/logger';
import { resolveGeminiLaunchConfig } from './launch';
import {
  GeminiAcpSession,
  GeminiConcurrentTurnError,
  GeminiTurnAbortedError,
} from './session';

let agentCounter = 0;

export class GeminiAgent implements ChatAgent {
  private readonly agentId: string;
  private readonly chatId: string;
  private readonly cwd: string;
  private readonly session: GeminiAcpSession;
  private readonly startTime: number;
  private destroyed = false;
  private initialized = false;
  private onResponseCallback: OnResponseCallback | null = null;
  private onErrorCallback: OnErrorCallback | null = null;

  constructor(chatId: string, cwd: string, resumeSessionId?: string) {
    this.agentId = `gemini${++agentCounter}`;
    this.chatId = chatId;
    this.cwd = cwd;
    this.startTime = Date.now();

    const launchConfig = resolveGeminiLaunchConfig();
    this.session = new GeminiAcpSession({
      workingDirectory: cwd,
      model: config.gemini.model,
      approvalMode: config.gemini.approvalMode,
      commandOverride: launchConfig.executablePath,
    });

    logger.info('[GeminiAgent] Creating agent', {
      chatId,
      agentId: this.agentId,
      cwd,
      model: config.gemini.model,
      approvalMode: config.gemini.approvalMode,
      executablePath: launchConfig.executablePath,
      requestedResumeSessionId: resumeSessionId,
      resumeSupported: false,
    });
  }

  async sendMessage(text: string, options?: SendMessageOptions): Promise<void> {
    if (this.destroyed) {
      logger.warn('[GeminiAgent] Cannot send message, agent destroyed', {
        chatId: this.chatId,
        agentId: this.agentId,
      });
      return;
    }

    logger.info('[GeminiAgent] Sending message', {
      chatId: this.chatId,
      agentId: this.agentId,
      messageLength: text.length,
      messageText: text,
    });

    try {
      const result = await this.session.sendMessage(text, {
        onActivity: options?.onActivity,
      });
      this.initialized = true;
      logger.info('[GeminiAgent] Received response', {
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
      if (error instanceof GeminiTurnAbortedError) {
        logger.info('[GeminiAgent] Turn aborted', {
          chatId: this.chatId,
          agentId: this.agentId,
          sessionId: this.getSessionId(),
        });
        return;
      }

      if (error instanceof GeminiConcurrentTurnError) {
        logger.warn('[GeminiAgent] Concurrent turn rejected', {
          chatId: this.chatId,
          agentId: this.agentId,
        });
      }

      await this.destroy(error as Error);
      throw error;
    }
  }

  interrupt(): boolean {
    if (this.destroyed) {
      logger.warn('[GeminiAgent] Cannot interrupt, agent destroyed', {
        chatId: this.chatId,
        agentId: this.agentId,
      });
      return false;
    }

    logger.info('[GeminiAgent] Interrupting', {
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
        : new Error('Failed to destroy Gemini session.');
      logger.error('[GeminiAgent] Failed to close session', {
        chatId: this.chatId,
        agentId: this.agentId,
        error: closeError.message,
      });
    }

    logger.info('[GeminiAgent] Destroying agent', {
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
        logger.error('[GeminiAgent] Error in onError callback', {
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
