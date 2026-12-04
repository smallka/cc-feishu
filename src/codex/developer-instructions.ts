import { resolveFeishuAgentInstructions } from '../agent/feishu-instructions';
import config from '../config';

export async function resolveCodexDeveloperInstructions(chatId?: string): Promise<string | null> {
  return resolveFeishuAgentInstructions(config.codex.developerInstructions, chatId);
}
