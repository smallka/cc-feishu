import type { AgentProvider } from '../config';

const MENU_TTL_MS = 60_000;
const EXPIRED_NOTICE_WINDOW_MS = 5 * 60_000;

export type MenuAction =
  | { type: 'resume_session'; sessionId: string; cwd: string }
  | { type: 'create_cwd'; cwd: string }
  | { type: 'switch_cwd'; cwd: string }
  | { type: 'switch_provider'; provider: AgentProvider }
  | { type: 'switch_model'; modelId: string; modelName?: string }
  | { type: 'switch_mode'; modeId: string; modeName?: string }
  | { type: 'switch_thought_level'; level: string; levelName?: string };

export interface MenuItem {
  index: number;
  label: string;
  action: MenuAction;
}

export interface MenuContext {
  kind: 'resume' | 'agent' | 'cwd' | 'model' | 'mode' | 'thought_level';
  title: string;
  description?: string;
  items: MenuItem[];
  expiresAt: number;
}

export type MenuSelectionResult =
  | { kind: 'selected'; action: MenuAction }
  | { kind: 'cancelled' }
  | { kind: 'expired' }
  | { kind: 'invalid'; validChoices: number[] };

export function isMenuSelectionInput(input: string): boolean {
  return /^\d+$/.test(input);
}

export interface MenuContextStoreOptions {
  ttlMs?: number;
  expiredNoticeWindowMs?: number;
  now?: () => number;
}

export class MenuContextStore {
  private readonly contexts = new Map<string, MenuContext>();
  private readonly expiredMenus = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly expiredNoticeWindowMs: number;
  private readonly now: () => number;

  constructor(options: MenuContextStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? MENU_TTL_MS;
    this.expiredNoticeWindowMs = options.expiredNoticeWindowMs ?? EXPIRED_NOTICE_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  set(chatId: string, context: Omit<MenuContext, 'expiresAt'>): MenuContext {
    const currentNow = this.now();
    this.sweepExpired(currentNow);
    this.expiredMenus.delete(chatId);
    const menu: MenuContext = {
      ...context,
      expiresAt: currentNow + this.ttlMs,
    };
    this.contexts.set(chatId, menu);
    return menu;
  }

  hasPending(chatId: string): boolean {
    const currentNow = this.now();
    this.pruneChat(chatId, currentNow);
    return this.contexts.has(chatId) || this.expiredMenus.has(chatId);
  }

  get(chatId: string): MenuContext | null {
    const currentNow = this.now();
    this.pruneChat(chatId, currentNow);
    return this.contexts.get(chatId) ?? null;
  }

  clear(chatId: string): void {
    this.contexts.delete(chatId);
    this.expiredMenus.delete(chatId);
  }

  resolve(chatId: string, input: string): MenuSelectionResult | null {
    if (!isMenuSelectionInput(input)) {
      return null;
    }

    const currentNow = this.now();
    this.pruneChat(chatId, currentNow);

    const activeContext = this.contexts.get(chatId);
    if (!activeContext) {
      if (this.expiredMenus.has(chatId)) {
        this.expiredMenus.delete(chatId);
        return { kind: 'expired' };
      }
      return null;
    }

    if (input === '0') {
      this.contexts.delete(chatId);
      return { kind: 'cancelled' };
    }

    const index = Number.parseInt(input, 10);
    const item = activeContext.items.find(entry => entry.index === index);
    if (!item) {
      return {
        kind: 'invalid',
        validChoices: activeContext.items.map(entry => entry.index),
      };
    }

    this.contexts.delete(chatId);
    return {
      kind: 'selected',
      action: item.action,
    };
  }

  private pruneChat(chatId: string, currentNow: number): void {
    const context = this.contexts.get(chatId);
    if (context && context.expiresAt <= currentNow) {
      this.contexts.delete(chatId);
      const expiredNoticeUntil = context.expiresAt + this.expiredNoticeWindowMs;
      if (currentNow < expiredNoticeUntil) {
        this.expiredMenus.set(chatId, expiredNoticeUntil);
      } else {
        this.expiredMenus.delete(chatId);
      }
    }

    const expiredNoticeUntil = this.expiredMenus.get(chatId);
    if (expiredNoticeUntil !== undefined && expiredNoticeUntil <= currentNow) {
      this.expiredMenus.delete(chatId);
    }
  }

  private sweepExpired(currentNow: number): void {
    for (const chatId of Array.from(this.contexts.keys())) {
      this.pruneChat(chatId, currentNow);
    }
    for (const [chatId, expiredNoticeUntil] of this.expiredMenus.entries()) {
      if (expiredNoticeUntil <= currentNow) {
        this.expiredMenus.delete(chatId);
      }
    }
  }
}

export function renderMenu(context: MenuContext): string {
  const lines = [`**${context.title}**`];

  if (context.description) {
    lines.push(context.description);
    lines.push('');
  }

  for (const item of context.items) {
    lines.push(`**${item.index}.** ${item.label}`);
  }

  lines.push('');
  lines.push('**0.** 取消');
  lines.push('');
  lines.push('回复数字选择，60 秒后失效。');

  return lines.join('\n');
}

export default new MenuContextStore();
