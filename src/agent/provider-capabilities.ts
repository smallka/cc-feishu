import type { AgentProvider } from '../config';

export interface ProviderCapabilities {
  displayName: string;
  supportsSessionResume: boolean;
  supportsIdleReclaim: boolean;
  supportsImage: boolean;
  supportsFile: boolean;
  supportsModelSelection: boolean;
  supportsModeSelection: boolean;
  supportsThoughtLevel: boolean;
  supportsNativeSlashCommands: boolean;
}

export const AGENT_PROVIDERS: readonly AgentProvider[] = ['claude', 'codex', 'agy'];

const PROVIDER_CAPABILITIES: Record<AgentProvider, ProviderCapabilities> = {
  claude: {
    displayName: 'Claude',
    supportsSessionResume: true,
    supportsIdleReclaim: false,
    supportsImage: false,
    supportsFile: false,
    supportsModelSelection: false,
    supportsModeSelection: false,
    supportsThoughtLevel: false,
    supportsNativeSlashCommands: false,
  },
  codex: {
    displayName: 'Codex',
    supportsSessionResume: true,
    supportsIdleReclaim: true,
    supportsImage: true,
    supportsFile: true,
    supportsModelSelection: false,
    supportsModeSelection: false,
    supportsThoughtLevel: false,
    supportsNativeSlashCommands: false,
  },
  agy: {
    displayName: 'AGY',
    supportsSessionResume: true,
    supportsIdleReclaim: true,
    supportsImage: true,
    supportsFile: true,
    supportsModelSelection: true,
    supportsModeSelection: true,
    supportsThoughtLevel: true,
    supportsNativeSlashCommands: true,
  },
};

export function getProviderCapabilities(provider: AgentProvider): ProviderCapabilities {
  return PROVIDER_CAPABILITIES[provider];
}

export function getProvidersSupportingMedia(mediaType: 'image' | 'file'): AgentProvider[] {
  return AGENT_PROVIDERS.filter((provider) => {
    const capabilities = PROVIDER_CAPABILITIES[provider];
    return mediaType === 'image' ? capabilities.supportsImage : capabilities.supportsFile;
  });
}
