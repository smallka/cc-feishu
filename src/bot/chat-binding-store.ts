import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';

import config, { type AgentProvider } from '../config';

export interface ChatBinding {
  cwd: string;
  updatedAt: string;
}

export interface PersistedChatState {
  provider?: AgentProvider;
  modelOverride?: string;
  modeOverride?: string;
  thoughtLevelOverride?: string;
  sessionId?: string;
  lastActiveAt?: number;
  updatedAt: string;
}

export type PersistedChatStateInput = Omit<PersistedChatState, 'updatedAt'>;

interface ChatBindingsDocument {
  version: 1;
  bindings: Record<string, ChatBinding>;
  chatStates?: Record<string, PersistedChatState>;
}

const EMPTY_DOCUMENT: ChatBindingsDocument = {
  version: 1,
  bindings: {},
  chatStates: {},
};

const VALID_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex', 'agy']);

export class ChatBindingStore {
  private readonly filePath: string;

  constructor(filePath = config.storage.chatBindingsFile) {
    this.filePath = filePath;
  }

  get(chatId: string): ChatBinding | null {
    const document = this.readDocument();
    return document.bindings[chatId] ?? null;
  }

  set(chatId: string, cwd: string): ChatBinding {
    const document = this.readDocument();
    const binding: ChatBinding = {
      cwd,
      updatedAt: new Date().toISOString(),
    };
    document.bindings[chatId] = binding;
    this.writeDocument(document);
    return binding;
  }

  getChatState(chatId: string): PersistedChatState | null {
    const document = this.readDocument();
    const raw = document.chatStates?.[chatId];
    if (!raw || typeof raw !== 'object') {
      return null;
    }

    const normalized = normalizePersistedChatState(raw);
    return normalized;
  }

  setChatState(chatId: string, input: PersistedChatStateInput): PersistedChatState {
    const document = this.readDocument();
    const chatStates = document.chatStates ?? {};
    const state = buildPersistedChatState(input, new Date().toISOString());
    chatStates[chatId] = state;
    document.chatStates = chatStates;
    this.writeDocument(document);
    return state;
  }

  setBindingAndChatState(
    chatId: string,
    cwd: string,
    input: PersistedChatStateInput,
  ): { binding: ChatBinding; chatState: PersistedChatState } {
    const document = this.readDocument();
    const nowIso = new Date().toISOString();
    const binding: ChatBinding = {
      cwd,
      updatedAt: nowIso,
    };
    const state = buildPersistedChatState(input, nowIso);
    document.bindings[chatId] = binding;
    const chatStates = document.chatStates ?? {};
    chatStates[chatId] = state;
    document.chatStates = chatStates;
    this.writeDocument(document);
    return { binding, chatState: state };
  }

  clearChatState(chatId: string): void {
    const document = this.readDocument();
    if (!document.chatStates || !(chatId in document.chatStates)) {
      return;
    }

    delete document.chatStates[chatId];
    this.writeDocument(document);
  }

  private readDocument(): ChatBindingsDocument {
    if (!existsSync(this.filePath)) {
      return {
        version: EMPTY_DOCUMENT.version,
        bindings: {},
        chatStates: {},
      };
    }

    const raw = readFileSync(this.filePath, 'utf8').trim();
    if (!raw) {
      return {
        version: EMPTY_DOCUMENT.version,
        bindings: {},
        chatStates: {},
      };
    }

    const parsed = JSON.parse(raw) as Partial<ChatBindingsDocument>;
    return {
      version: 1,
      bindings: parsed.bindings ?? {},
      chatStates: parsed.chatStates ?? {},
    };
  }

  private writeDocument(document: ChatBindingsDocument): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const serialized: ChatBindingsDocument = {
      version: 1,
      bindings: document.bindings,
      ...(document.chatStates && Object.keys(document.chatStates).length > 0
        ? { chatStates: document.chatStates }
        : {}),
    };
    const payload = `${JSON.stringify(serialized, null, 2)}\n`;
    const tempPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      writeFileSync(tempPath, payload, 'utf8');
      renameSync(tempPath, this.filePath);
    } catch (error) {
      try {
        if (existsSync(tempPath)) {
          unlinkSync(tempPath);
        }
      } catch {
        // Ignore temp file cleanup errors.
      }
      throw error;
    }
  }
}

function buildPersistedChatState(input: PersistedChatStateInput, updatedAt: string): PersistedChatState {
  return {
    ...(input.provider && VALID_PROVIDERS.has(input.provider) ? { provider: input.provider } : {}),
    ...(typeof input.modelOverride === 'string' && input.modelOverride.trim()
      ? { modelOverride: input.modelOverride.trim() }
      : {}),
    ...(typeof input.modeOverride === 'string' && input.modeOverride.trim()
      ? { modeOverride: input.modeOverride.trim() }
      : {}),
    ...(typeof input.thoughtLevelOverride === 'string' && input.thoughtLevelOverride.trim()
      ? { thoughtLevelOverride: input.thoughtLevelOverride.trim() }
      : {}),
    ...(typeof input.sessionId === 'string' && input.sessionId.trim()
      ? { sessionId: input.sessionId.trim() }
      : {}),
    ...(typeof input.lastActiveAt === 'number' && Number.isFinite(input.lastActiveAt)
      ? { lastActiveAt: input.lastActiveAt }
      : {}),
    updatedAt,
  };
}

function normalizePersistedChatState(raw: PersistedChatState): PersistedChatState | null {
  const provider = typeof raw.provider === 'string' && VALID_PROVIDERS.has(raw.provider)
    ? (raw.provider as AgentProvider)
    : undefined;
  const modelOverride = typeof raw.modelOverride === 'string' && raw.modelOverride.trim()
    ? raw.modelOverride.trim()
    : undefined;
  const modeOverride = typeof raw.modeOverride === 'string' && raw.modeOverride.trim()
    ? raw.modeOverride.trim()
    : undefined;
  const thoughtLevelOverride = typeof raw.thoughtLevelOverride === 'string' && raw.thoughtLevelOverride.trim()
    ? raw.thoughtLevelOverride.trim()
    : undefined;
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim()
    ? raw.sessionId.trim()
    : undefined;
  const lastActiveAt = typeof raw.lastActiveAt === 'number' && Number.isFinite(raw.lastActiveAt)
    ? raw.lastActiveAt
    : undefined;

  if (!provider && !modelOverride && !modeOverride && !thoughtLevelOverride && !sessionId && lastActiveAt === undefined) {
    return null;
  }

  return {
    ...(provider ? { provider } : {}),
    ...(modelOverride ? { modelOverride } : {}),
    ...(modeOverride ? { modeOverride } : {}),
    ...(thoughtLevelOverride ? { thoughtLevelOverride } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

export const chatBindingStore = new ChatBindingStore();
