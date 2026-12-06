import { existsSync, mkdirSync } from 'fs';

import type { SessionTarget } from '../agent/session-history';
import { AGENT_PROVIDERS, getProviderCapabilities } from '../agent/provider-capabilities';
import type { ActivityEvent } from '../agent/types';
import config, { type AgentProvider } from '../config';
import messageService from '../services/message.service';
import logger from '../utils/logger';
import { chatManager } from './chat-manager';
import { chatBindingStore } from './chat-binding-store';
import {
  isSingleSegmentRelativePath,
  isValidWindowsDirectoryName,
} from './directory-name';
import menuContext, { renderMenu, type MenuAction, type MenuContext } from './menu-context';
import {
  isDirectoryAvailable,
  resolveWorkPath,
  resolveWorkPathCandidate,
} from './work-directory';

export interface CommandRouteTask {
  evaluateSessionIntent?: boolean;
  controlGeneration?: number;
  text: string;
  messageType: string;
  imagePaths?: string[];
  message: {
    message_id: string;
    chat_id: string;
  };
}

export type SessionSwitchRunner = <T>(
  chatId: string,
  fn: (prepareSwitch: () => Promise<number>) => Promise<T>,
) => Promise<T>;

export interface CommandRouteOptions {
  getActiveTaskStatus: (chatId: string) => string | null;
  runSessionSwitch?: SessionSwitchRunner;
  onActivity?: (event?: ActivityEvent) => void;
}

export type CommandRouteResult =
  | { kind: 'command' }
  | { kind: 'agent_message' };

const MESSAGE_IDLE_TIMEOUT_MS = 300000;

const BOT_CONTROL_COMMANDS: ReadonlySet<string> = new Set([
  '/help',
  '/new',
  '/stop',
  '/stat',
  '/agent',
  '/cd',
  '/debug',
  '/resume',
  '/model',
  '/mode',
  '/think',
  '/effort',
]);

export function isPassthroughAgentSlashCommand(chatId: string, text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) {
    return false;
  }

  const commandToken = trimmed.split(/\s+/, 1)[0].toLowerCase();
  if (BOT_CONTROL_COMMANDS.has(commandToken)) {
    return false;
  }

  return chatManager.canPassthroughSlashCommand(chatId, commandToken.slice(1));
}

function getHelpText(chatId: string): string {
  const lines = [
    '可用命令:',
    '/help - 显示帮助',
    '/new - 重置会话',
    '/stop - 打断当前任务',
    '/stat - 查看会话状态',
    '/agent - 选择 agent（支持数字选择）',
    '/cd - 列出最近的工作目录（支持数字选择）',
    '/cd <路径> - 绑定或修改当前群的工作目录，/cd . 绑定到根目录',
    '/debug - 查看调试信息',
  ];

  if (chatManager.supportsModelSelection(chatId)) {
    lines.push('/model - 选择模型（支持数字选择）');
    lines.push('/model <modelId> - 切换到指定模型');
  }

  if (chatManager.supportsThoughtLevel(chatId)) {
    lines.push('/think - 切换思考强度（别名 /effort，支持数字选择）');
    lines.push('/think <level> - 切换到指定思考强度（如 low/medium/high/xhigh）');
  }

  if (chatManager.supportsModeSelection(chatId)) {
    lines.push('/mode - 切换执行模式（支持数字选择）');
    lines.push('/mode <modeId> - 切换到指定模式（default/accept-edits/plan）');
  }

  if (chatManager.supportsSessionResume(chatId)) {
    lines.push('/resume - 列出可恢复的 sessions（支持数字选择）');
    lines.push('/resume <编号|session_id> - 恢复指定 session');
  } else {
    lines.push('/resume - 当前 agent 暂不支持');
  }

  if (chatManager.supportsNativeSlashCommands(chatId)) {
    const commands = chatManager.getNativeSlashCommands(chatId);
    if (commands.length > 0) {
      const preview = commands.slice(0, 8).map((item) => `/${item.name}`).join('、');
      const suffix = commands.length > 8 ? ` 等共 ${commands.length} 个` : '';
      lines.push(`原生命令透传: ${preview}${suffix}`);
    }
  }

  return lines.join('\n');
}

export function getInvalidBindingText(cwd: string): string {
  return `当前群绑定目录不存在: ${cwd}\n请重新使用 /cd <路径> 绑定。`;
}

export function formatDuration(seconds: number): string {
  const wholeSeconds = Math.max(0, Math.floor(seconds));
  if (wholeSeconds < 60) {
    return `${wholeSeconds}秒`;
  }
  if (wholeSeconds < 3600) {
    const minutes = Math.floor(wholeSeconds / 60);
    const secs = wholeSeconds % 60;
    return `${minutes}分${secs}秒`;
  }
  if (wholeSeconds < 86400) {
    const hours = Math.floor(wholeSeconds / 3600);
    const minutes = Math.floor((wholeSeconds % 3600) / 60);
    return `${hours}小时${minutes}分`;
  }
  const days = Math.floor(wholeSeconds / 86400);
  const hours = Math.floor((wholeSeconds % 86400) / 3600);
  return `${days}天${hours}小时`;
}

function formatSessionMenuLabel(session: { sessionId: string; mtimeMs: number; firstMessage?: string; cwd: string }, currentCwd: string): string {
  const shortId = session.sessionId.length > 8 ? `${session.sessionId.slice(0, 8)}...` : session.sessionId;
  const age = formatDuration((Date.now() - session.mtimeMs) / 1000);
  const summary = session.firstMessage || '无摘要';
  const cwdSuffix = session.cwd === currentCwd ? '' : ` · ${session.cwd}`;
  return `\`${shortId}\`  ${age}前${cwdSuffix}\n摘要 ${summary}`;
}

function formatDirectoryMenuLabel(directory: { cwd: string; mtimeMs: number }, currentCwd: string): string {
  const age = formatDuration((Date.now() - directory.mtimeMs) / 1000);
  const currentSuffix = directory.cwd === currentCwd ? '（当前）' : '';
  return `\`${directory.cwd}\`${currentSuffix}\n最近 session: ${age}前`;
}

async function buildCwdMenu(chatId: string): Promise<MenuContext | null> {
  const directories = await chatManager.getRecentDirectories(chatId, 9);
  if (directories.length === 0) {
    return null;
  }

  const currentCwd = chatManager.getCurrentCwd(chatId);
  return {
    kind: 'cwd',
    title: `切换目录（最近 ${directories.length} 个）`,
    description: `当前工作目录: \`${currentCwd}\`\n按最近 session 去重排序。`,
    items: directories.map((directory, index) => ({
      index: index + 1,
      label: formatDirectoryMenuLabel(directory, currentCwd),
      action: { type: 'switch_cwd', cwd: directory.cwd },
    })),
    expiresAt: Date.now(),
  };
}

function buildCreateCwdMenu(input: string, target: string): Omit<MenuContext, 'expiresAt'> {
  return {
    kind: 'cwd',
    title: '创建工作目录？',
    description: `目录不存在: \`${input}\`\n目标路径: \`${target}\``,
    items: [
      {
        index: 1,
        label: '创建并切换到该目录',
        action: { type: 'create_cwd', cwd: target },
      },
    ],
  };
}

async function buildResumeMenu(chatId: string): Promise<{ menu: MenuContext | null; emptyText: string }> {
  const currentCwd = chatManager.getCurrentCwd(chatId);
  const { sessions, total } = await chatManager.getSessionSnapshot(chatId, 9);
  if (sessions.length === 0) {
    return {
      menu: null,
      emptyText: `工作目录: \`${currentCwd}\`\n\n暂无 session 记录`,
    };
  }

  const descriptionLines = [`工作目录: \`${currentCwd}\``];
  if (currentCwd === config.agent.workRoot) {
    descriptionLines.push('当前为默认目录，已显示所有目录最近会话。');
  }
  if (total > sessions.length) {
    descriptionLines.push(`仅显示最近 ${sessions.length} 个会话；更多会话请使用 /resume <session_id>。`);
  }

  return {
    menu: {
      kind: 'resume',
      title: `恢复会话（最近 ${sessions.length} 条）`,
      description: descriptionLines.join('\n'),
      items: sessions.map((session, index) => ({
        index: index + 1,
        label: formatSessionMenuLabel(session, currentCwd),
        action: { type: 'resume_session', sessionId: session.sessionId, cwd: session.cwd },
      })),
      expiresAt: Date.now(),
    },
    emptyText: '',
  };
}

async function buildModelMenu(chatId: string): Promise<MenuContext | null> {
  const currentProvider = chatManager.getProvider(chatId);
  const displayName = getProviderCapabilities(currentProvider).displayName;
  const currentModel = chatManager.getCurrentModel(chatId);
  const currentFamily = chatManager.getCurrentModelFamily(chatId);
  const currentThoughtLevel = chatManager.getCurrentThoughtLevel(chatId);

  const modelFamilies = await chatManager.getModelFamilyOptions(chatId);
  if (modelFamilies.length > 0) {
    const descriptionLines = [`当前 agent: ${displayName}`];
    if (currentModel) {
      descriptionLines.push(`当前模型: \`${currentModel}\``);
    }
    if (currentThoughtLevel) {
      descriptionLines.push(`当前思考强度: \`${currentThoughtLevel}\``);
    }
    descriptionLines.push('可使用 /think（或 /effort）调整思考强度，或 /model <modelId> 精确指定。');

    return {
      kind: 'model',
      title: `选择模型（共 ${modelFamilies.length} 个）`,
      description: descriptionLines.join('\n'),
      items: modelFamilies.map((family, index) => {
        const isCurrent = family.value === currentFamily
          || family.value === currentModel
          || Boolean(currentModel && currentModel.startsWith(`${family.value}-`));
        const currentSuffix = isCurrent ? '（当前）' : '';
        const label = family.name && family.name !== family.value
          ? `${family.name}${currentSuffix}（\`${family.value}\`）`
          : `\`${family.value}\`${currentSuffix}`;

        return {
          index: index + 1,
          label,
          action: { type: 'switch_model', modelId: family.value, modelName: family.name },
        };
      }),
      expiresAt: Date.now(),
    };
  }

  const models = await chatManager.getAvailableModels(chatId);
  if (models.length === 0) {
    return null;
  }

  const descriptionLines = [`当前 agent: ${displayName}`];
  if (currentModel) {
    descriptionLines.push(`当前模型: \`${currentModel}\``);
  }
  descriptionLines.push('也可直接使用 /model <modelId> 精确切换。');

  return {
    kind: 'model',
    title: `选择模型（共 ${models.length} 个）`,
    description: descriptionLines.join('\n'),
    items: models.map((model, index) => {
      const currentSuffix = model.modelId === currentModel ? '（当前）' : '';
      const label = model.name && model.name !== model.modelId
        ? `${model.name}${currentSuffix}（\`${model.modelId}\`）`
        : `\`${model.modelId}\`${currentSuffix}`;

      return {
        index: index + 1,
        label,
        action: { type: 'switch_model', modelId: model.modelId, modelName: model.name },
      };
    }),
    expiresAt: Date.now(),
  };
}

async function buildModeMenu(chatId: string): Promise<MenuContext | null> {
  const modes = await chatManager.getAvailableModes(chatId);
  if (modes.length === 0) {
    return null;
  }

  const currentProvider = chatManager.getProvider(chatId);
  const displayName = getProviderCapabilities(currentProvider).displayName;
  const currentMode = chatManager.getCurrentMode(chatId);
  const descriptionLines = [`当前 agent: ${displayName}`];
  if (currentMode) {
    descriptionLines.push(`当前模式: \`${currentMode}\``);
  }
  descriptionLines.push('也可直接使用 /mode <modeId> 切换。');

  return {
    kind: 'mode',
    title: '选择执行模式',
    description: descriptionLines.join('\n'),
    items: modes.map((mode, index) => {
      const currentSuffix = mode.modeId === currentMode ? '（当前）' : '';
      const header = mode.name && mode.name !== mode.modeId
        ? `${mode.name}${currentSuffix}（\`${mode.modeId}\`）`
        : `\`${mode.modeId}\`${currentSuffix}`;
      const label = mode.description ? `${header}\n${mode.description}` : header;

      return {
        index: index + 1,
        label,
        action: { type: 'switch_mode', modeId: mode.modeId, modeName: mode.name },
      };
    }),
    expiresAt: Date.now(),
  };
}

async function buildThoughtLevelMenu(chatId: string): Promise<MenuContext | null> {
  const levels = await chatManager.getAvailableThoughtLevels(chatId);
  if (levels.length === 0) {
    return null;
  }

  const currentProvider = chatManager.getProvider(chatId);
  const displayName = getProviderCapabilities(currentProvider).displayName;
  const currentModel = chatManager.getCurrentModel(chatId);
  const currentLevel = chatManager.getCurrentThoughtLevel(chatId);
  const descriptionLines = [`当前 agent: ${displayName}`];
  if (currentModel) {
    descriptionLines.push(`当前模型: \`${currentModel}\``);
  }
  if (currentLevel) {
    descriptionLines.push(`当前思考强度: \`${currentLevel}\``);
  }
  descriptionLines.push('也可直接使用 /think <level> 或 /effort <level> 切换。');

  return {
    kind: 'thought_level',
    title: '选择思考强度',
    description: descriptionLines.join('\n'),
    items: levels.map((item, index) => {
      const currentSuffix = item.value === currentLevel ? '（当前）' : '';
      const label = item.name && item.name.toLowerCase() !== item.value.toLowerCase()
        ? `${item.name}${currentSuffix}（\`${item.value}\`）`
        : `\`${item.value}\`${currentSuffix}`;

      return {
        index: index + 1,
        label,
        action: { type: 'switch_thought_level', level: item.value, levelName: item.name },
      };
    }),
    expiresAt: Date.now(),
  };
}

function getConfiguredProviderModel(provider: AgentProvider): string | null {
  switch (provider) {
    case 'claude':
      return config.claude.model;
    case 'codex':
      return config.codex.model ?? null;
    case 'agy':
      return config.agy.model ?? null;
  }
}

function buildAgentMenu(chatId: string): MenuContext {
  const currentProvider = chatManager.getProvider(chatId);
  const currentCapabilities = getProviderCapabilities(currentProvider);
  const currentModel = chatManager.getCurrentModel(chatId) ?? getConfiguredProviderModel(currentProvider);
  const currentLabel = currentModel
    ? `当前 agent: ${currentCapabilities.displayName}（模型: ${currentModel}）`
    : `当前 agent: ${currentCapabilities.displayName}`;

  return {
    kind: 'agent',
    title: '选择 Agent',
    description: currentLabel,
    items: AGENT_PROVIDERS.map((provider, index) => {
      const capabilities = getProviderCapabilities(provider);
      const model = provider === currentProvider
        ? (chatManager.getCurrentModel(chatId) ?? getConfiguredProviderModel(provider))
        : getConfiguredProviderModel(provider);
      const suffix = provider === currentProvider
        ? (model ? `（当前，模型: ${model}）` : '（当前）')
        : model
          ? `（模型: ${model}）`
          : '';

      return {
        index: index + 1,
        label: `${capabilities.displayName}${suffix}`,
        action: { type: 'switch_provider', provider },
      };
    }),
    expiresAt: Date.now(),
  };
}

function formatProviderSwitchMessage(
  chatId: string,
  provider: AgentProvider,
  result: { changed: boolean; cwd: string },
  resumeSupported: boolean,
  droppedCount = 0,
): string {
  const lines = result.changed
    ? [
      `已切换 agent: ${provider}`,
      `工作目录: ${result.cwd}`,
      '当前会话已重置。',
    ]
    : [
      `当前已是 agent: ${provider}`,
      `工作目录: ${result.cwd}`,
    ];

  if (droppedCount > 0) {
    lines.push(`已清空 ${droppedCount} 条排队消息。`);
  }

  const model = result.changed
    ? getConfiguredProviderModel(provider)
    : (chatManager.getCurrentModel(chatId) ?? getConfiguredProviderModel(provider));
  if (model) {
    lines.splice(1, 0, `模型: ${model}`);
  }

  if (!resumeSupported) {
    lines.push('该 agent 暂不支持 /resume。');
  }

  return lines.join('\n');
}

async function applyModelSwitch(chatId: string, modelId: string): Promise<void> {
  try {
    const result = await chatManager.switchModel(chatId, modelId);
    const lines = [
      result.changed ? `已切换模型: ${result.modelId}` : `当前已是模型: ${result.modelId}`,
      result.appliedImmediately ? '已立即在当前会话生效。' : '将在下次发送消息创建会话时生效。',
    ];
    await messageService.sendTextMessage(chatId, lines.join('\n'));
  } catch (error: any) {
    await messageService.sendTextMessage(chatId, `切换模型失败: ${error?.message ?? String(error)}`);
  }
}

async function applyModeSwitch(chatId: string, modeId: string): Promise<void> {
  try {
    const result = await chatManager.switchMode(chatId, modeId);
    const lines = [
      result.changed ? `已切换执行模式: ${result.modeId}` : `当前已是执行模式: ${result.modeId}`,
      result.appliedImmediately ? '已立即在当前会话生效。' : '将在下次发送消息创建会话时生效。',
    ];
    await messageService.sendTextMessage(chatId, lines.join('\n'));
  } catch (error: any) {
    await messageService.sendTextMessage(chatId, `切换执行模式失败: ${error?.message ?? String(error)}`);
  }
}

async function applyThoughtLevelSwitch(chatId: string, level: string): Promise<void> {
  try {
    const result = await chatManager.switchThoughtLevel(chatId, level);
    const lines = [
      result.changed ? `已切换思考强度: ${result.level}` : `当前已是思考强度: ${result.level}`,
      result.appliedImmediately ? '已立即在当前会话生效。' : '将在下次发送消息创建会话时生效。',
    ];
    await messageService.sendTextMessage(chatId, lines.join('\n'));
  } catch (error: any) {
    await messageService.sendTextMessage(chatId, `切换思考强度失败: ${error?.message ?? String(error)}`);
  }
}

async function executeWithSessionSwitch<T>(
  chatId: string,
  options: CommandRouteOptions,
  fn: (prepareSwitch: () => Promise<number>) => Promise<T>,
): Promise<T> {
  if (options.runSessionSwitch) {
    return options.runSessionSwitch(chatId, fn);
  }

  return fn(async () => 0);
}

async function executeMenuAction(chatId: string, action: MenuAction, options: CommandRouteOptions): Promise<void> {
  if (action.type === 'resume_session') {
    const startControlGeneration = chatManager.getControlGeneration(chatId);
    const result = await resumeSessionTarget(chatId, {
      sessionId: action.sessionId,
      cwd: action.cwd,
    }, options, startControlGeneration);
    await messageService.sendTextMessage(chatId, result);
    return;
  }

  if (action.type === 'create_cwd') {
    try {
      mkdirSync(action.cwd, { recursive: true });
    } catch (error: any) {
      await messageService.sendTextMessage(chatId, `创建目录失败: ${action.cwd}\n${error.message}`);
      return;
    }

    if (!isDirectoryAvailable(action.cwd)) {
      await messageService.sendTextMessage(chatId, `创建目录失败: ${action.cwd}`);
      return;
    }

    await switchCwd(chatId, action.cwd, options);
    return;
  }

  if (action.type === 'switch_cwd') {
    if (!isDirectoryAvailable(action.cwd)) {
      await messageService.sendTextMessage(chatId, getInvalidBindingText(action.cwd));
      return;
    }

    await switchCwd(chatId, action.cwd, options);
    return;
  }

  if (action.type === 'switch_model') {
    await applyModelSwitch(chatId, action.modelId);
    return;
  }

  if (action.type === 'switch_mode') {
    await applyModeSwitch(chatId, action.modeId);
    return;
  }

  if (action.type === 'switch_thought_level') {
    await applyThoughtLevelSwitch(chatId, action.level);
    return;
  }

  const { result, droppedCount } = chatManager.getProvider(chatId) === action.provider
    ? { result: await chatManager.switchProvider(chatId, action.provider), droppedCount: 0 }
    : await executeWithSessionSwitch(chatId, options, async (prepareSwitch) => {
      const cleared = await prepareSwitch();
      const switched = await chatManager.switchProvider(chatId, action.provider);
      return { result: switched, droppedCount: cleared };
    });
  await messageService.sendTextMessage(
    chatId,
    formatProviderSwitchMessage(
      chatId,
      action.provider,
      result,
      chatManager.supportsSessionResume(chatId),
      droppedCount,
    ),
  );
}

async function switchCwd(chatId: string, cwd: string, options: CommandRouteOptions): Promise<void> {
  let droppedCount = 0;
  if (chatManager.getCurrentCwd(chatId) === cwd) {
    await chatManager.switchCwd(chatId, cwd);
  } else {
    droppedCount = await executeWithSessionSwitch(chatId, options, async (prepareSwitch) => {
      const cleared = await prepareSwitch();
      await chatManager.switchCwd(chatId, cwd);
      return cleared;
    });
  }

  const droppedNotice = droppedCount > 0 ? `\n已清空 ${droppedCount} 条排队消息。` : '';
  if (chatManager.supportsSessionResume(chatId)) {
    try {
      const sessionsMarkdown = await chatManager.listSessions(chatId);
      const payload = droppedCount > 0
        ? `已清空 ${droppedCount} 条排队消息。\n\n${sessionsMarkdown}`
        : sessionsMarkdown;
      await messageService.sendCardMessage(chatId, payload);
    } catch (error: any) {
      await messageService.sendTextMessage(
        chatId,
        `已切换工作目录: ${cwd}${droppedNotice}\n获取历史会话失败: ${error?.message ?? String(error)}`,
      );
    }
  } else {
    await messageService.sendTextMessage(chatId, `已切换工作目录: ${cwd}${droppedNotice}`);
  }
}

function formatValidChoices(validChoices: number[]): string {
  if (validChoices.length > 9) {
    return `${validChoices[0]}~${validChoices[validChoices.length - 1]}`;
  }
  return validChoices.join('、');
}

async function handleMenuSelection(chatId: string, text: string, options: CommandRouteOptions): Promise<boolean> {
  const resolved = menuContext.resolve(chatId, text);
  if (!resolved) {
    return false;
  }

  switch (resolved.kind) {
    case 'selected':
      await executeMenuAction(chatId, resolved.action, options);
      return true;
    case 'cancelled':
      await messageService.sendTextMessage(chatId, '已取消当前选择。');
      return true;
    case 'expired':
      await messageService.sendTextMessage(chatId, '上一个菜单已过期，请重新输入命令。');
      return true;
    case 'invalid': {
      const validChoices = formatValidChoices(resolved.validChoices);
      await messageService.sendTextMessage(chatId, `无效编号，请回复 ${validChoices} 或 0。`);
      return true;
    }
    default:
      return false;
  }
}

async function sendMenu(chatId: string, context: Omit<MenuContext, 'expiresAt'>): Promise<void> {
  const activeMenu = menuContext.set(chatId, context);
  await messageService.sendCardMessage(chatId, renderMenu(activeMenu));
}

async function resumeSessionTarget(
  chatId: string,
  target: SessionTarget,
  options: CommandRouteOptions,
  expectedControlGeneration?: number,
): Promise<string> {
  if (
    expectedControlGeneration !== undefined
    && chatManager.getControlGeneration(chatId) !== expectedControlGeneration
  ) {
    return '会话已切换，本次恢复已取消。';
  }

  if (!isDirectoryAvailable(target.cwd)) {
    return getInvalidBindingText(target.cwd);
  }

  return executeWithSessionSwitch(chatId, options, async (prepareSwitch) => (
    chatManager.resumeSession(chatId, target.sessionId, {
      expectedCwd: target.cwd,
      expectedControlGeneration,
      beforeCommit: prepareSwitch,
    })
  ));
}

export function getInvalidStoredBinding(chatId: string): { cwd: string; updatedAt: string } | null {
  const binding = chatBindingStore.get(chatId);
  if (!binding) {
    return null;
  }

  return isDirectoryAvailable(binding.cwd) ? null : binding;
}

export function clearMenuSelection(chatId: string): void {
  menuContext.clear(chatId);
}

export async function handleMessageCommand(
  task: CommandRouteTask,
  options: CommandRouteOptions,
): Promise<CommandRouteResult> {
  const { text, message } = task;
  const chatId = message.chat_id;
  const invalidBinding = getInvalidStoredBinding(chatId);

  if (text.startsWith('/')) {
    clearMenuSelection(chatId);
  }

  if (text === '/help') {
    await messageService.sendTextMessage(chatId, getHelpText(chatId));
    return { kind: 'command' };
  }

  if (text === '/stat') {
    if (invalidBinding) {
      await messageService.sendTextMessage(chatId, getInvalidBindingText(invalidBinding.cwd));
      return { kind: 'command' };
    }

    const activeTaskStatus = options.getActiveTaskStatus(chatId);
    const info = activeTaskStatus
      ? `${chatManager.getSessionInfo(chatId)}${activeTaskStatus}`
      : chatManager.getSessionInfo(chatId);
    await messageService.sendTextMessage(chatId, info);
    return { kind: 'command' };
  }

  if (text === '/agent') {
    await sendMenu(chatId, buildAgentMenu(chatId));
    return { kind: 'command' };
  }

  if (text === '/model') {
    if (!chatManager.supportsModelSelection(chatId)) {
      const provider = chatManager.getProvider(chatId);
      await messageService.sendTextMessage(
        chatId,
        `当前 provider (${provider}) 暂不支持 /model 动态切换模型。`,
      );
      return { kind: 'command' };
    }

    if (invalidBinding) {
      await messageService.sendTextMessage(chatId, getInvalidBindingText(invalidBinding.cwd));
      return { kind: 'command' };
    }

    try {
      const menu = await buildModelMenu(chatId);
      if (!menu) {
        await messageService.sendTextMessage(
          chatId,
          '暂无可选模型列表。\n你也可以直接使用 /model <modelId> 预设模型。',
        );
        return { kind: 'command' };
      }

      await sendMenu(chatId, menu);
    } catch (error: any) {
      await messageService.sendTextMessage(
        chatId,
        `获取可用模型列表失败: ${error?.message ?? String(error)}\n你也可以直接使用 /model <modelId> 预设模型。`,
      );
    }
    return { kind: 'command' };
  }

  if (text.startsWith('/model ')) {
    if (!chatManager.supportsModelSelection(chatId)) {
      const provider = chatManager.getProvider(chatId);
      await messageService.sendTextMessage(
        chatId,
        `当前 provider (${provider}) 暂不支持 /model 动态切换模型。`,
      );
      return { kind: 'command' };
    }

    const input = text.slice(7).trim();
    if (!input) {
      await messageService.sendTextMessage(chatId, '用法: /model 或 /model <modelId>');
      return { kind: 'command' };
    }

    await applyModelSwitch(chatId, input);
    return { kind: 'command' };
  }

  if (text === '/mode') {
    if (!chatManager.supportsModeSelection(chatId)) {
      const provider = chatManager.getProvider(chatId);
      await messageService.sendTextMessage(
        chatId,
        `当前 provider (${provider}) 暂不支持 /mode 切换执行模式。`,
      );
      return { kind: 'command' };
    }

    try {
      const menu = await buildModeMenu(chatId);
      if (!menu) {
        await messageService.sendTextMessage(chatId, '暂无可选执行模式。');
        return { kind: 'command' };
      }

      await sendMenu(chatId, menu);
    } catch (error: any) {
      await messageService.sendTextMessage(chatId, `获取执行模式列表失败: ${error?.message ?? String(error)}`);
    }
    return { kind: 'command' };
  }

  if (text.startsWith('/mode ')) {
    if (!chatManager.supportsModeSelection(chatId)) {
      const provider = chatManager.getProvider(chatId);
      await messageService.sendTextMessage(
        chatId,
        `当前 provider (${provider}) 暂不支持 /mode 切换执行模式。`,
      );
      return { kind: 'command' };
    }

    const input = text.slice(6).trim();
    if (!input) {
      await messageService.sendTextMessage(chatId, '用法: /mode 或 /mode <default|accept-edits|plan>');
      return { kind: 'command' };
    }

    await applyModeSwitch(chatId, input);
    return { kind: 'command' };
  }

  if (text === '/think' || text === '/effort') {
    if (!chatManager.supportsThoughtLevel(chatId)) {
      const provider = chatManager.getProvider(chatId);
      await messageService.sendTextMessage(
        chatId,
        `当前 provider (${provider}) 暂不支持 /think（/effort）切换思考强度。`,
      );
      return { kind: 'command' };
    }

    try {
      const menu = await buildThoughtLevelMenu(chatId);
      if (!menu) {
        await messageService.sendTextMessage(chatId, '当前模型暂无可选思考强度。');
        return { kind: 'command' };
      }

      await sendMenu(chatId, menu);
    } catch (error: any) {
      await messageService.sendTextMessage(chatId, `获取思考强度列表失败: ${error?.message ?? String(error)}`);
    }
    return { kind: 'command' };
  }

  if (text.startsWith('/think ') || text.startsWith('/effort ')) {
    if (!chatManager.supportsThoughtLevel(chatId)) {
      const provider = chatManager.getProvider(chatId);
      await messageService.sendTextMessage(
        chatId,
        `当前 provider (${provider}) 暂不支持 /think（/effort）切换思考强度。`,
      );
      return { kind: 'command' };
    }

    const input = text.slice(text.indexOf(' ') + 1).trim();
    if (!input) {
      await messageService.sendTextMessage(chatId, '用法: /think 或 /think <low|medium|high|xhigh>');
      return { kind: 'command' };
    }

    await applyThoughtLevelSwitch(chatId, input);
    return { kind: 'command' };
  }

  if (text === '/debug') {
    const info = chatManager.getDebugInfo();
    await messageService.sendCardMessage(chatId, info);
    return { kind: 'command' };
  }

  if (text === '/cd') {
    try {
      const menu = await buildCwdMenu(chatId);
      if (!menu) {
        await messageService.sendTextMessage(chatId, '暂无 session 目录记录。\n用法: /cd <路径>\n使用 /cd . 切换到根目录');
        return { kind: 'command' };
      }

      await sendMenu(chatId, menu);
    } catch (error: any) {
      await messageService.sendTextMessage(
        chatId,
        `获取最近目录失败: ${error?.message ?? String(error)}\n你也可以直接使用 /cd <路径> 手动切换目录。`,
      );
    }
    return { kind: 'command' };
  }

  if (text.startsWith('/cd ')) {
    const input = text.slice(4).trim();
    const target = input === '.' ? config.agent.workRoot : resolveWorkPath(input);
    if (!target) {
      if (isSingleSegmentRelativePath(input)) {
        if (!isValidWindowsDirectoryName(input)) {
          await messageService.sendTextMessage(chatId, `目录名不合法: ${input}`);
          return { kind: 'command' };
        }

        const candidate = resolveWorkPathCandidate(input);
        if (!existsSync(candidate)) {
          await sendMenu(chatId, buildCreateCwdMenu(input, candidate));
          return { kind: 'command' };
        }
      }

      await messageService.sendTextMessage(chatId, `目录不存在: ${input}`);
      return { kind: 'command' };
    }

    await switchCwd(chatId, target, options);
    return { kind: 'command' };
  }

  if (text === '/resume') {
    if (invalidBinding) {
      await messageService.sendTextMessage(chatId, getInvalidBindingText(invalidBinding.cwd));
      return { kind: 'command' };
    }

    if (!chatManager.supportsSessionResume(chatId)) {
      await messageService.sendTextMessage(chatId, await chatManager.listSessions(chatId));
      return { kind: 'command' };
    }

    try {
      const { menu, emptyText } = await buildResumeMenu(chatId);
      if (!menu) {
        await messageService.sendCardMessage(chatId, emptyText);
        return { kind: 'command' };
      }

      await sendMenu(chatId, menu);
    } catch (error: any) {
      await messageService.sendTextMessage(chatId, `获取会话列表失败: ${error?.message ?? String(error)}`);
    }
    return { kind: 'command' };
  }

  if (text.startsWith('/resume ')) {
    if (invalidBinding) {
      await messageService.sendTextMessage(chatId, getInvalidBindingText(invalidBinding.cwd));
      return { kind: 'command' };
    }

    if (!chatManager.supportsSessionResume(chatId)) {
      await messageService.sendTextMessage(chatId, await chatManager.listSessions(chatId));
      return { kind: 'command' };
    }

    const input = text.slice(8).trim();
    if (!input) {
      try {
        await messageService.sendCardMessage(chatId, await chatManager.listSessions(chatId));
      } catch (error: any) {
        await messageService.sendTextMessage(chatId, `获取会话列表失败: ${error?.message ?? String(error)}`);
      }
      return { kind: 'command' };
    }

    const startControlGeneration = chatManager.getControlGeneration(chatId);
    try {
      if (/^\d+$/.test(input)) {
        const index = Number(input);
        if (index < 1) {
          await messageService.sendTextMessage(chatId, '编号必须大于 0。');
          return { kind: 'command' };
        }

        const { sessions, total } = await chatManager.getSessionSnapshot(chatId, Number.MAX_SAFE_INTEGER);
        if (chatManager.getControlGeneration(chatId) !== startControlGeneration) {
          await messageService.sendTextMessage(chatId, '会话已切换，本次恢复已取消。');
          return { kind: 'command' };
        }
        if (index > sessions.length) {
          await messageService.sendTextMessage(
            chatId,
            `编号超出范围（共 ${total} 个 session）。\n使用 /resume 查看可用的 sessions。`,
          );
          return { kind: 'command' };
        }

        const target = sessions[index - 1];
        const result = await resumeSessionTarget(chatId, {
          sessionId: target.sessionId,
          cwd: target.cwd,
        }, options, startControlGeneration);
        await messageService.sendTextMessage(chatId, result);
        return { kind: 'command' };
      }

      const target = await chatManager.resolveResumeTargetBySessionId(chatId, input);
      if (chatManager.getControlGeneration(chatId) !== startControlGeneration) {
        await messageService.sendTextMessage(chatId, '会话已切换，本次恢复已取消。');
        return { kind: 'command' };
      }
      if (!target) {
        await messageService.sendTextMessage(chatId, `会话不存在: ${input}\n使用 /resume 查看可用的 sessions`);
        return { kind: 'command' };
      }

      const result = await resumeSessionTarget(chatId, target, options, startControlGeneration);
      await messageService.sendTextMessage(chatId, result);
    } catch (error: any) {
      if (chatManager.getControlGeneration(chatId) !== startControlGeneration) {
        await messageService.sendTextMessage(chatId, '会话已切换，本次恢复已取消。');
        return { kind: 'command' };
      }
      await messageService.sendTextMessage(chatId, `恢复会话失败: ${error?.message ?? String(error)}`);
    }
    return { kind: 'command' };
  }

  if (task.messageType === 'text' && await handleMenuSelection(chatId, text, options)) {
    return { kind: 'command' };
  }

  if (text.startsWith('/') && !isPassthroughAgentSlashCommand(chatId, text)) {
    await messageService.sendTextMessage(chatId, `未知命令: ${text.split(' ')[0]}\n输入 /help 查看可用命令。`);
    return { kind: 'command' };
  }

  clearMenuSelection(chatId);

  if (
    task.controlGeneration !== undefined
    && chatManager.getControlGeneration(chatId) !== task.controlGeneration
  ) {
    logger.debug('Dropping stale queued agent task before typing reaction', {
      messageId: message.message_id,
      chatId,
      expectedControlGen: task.controlGeneration,
      currentControlGen: chatManager.getControlGeneration(chatId),
    });
    return { kind: 'agent_message' };
  }

  const reactionId = await messageService.addReaction(message.message_id, 'Typing');
  try {
    if (
      task.controlGeneration !== undefined
      && chatManager.getControlGeneration(chatId) !== task.controlGeneration
    ) {
      logger.debug('Dropping stale queued agent task after typing reaction', {
        messageId: message.message_id,
        chatId,
        expectedControlGen: task.controlGeneration,
        currentControlGen: chatManager.getControlGeneration(chatId),
      });
      return { kind: 'agent_message' };
    }

    await chatManager.sendMessage(chatId, text, {
      onActivity: options.onActivity,
      imagePaths: task.imagePaths,
      evaluateSessionIntent: task.evaluateSessionIntent,
      expectedControlGeneration: task.controlGeneration,
    });
  } finally {
    options.onActivity?.({
      phase: 'cleanup',
      reason: 'removing typing reaction',
    });
    if (reactionId) {
      await messageService.removeReaction(message.message_id, reactionId).catch(error => {
        logger.error('Failed to remove reaction', {
          messageId: message.message_id,
          chatId,
          error,
        });
      });
    }
  }

  return { kind: 'agent_message' };
}

export function logLongProcessing(startTime: number): boolean {
  return Date.now() - startTime > MESSAGE_IDLE_TIMEOUT_MS * 0.5;
}
