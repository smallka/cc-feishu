import logger from '../utils/logger';
import config from '../config';
import type { ChatAgent, OnErrorCallback, OnResponseCallback, SendMessageOptions } from '../agent/types';
import {
  CodexMinimalSession,
  ConcurrentTurnError,
  TurnAbortedError,
} from '../codex-minimal/session';
import { resolveCodexDeveloperInstructions } from './developer-instructions';
import { resolveLegacyCodexLaunchOverrides } from './launch';

let agentCounter = 0;

export class CodexAgent implements ChatAgent {
  private readonly agentId: string;
  private readonly chatId: string;
  private readonly cwd: string;
  private readonly session: CodexMinimalSession;
  private readonly startTime: number;
  private destroyed = false;
  private sessionClosed = false;
  private initialized = false;
  private onResponseCallback: OnResponseCallback | null = null;
  private onErrorCallback: OnErrorCallback | null = null;

  constructor(chatId: string, cwd: string, resumeSessionId?: string) {
    this.agentId = `codex${++agentCounter}`;
    this.chatId = chatId;
    this.cwd = cwd;
    this.startTime = Date.now();

    const launchConfig = resolveLegacyCodexLaunchOverrides();
    this.session = new CodexMinimalSession({
      workingDirectory: cwd,
      model: config.codex.model,
      codexPathOverride: launchConfig.executablePath,
      codexArgsPrefix: launchConfig.argsPrefix,
      resumeSessionId,
      developerInstructionsProvider: () => resolveCodexDeveloperInstructions(this.chatId),
    });

    logger.info('[CodexAgent] Creating agent', {
      chatId,
      agentId: this.agentId,
      cwd,
      model: config.codex.model,
      codexPathOverride: launchConfig.executablePath,
      codexArgsPrefix: launchConfig.argsPrefix,
      requestedResumeSessionId: resumeSessionId,
      resumeSupported: true,
    });
  }

  async sendMessage(text: string, options?: SendMessageOptions): Promise<void> {
    if (this.destroyed) {
      logger.warn('[CodexAgent] Cannot send message, agent destroyed', {
        chatId: this.chatId,
        agentId: this.agentId,
      });
      return;
    }

    logger.info('[CodexAgent] Sending message', {
      chatId: this.chatId,
      agentId: this.agentId,
      messageLength: text.length,
      messageText: text,
    });

    let result;
    try {
      result = await this.session.sendMessage(text, options);
    } catch (error) {
      if (error instanceof TurnAbortedError) {
        logger.info('[CodexAgent] Turn aborted', {
          chatId: this.chatId,
          agentId: this.agentId,
          threadId: this.getSessionId(),
        });
        return;
      }

      if (error instanceof ConcurrentTurnError) {
        logger.warn('[CodexAgent] Concurrent turn rejected', {
          chatId: this.chatId,
          agentId: this.agentId,
        });
      }

      await this.destroy(error as Error);
      throw error;
    }

    this.initialized = true;
    const responseText = result.text.trim() ? result.text : '已完成处理，但模型未返回文本内容。';
    logger.info('[CodexAgent] Received response', {
      chatId: this.chatId,
      agentId: this.agentId,
      threadId: result.threadId,
      textLength: responseText.length,
      responseText,
    });
    if (this.onResponseCallback) {
      try {
        await this.onResponseCallback(responseText);
      } catch (callbackError) {
        logger.error('[CodexAgent] Error in onResponse callback', {
          chatId: this.chatId,
          agentId: this.agentId,
          error: callbackError,
        });
      }
    }
  }

  interrupt(): boolean {
    if (this.destroyed) {
      logger.warn('[CodexAgent] Cannot interrupt, agent destroyed', {
        chatId: this.chatId,
        agentId: this.agentId,
      });
      return false;
    }

    logger.info('[CodexAgent] Interrupting', {
      chatId: this.chatId,
      agentId: this.agentId,
      threadId: this.getSessionId(),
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
        : new Error('Failed to destroy Codex session.');
      logger.error('[CodexAgent] Failed to close session', {
        chatId: this.chatId,
        agentId: this.agentId,
        isRetry: !firstDestroy,
        error: closeError.message,
      });
    }

    logger.info('[CodexAgent] Destroying agent', {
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
        logger.error('[CodexAgent] Error in onError callback', {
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
    return this.session.getThreadId() ?? undefined;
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
