import type { SessionSummary } from './session-history';

export type OnResponseCallback = (text: string) => void | Promise<void>;
export type OnErrorCallback = (error: Error) => void;
export type ActivityPhase =
  | 'received'
  | 'starting'
  | 'ready'
  | 'turn_starting'
  | 'turn_running'
  | 'turn_finishing'
  | 'sending_response'
  | 'cleanup';

export interface ActivityEvent {
  phase: ActivityPhase;
  reason: string;
  method?: string;
  threadId?: string | null;
  turnId?: string | null;
}

export type OnActivityCallback = (event?: ActivityEvent) => void;

export interface SendMessageOptions {
  evaluateSessionIntent?: boolean;
  expectedControlGeneration?: number;
  onActivity?: OnActivityCallback;
  onComplete?: () => Promise<void>;
  imagePaths?: string[];
}

export interface AgentModelOption {
  modelId: string;
  name: string;
  description?: string;
}

export interface AgentModeOption {
  modeId: string;
  name: string;
  description?: string;
}

export interface AgentConfigSelectOption {
  value: string;
  name: string;
  description?: string;
}

export interface AgentSlashCommand {
  name: string;
  description?: string;
}

export interface AgentUsageSnapshot {
  contextUsed?: number;
  contextSize?: number;
  lastInputTokens?: number;
  lastOutputTokens?: number;
  lastTotalTokens?: number;
  totalTokens?: number;
}

export interface ChatAgent {
  sendMessage(text: string, options?: SendMessageOptions): Promise<void>;
  interrupt(): boolean;
  destroy(error?: Error): Promise<void>;
  getAgentId(): string;
  getCwd(): string;
  getSessionId(): string | undefined;
  isInitialized(): boolean;
  isAlive(): boolean;
  isRunning?(): boolean;
  listSessions?(cwd?: string): Promise<SessionSummary[]>;
  getAvailableModels?(): Promise<AgentModelOption[]>;
  getModelFamilyOptions?(): Promise<AgentConfigSelectOption[]>;
  getCurrentModelFamily?(): string | undefined;
  getCurrentModel?(): string | undefined;
  setModel?(modelId: string): Promise<void>;
  getAvailableModes?(): Promise<AgentModeOption[]>;
  getCurrentMode?(): string | undefined;
  setMode?(modeId: string): Promise<void>;
  getAvailableThoughtLevels?(): Promise<AgentConfigSelectOption[]>;
  getCurrentThoughtLevel?(): string | undefined;
  setThoughtLevel?(level: string): Promise<void>;
  getAvailableCommands?(): AgentSlashCommand[];
  getUsage?(): AgentUsageSnapshot | null;
  onResponse(callback: OnResponseCallback): void;
  onError(callback: OnErrorCallback): void;
  getStartTime(): number;
}
