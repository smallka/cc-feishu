import type { GeminiApprovalMode } from '../config';

export interface GeminiLaunchConfig {
  executablePath: string;
}

export interface GeminiAcpSpawnTarget {
  command: string;
  args: string[];
  launchDescription: string;
}

export interface GeminiAcpSpawnOptions {
  commandOverride?: string;
  model?: string;
  approvalMode?: GeminiApprovalMode;
  skipTrust?: boolean;
  platform?: NodeJS.Platform;
}

export function resolveGeminiLaunchConfig(): GeminiLaunchConfig {
  const geminiCmd = readGeminiCommandOverride();
  return {
    executablePath: geminiCmd ?? 'gemini',
  };
}

export function buildGeminiAcpArgs(options: {
  model?: string;
  approvalMode?: GeminiApprovalMode;
  skipTrust?: boolean;
} = {}): string[] {
  const args = [
    '--acp',
    '--approval-mode',
    options.approvalMode ?? 'yolo',
  ];

  if (options.skipTrust !== false) {
    args.push('--skip-trust');
  }

  const normalizedModel = options.model?.trim();
  if (normalizedModel) {
    args.push('-m', normalizedModel);
  }

  return args;
}

export function resolveGeminiAcpSpawnTarget(
  options: GeminiAcpSpawnOptions = {},
): GeminiAcpSpawnTarget {
  const executablePath = options.commandOverride?.trim() || resolveGeminiLaunchConfig().executablePath;
  const acpArgs = buildGeminiAcpArgs({
    model: options.model,
    approvalMode: options.approvalMode,
    skipTrust: options.skipTrust,
  });
  const platform = options.platform ?? process.platform;
  const argsDisplay = acpArgs.join(' ');

  if (platform === 'win32') {
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', executablePath, ...acpArgs],
      launchDescription: `cmd.exe trampoline (${executablePath} ${argsDisplay})`,
    };
  }

  return {
    command: executablePath,
    args: acpArgs,
    launchDescription: `direct spawn (${executablePath} ${argsDisplay})`,
  };
}

function readGeminiCommandOverride(): string | null {
  const rawCommand = process.env.GEMINI_CMD;
  if (!rawCommand) {
    return null;
  }

  const trimmedCommand = rawCommand.trim();
  return trimmedCommand ? trimmedCommand : null;
}
