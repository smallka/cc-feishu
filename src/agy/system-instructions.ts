import { resolveFeishuAgentInstructions } from '../agent/feishu-instructions';
import config from '../config';

export async function resolveAgySystemInstructions(chatId?: string): Promise<string | null> {
  return resolveFeishuAgentInstructions(config.agy.systemInstructions, chatId);
}
