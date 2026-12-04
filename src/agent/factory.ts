import type { ChatAgent } from './types';
import type { AgentProvider } from '../config';
import { Agent as ClaudeAgent } from '../claude/agent';
import { CodexAgent } from '../codex/agent';
import { AgyAgent } from '../agy/agent';

export type { AgentProvider };

export interface CreateAgentOptions {
  provider?: AgentProvider;
  chatId: string;
  cwd: string;
  resumeSessionId?: string;
  modelOverride?: string;
  modeOverride?: string;
  thoughtLevelOverride?: string;
}

export function createAgent(options: CreateAgentOptions): ChatAgent {
  switch (options.provider ?? 'codex') {
    case 'codex':
      return new CodexAgent(options.chatId, options.cwd, options.resumeSessionId);
    case 'agy':
      return new AgyAgent(
        options.chatId,
        options.cwd,
        options.resumeSessionId,
        options.modelOverride,
        options.modeOverride,
        options.thoughtLevelOverride,
      );
    case 'claude':
    default:
      return new ClaudeAgent(options.chatId, options.cwd, options.resumeSessionId);
  }
}
