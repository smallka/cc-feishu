export interface JsonRpcErrorShape {
  code?: number;
  message?: string;
  data?: unknown;
}

export interface JsonRpcRequestShape<TParams = unknown> {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: TParams;
}

export interface JsonRpcNotificationShape<TParams = unknown> {
  jsonrpc: '2.0';
  method: string;
  params?: TParams;
}

export interface JsonRpcResponseShape<TResult = unknown> {
  jsonrpc: '2.0';
  id: number;
  result?: TResult;
  error?: JsonRpcErrorShape;
}

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities: Record<string, unknown>;
  clientInfo?: {
    name: string;
    version: string;
  };
}

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: {
      image?: boolean;
      audio?: boolean;
      embeddedContext?: boolean;
    };
  };
}

export interface AcpSessionMeta {
  antigravity?: {
    systemPrompt?: {
      append?: string;
    };
  };
}

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers: unknown[];
  _meta?: AcpSessionMeta;
}

export interface AcpResumeSessionParams {
  sessionId: string;
  cwd: string;
  mcpServers: unknown[];
  _meta?: AcpSessionMeta;
}

export interface AcpSetModelParams {
  sessionId: string;
  modelId: string;
}

export interface AcpSetModeParams {
  sessionId: string;
  modeId: string;
}

export interface AcpSetConfigOptionParams {
  sessionId: string;
  configId: string;
  value: string;
}

export interface AcpModelInfo {
  modelId: string;
  name?: string;
  description?: string;
}

export interface AcpModeInfo {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

export interface AcpSetConfigOptionResult {
  configOptions?: AcpConfigOption[];
}

export interface AcpAvailableCommand {
  name?: string;
  description?: string;
}

export interface AcpNewSessionResult {
  sessionId?: string;
  modes?: {
    currentModeId?: string;
    availableModes?: AcpModeInfo[];
  };
  models?: {
    availableModels?: AcpModelInfo[];
    currentModelId?: string;
  };
  configOptions?: AcpConfigOption[];
}

export interface AcpSessionListParams {
  cwd?: string;
  cursor?: string;
}

export interface AcpSessionListItem {
  sessionId?: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}

export interface AcpSessionListResult {
  sessions?: AcpSessionListItem[];
  nextCursor?: string;
}

export interface AcpTextContentBlock {
  type: 'text';
  text: string;
}

export interface AcpImageContentBlock {
  type: 'image';
  data: string;
  mimeType: string;
}

export type AcpPromptBlock = AcpTextContentBlock | AcpImageContentBlock;

export interface AcpPromptParams {
  sessionId: string;
  prompt: AcpPromptBlock[];
}

export interface AcpPromptResult {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export interface AcpCancelParams {
  sessionId: string;
}

export interface AcpSessionUpdateMeta {
  retry?: boolean;
  reset?: boolean;
}

export interface AcpSessionUpdatePayload {
  sessionUpdate?: string;
  content?: {
    type?: string;
    text?: string;
  };
  title?: string;
  status?: string;
  toolCallId?: string;
  availableCommands?: AcpAvailableCommand[];
  configOptions?: AcpConfigOption[];
  currentModeId?: string;
  used?: number;
  size?: number;
  _meta?: AcpSessionUpdateMeta;
}

export interface AcpSessionUpdateParams {
  sessionId?: string;
  update?: AcpSessionUpdatePayload;
}

export interface AcpPermissionOption {
  optionId: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
  name?: string;
}

export interface AcpRequestPermissionParams {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
  };
  options?: AcpPermissionOption[];
}
