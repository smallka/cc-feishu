import type { AgentProvider } from '../config';

export interface ProviderCapabilities {
  displayName: string;
  supportsSessionResume: boolean;
  supportsIdleReclaim: boolean;
  supportsImage: boolean;
  supportsFile: boolean;
}

export const AGENT_PROVIDERS: readonly AgentProvider[] = ['claude', 'codex', 'gemini'];

const PROVIDER_CAPABILITIES: Record<AgentProvider, ProviderCapabilities> = {
  claude: {
    displayName: 'Claude',
    supportsSessionResume: true,
    supportsIdleReclaim: false,
    supportsImage: false,
    supportsFile: false,
  },
  codex: {
    displayName: 'Codex',
    supportsSessionResume: true,
    supportsIdleReclaim: true,
    supportsImage: true,
    supportsFile: true,
  },
  gemini: {
    displayName: 'Gemini',
    supportsSessionResume: false,
    supportsIdleReclaim: true,
    supportsImage: false,
    supportsFile: false,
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
