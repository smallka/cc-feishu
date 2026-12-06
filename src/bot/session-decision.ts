export type SessionDecisionMode = 'continue' | 'new';

export type SessionDecisionReason =
  | 'explicit_continue'
  | 'explicit_new'
  | 'continue_unavailable'
  | 'retention_expired'
  | 'same_workday'
  | 'cross_workday'
  | 'first_message';

export interface SessionDecision {
  mode: SessionDecisionMode;
  reason: SessionDecisionReason;
}

interface DecideSessionOptions {
  previousAtMs?: number;
  currentAtMs: number;
  text: string;
  workdayCutoffHour?: number;
  allowImplicitContinue?: boolean;
  evaluateSessionIntent?: boolean;
}

const DEFAULT_WORKDAY_CUTOFF_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

const EXPLICIT_NEW_PATTERNS = [
  /^\/new\b/i,
  /^reset(?:\s+(?:session|chat))?[。.!！?？]*$/i,
  /^(?:请|帮我|麻烦)?新开(?:一个)?(?:会话|对话|话题|聊天)?[。.!！?？]*$/,
  /(?<!不要|别|不用|无需|不必)新开(?:一个)?(?:会话|对话|话题|聊天)/,
  /(?<!不要|别|不用|无需|不必)换个?(?:新)?话题/,
  /^(?:请|帮我|麻烦)?(?:重新开始|从头开始)(?:吧|一下)?(?:$|[，,。.!！?？:：\s])/,
  /(?<!不要|别|不用|无需|不必)(?:重新开始|从头开始)(?:一个)?(?:新)?(?:会话|对话|聊天)/,
  /(?<!不要|别|不用|无需|不必)重置(?:当前|这个)?(?:会话|对话)/,
  /(?:不要|别|不用)(?:接上文|沿用|延续|(?:接着|继续)(?:上文|上次|上个|之前|刚才|昨天|原来的?|这个|旧)?(?:会话|对话|话题|聊天|上下文)?了?(?:$|[，,。.!！?？\s]))/,
];

const EXPLICIT_CONTINUE_PATTERNS = [
  /^(?:请|帮我|麻烦)?(?:继续|接着)(?:$|[，,。.!！?？:：\s]|吧|一下|聊|做|写|看|改|查|处理|推进|分析|排查|刚才|上次|昨天|之前|前面|上面|这个|那个|上个|原|当前|任务|会话|对话)/,
  /(?:继续|接着)(?:刚才|上次|昨天|前面|上面|之前|上个|原)(?:那个|的|聊|做|处理|分析|任务|会话|对话)?/,
  /接上文/,
  /(?<!不要|别|不用|无需|不必)沿用(?:上次|上个|之前|原来|刚才|这个|旧)?/,
  /(?<!不要|别|不用|无需|不必)延续(?:上次|上个|之前|原来|刚才|这个|旧)?/,
  /按(?:刚才|上次|昨天|前面|上面|之前)/,
  /(?:刚才|上次|昨天|前面|上面|之前)(?:那个|的任务|的会话|的对话|的内容|的分析)/,
];

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

export function hasExplicitNewSessionIntent(text: string): boolean {
  const normalized = normalizeText(text);
  return EXPLICIT_NEW_PATTERNS.some(pattern => pattern.test(normalized));
}

export function hasExplicitContinueSessionIntent(text: string): boolean {
  const normalized = normalizeText(text);
  return EXPLICIT_CONTINUE_PATTERNS.some(pattern => pattern.test(normalized));
}

function getWorkdayKey(timestampMs: number, cutoffHour: number): string {
  const shifted = new Date(timestampMs - cutoffHour * HOUR_MS);
  const year = shifted.getFullYear();
  const month = String(shifted.getMonth() + 1).padStart(2, '0');
  const day = String(shifted.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isSameWorkday(previousAtMs: number, currentAtMs: number, cutoffHour = DEFAULT_WORKDAY_CUTOFF_HOUR): boolean {
  return getWorkdayKey(previousAtMs, cutoffHour) === getWorkdayKey(currentAtMs, cutoffHour);
}

export function decideSession(options: DecideSessionOptions): SessionDecision {
  const evaluateIntent = options.evaluateSessionIntent !== false;

  if (evaluateIntent && hasExplicitNewSessionIntent(options.text)) {
    return { mode: 'new', reason: 'explicit_new' };
  }

  if (
    options.previousAtMs !== undefined
    && options.allowImplicitContinue !== false
    && isSameWorkday(options.previousAtMs, options.currentAtMs, options.workdayCutoffHour)
  ) {
    return { mode: 'continue', reason: 'same_workday' };
  }

  if (evaluateIntent && hasExplicitContinueSessionIntent(options.text)) {
    return options.previousAtMs === undefined
      ? { mode: 'new', reason: 'continue_unavailable' }
      : { mode: 'continue', reason: 'explicit_continue' };
  }

  if (options.previousAtMs === undefined) {
    return { mode: 'new', reason: 'first_message' };
  }

  if (options.allowImplicitContinue === false) {
    return { mode: 'new', reason: 'retention_expired' };
  }

  return isSameWorkday(options.previousAtMs, options.currentAtMs, options.workdayCutoffHour)
    ? { mode: 'continue', reason: 'same_workday' }
    : { mode: 'new', reason: 'cross_workday' };
}

export function formatSessionDecisionNotice(decision: SessionDecision): string | null {
  switch (decision.reason) {
    case 'explicit_continue':
      return '检测到继续意图，沿用上一个会话。';
    case 'explicit_new':
      return '检测到新开意图，已新开会话。';
    case 'continue_unavailable':
      return '检测到继续意图，但当前没有可延续会话，已新开会话。';
    case 'retention_expired':
      return '已超过 agent 保留时长，未检测到继续意图，已新开会话。';
    case 'same_workday':
      return null;
    case 'cross_workday':
      return '已跨作息日，未检测到继续意图，已新开会话。';
    case 'first_message':
    default:
      return '已新开会话。';
  }
}
