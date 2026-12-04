import type { ChatAgent } from './types';
import type { AgentProvider } from '../config';
import { Agent as ClaudeAgent } from '../claude/agent';
import { CodexAgent } from '../codex/agent';
import { GeminiAgent } from '../gemini/agent';

export type { AgentProvider };

export interface CreateAgentOptions {
  provider?: AgentProvider;
  chatId: string;
  cwd: string;
  resumeSessionId?: string;
}

export function createAgent(options: CreateAgentOptions): ChatAgent {
  switch (options.provider ?? 'codex') {
    case 'codex':
      return new CodexAgent(options.chatId, options.cwd, options.resumeSessionId);
    case 'gemini':
      return new GeminiAgent(options.chatId, options.cwd, options.resumeSessionId);
    case 'claude':
    default:
      return new ClaudeAgent(options.chatId, options.cwd, options.resumeSessionId);
  }
}
