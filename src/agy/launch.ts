import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AgyLaunchConfig {
  executablePath: string;
}

export interface AgyLaunchResolveOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  existsSyncFn?: (filePath: string) => boolean;
}

export interface AgyAcpSpawnTarget {
  command: string;
  args: string[];
  launchDescription: string;
}

export interface AgyAcpSpawnOptions extends AgyLaunchResolveOptions {
  commandOverride?: string;
}

export function resolveAgyLaunchConfig(
  options: AgyLaunchResolveOptions = {},
): AgyLaunchConfig {
  const env = options.env ?? process.env;
  const agyCmd = readAgyCommandOverride(env);
  if (agyCmd) {
    return {
      executablePath: agyCmd,
    };
  }

  const platform = options.platform ?? process.platform;
  const checkExists = options.existsSyncFn ?? existsSync;
  const homeDir = options.homeDir ?? os.homedir();

  if (platform === 'win32') {
    const rawPath = env.PATH ?? env.Path;
    if (!isWindowsExecutableOnPath('agy', rawPath, checkExists)) {
      const candidates: string[] = [];
      const localAppData = env.LOCALAPPDATA?.trim();
      if (localAppData) {
        candidates.push(path.win32.join(localAppData, 'agy', 'bin', 'agy.exe'));
      }
      candidates.push(
        path.win32.join(homeDir, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
        path.win32.join(homeDir, '.local', 'bin', 'agy.exe'),
      );

      for (const candidate of candidates) {
        if (checkExists(candidate)) {
          return {
            executablePath: candidate,
          };
        }
      }
    }

    return {
      executablePath: 'agy',
    };
  }

  if (!isPosixExecutableOnPath('agy', env.PATH, checkExists)) {
    const localBinCandidate = path.posix.join(homeDir, '.local', 'bin', 'agy');
    if (checkExists(localBinCandidate)) {
      return {
        executablePath: localBinCandidate,
      };
    }
  }

  return {
    executablePath: 'agy',
  };
}

export function buildAgyAcpArgs(): string[] {
  return ['acp', '--dangerously-skip-permissions'];
}

export function resolveAgyAcpSpawnTarget(
  options: AgyAcpSpawnOptions = {},
): AgyAcpSpawnTarget {
  const executablePath = options.commandOverride?.trim()
    || resolveAgyLaunchConfig(options).executablePath;
  const acpArgs = buildAgyAcpArgs();
  const platform = options.platform ?? process.platform;
  const argsDisplay = acpArgs.join(' ');

  if (platform === 'win32') {
    if (executablePath.toLowerCase().endsWith('.exe')) {
      return {
        command: executablePath,
        args: acpArgs,
        launchDescription: `direct spawn (${executablePath} ${argsDisplay})`,
      };
    }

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

function isPosixExecutableOnPath(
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

function isWindowsExecutableOnPath(
  executableName: string,
  rawPath: string | undefined,
  checkExists: (filePath: string) => boolean,
): boolean {
  if (!rawPath) {
    return false;
  }

  const extensions = ['.exe', '.cmd', '.bat'];
  for (const dir of rawPath.split(';')) {
    const normalizedDir = dir.trim().replace(/^"+|"+$/g, '');
    if (!normalizedDir) {
      continue;
    }

    for (const ext of extensions) {
      if (checkExists(path.win32.join(normalizedDir, `${executableName}${ext}`))) {
        return true;
      }
    }
  }

  return false;
}
