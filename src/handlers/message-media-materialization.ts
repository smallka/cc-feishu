import { getProviderCapabilities, getProvidersSupportingMedia } from '../agent/provider-capabilities';
import { chatManager } from '../bot/chat-manager';
import messageService from '../services/message.service';
import logger from '../utils/logger';
import type { MessageEvent, ParsedMessageTask } from './message-intake';

type MediaTaskType = 'image' | 'file';

export interface QueuedMessageTask {
  evaluateSessionIntent?: boolean;
  controlGeneration?: number;
  data: MessageEvent;
  text: string;
  messageType: string;
  imagePaths?: string[];
  enqueuedAt: number;
}

export async function materializeQueuedTask(task: ParsedMessageTask): Promise<QueuedMessageTask | null> {
  if (task.messageType === 'text') {
    return createQueuedTask(task, task.text);
  }

  if (task.messageType === 'image') {
    return materializeImageTask(task);
  }

  if (task.messageType === 'file') {
    return materializeFileTask(task);
  }

  if (task.messageType === 'post') {
    return materializePostTask(task);
  }

  return null;
}

async function materializeImageTask(task: ParsedMessageTask): Promise<QueuedMessageTask | null> {
  const { message } = task.data;
  const chatId = message.chat_id;
  const imageKey = task.imageKey;

  if (!(await ensureMediaProviderSupport(chatId, 'image'))) {
    return null;
  }

  if (!imageKey) {
    logger.warn('Skipping image message without image key', {
      messageId: message.message_id,
      chatId,
    });
    return null;
  }

  try {
    const imagePath = await messageService.downloadMessageImage(message.message_id, imageKey);
    return createQueuedTask(task, task.text, [imagePath]);
  } catch (error) {
    logger.error('Failed to download image message resource', {
      messageId: message.message_id,
      chatId,
      imageKey,
      error,
    });
    await messageService.sendTextMessage(chatId, '图片下载失败，请稍后重试。');
    return null;
  }
}

async function materializePostTask(task: ParsedMessageTask): Promise<QueuedMessageTask | null> {
  const { message } = task.data;
  const chatId = message.chat_id;
  const imageKeys = task.imageKeys ?? [];

  if (imageKeys.length === 0) {
    return createQueuedTask(task, task.text);
  }

  if (!(await ensureMediaProviderSupport(chatId, 'image'))) {
    return null;
  }

  const imagePaths: string[] = [];
  for (const imageKey of imageKeys) {
    try {
      const imagePath = await messageService.downloadMessageImage(message.message_id, imageKey);
      imagePaths.push(imagePath);
    } catch (error) {
      logger.error('Failed to download post image message resource', {
        messageId: message.message_id,
        chatId,
        imageKey,
        error,
      });
      await messageService.sendTextMessage(chatId, '图片下载失败，请稍后重试。');
      return null;
    }
  }

  return createQueuedTask(task, task.text, imagePaths);
}

async function materializeFileTask(task: ParsedMessageTask): Promise<QueuedMessageTask | null> {
  const { message } = task.data;
  const chatId = message.chat_id;
  const fileKey = task.fileKey;
  const fileName = task.fileName;

  if (!(await ensureMediaProviderSupport(chatId, 'file'))) {
    return null;
  }

  if (!fileKey) {
    logger.warn('Skipping file message without file key', {
      messageId: message.message_id,
      chatId,
    });
    return null;
  }

  try {
    const filePath = await messageService.downloadMessageFile(message.message_id, fileKey, fileName);
    return createQueuedTask({ ...task, evaluateSessionIntent: false }, buildFilePrompt(filePath, fileName));
  } catch (error) {
    logger.error('Failed to download file message resource', {
      messageId: message.message_id,
      chatId,
      fileKey,
      fileName,
      error,
    });
    await messageService.sendTextMessage(chatId, '文件下载失败，请稍后重试。');
    return null;
  }
}

function createQueuedTask(task: ParsedMessageTask, text: string, imagePaths?: string[]): QueuedMessageTask {
  return {
    data: task.data,
    text,
    messageType: task.messageType,
    ...(task.evaluateSessionIntent !== undefined ? { evaluateSessionIntent: task.evaluateSessionIntent } : {}),
    imagePaths,
    enqueuedAt: Date.now(),
  };
}

async function ensureMediaProviderSupport(chatId: string, messageType: MediaTaskType): Promise<boolean> {
  const capabilities = getProviderCapabilities(chatManager.getProvider(chatId));
  const supported = messageType === 'image' ? capabilities.supportsImage : capabilities.supportsFile;
  if (supported) {
    return true;
  }

  await messageService.sendTextMessage(chatId, getUnsupportedMediaText(messageType));
  return false;
}

function getUnsupportedMediaText(messageType: MediaTaskType): string {
  const label = messageType === 'image' ? '图片' : '文件';
  const supportedNames = getProvidersSupportingMedia(messageType)
    .map(provider => getProviderCapabilities(provider).displayName);
  if (supportedNames.length === 0) {
    return `当前暂不支持${label}消息。`;
  }

  const providersText = supportedNames.join(' / ');
  return `当前仅 ${providersText} 支持${label}消息，请先使用 /agent 切换到 ${providersText}。`;
}

function buildFilePrompt(filePath: string, fileName?: string): string {
  return [
    `用户发送了一个文件${fileName ? `：${fileName}` : ''}。`,
    `文件已保存到本地路径：${filePath}`,
    '请先读取该文件，再继续处理当前请求。',
  ].join('\n');
}
