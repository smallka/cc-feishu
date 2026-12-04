import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface GeminiLaunchConfig {
  executablePath: string;
}

export interface GeminiLaunchResolveOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  existsSyncFn?: (filePath: string) => boolean;
}

export interface GeminiAcpSpawnTarget {
  command: string;
  args: string[];
  launchDescription: string;
}

export interface GeminiAcpSpawnOptions extends GeminiLaunchResolveOptions {
  commandOverride?: string;
}

export function resolveGeminiLaunchConfig(
  options: GeminiLaunchResolveOptions = {},
): GeminiLaunchConfig {
  const env = options.env ?? process.env;
  const agyCmd = readAgyCommandOverride(env);
  if (agyCmd) {
    return {
      executablePath: agyCmd,
    };
  }

  const platform = options.platform ?? process.platform;
  const checkExists = options.existsSyncFn ?? existsSync;

  if (platform !== 'win32') {
    if (!isExecutableOnPath('agy', env.PATH, checkExists)) {
      const localBinCandidate = path.posix.join(options.homeDir ?? os.homedir(), '.local', 'bin', 'agy');
      if (checkExists(localBinCandidate)) {
        return {
          executablePath: localBinCandidate,
        };
      }
    }
  }

  return {
    executablePath: 'agy',
  };
}

export function buildGeminiAcpArgs(): string[] {
  return ['acp', '--dangerously-skip-permissions'];
}

export function resolveGeminiAcpSpawnTarget(
  options: GeminiAcpSpawnOptions = {},
): GeminiAcpSpawnTarget {
  const executablePath = options.commandOverride?.trim()
    || resolveGeminiLaunchConfig(options).executablePath;
  const acpArgs = buildGeminiAcpArgs();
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

function readAgyCommandOverride(env: NodeJS.ProcessEnv): string | null {
  const rawCommand = env.AGY_CMD;
  if (!rawCommand) {
    return null;
  }

  const trimmedCommand = rawCommand.trim();
  return trimmedCommand ? trimmedCommand : null;
}

function isExecutableOnPath(
  executableName: string,
  rawPath: string | undefined,
  checkExists: (filePath: string) => boolean,
): boolean {
  if (!rawPath) {
    return false;
  }

  for (const dir of rawPath.split(':')) {
    const normalizedDir = dir.trim();
    if (!normalizedDir) {
      continue;
    }

    if (checkExists(path.posix.join(normalizedDir, executableName))) {
      return true;
    }
  }

  return false;
}
