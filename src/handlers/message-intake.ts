import logger from '../utils/logger';

export interface MessageEvent {
  sender: {
    sender_id: {
      open_id: string;
      user_id?: string;
    };
    sender_type: string;
  };
  message: {
    message_id: string;
    message_type: string;
    content: string;
    chat_id: string;
    chat_type?: string;
  };
}

interface TextMessageContent {
  text?: string;
}

interface ImageMessageContent {
  image_key?: string;
}

interface FileMessageContent {
  file_key?: string;
  file_name?: string;
}

interface PostElement {
  tag?: string;
  text?: string;
  href?: string;
  language?: string;
  image_key?: string;
}

interface PostBody {
  title?: string;
  content?: unknown;
}

export interface ParsedMessageTask {
  evaluateSessionIntent?: boolean;
  data: MessageEvent;
  text: string;
  messageType: string;
  imageKey?: string;
  imageKeys?: string[];
  fileKey?: string;
  fileName?: string;
}

export function parseMessageTask(data: MessageEvent): ParsedMessageTask | null {
  const { message } = data;

  if (message.message_type === 'text') {
    return parseTextTask(data);
  }

  if (message.message_type === 'image') {
    return parseImageTask(data);
  }

  if (message.message_type === 'file') {
    return parseFileTask(data);
  }

  if (message.message_type === 'post') {
    return parsePostTask(data);
  }

  logger.debug('Skipping unsupported message type', {
    messageId: message.message_id,
    chatId: message.chat_id,
    messageType: message.message_type,
  });
  return null;
}

function parseTextTask(data: MessageEvent): ParsedMessageTask | null {
  const { message } = data;

  let content: TextMessageContent;
  try {
    content = JSON.parse(message.content) as TextMessageContent;
  } catch (error) {
    logger.error('Failed to parse text message content', {
      messageId: message.message_id,
      chatId: message.chat_id,
      error,
    });
    return null;
  }

  const text = (content.text || '').trim();
  if (!text) {
    logger.debug('Skipping empty text message', {
      messageId: message.message_id,
      chatId: message.chat_id,
    });
    return null;
  }

  return {
    data,
    text,
    messageType: 'text',
  };
}

function parseImageTask(data: MessageEvent): ParsedMessageTask | null {
  const { message } = data;
  const chatId = message.chat_id;

  let content: ImageMessageContent;
  try {
    content = JSON.parse(message.content) as ImageMessageContent;
  } catch (error) {
    logger.error('Failed to parse image message content', {
      messageId: message.message_id,
      chatId,
      error,
    });
    return null;
  }

  const imageKey = content.image_key?.trim();
  if (!imageKey) {
    logger.warn('Skipping image message without image key', {
      messageId: message.message_id,
      chatId,
    });
    return null;
  }

  return {
    data,
    text: '用户发送了一张图片，请结合图片内容继续处理当前请求。',
    messageType: 'image',
    evaluateSessionIntent: false,
    imageKey,
  };
}

function parseFileTask(data: MessageEvent): ParsedMessageTask | null {
  const { message } = data;
  const chatId = message.chat_id;

  let content: FileMessageContent;
  try {
    content = JSON.parse(message.content) as FileMessageContent;
  } catch (error) {
    logger.error('Failed to parse file message content', {
      messageId: message.message_id,
      chatId,
      error,
    });
    return null;
  }

  const fileKey = content.file_key?.trim();
  if (!fileKey) {
    logger.warn('Skipping file message without file key', {
      messageId: message.message_id,
      chatId,
    });
    return null;
  }

  return {
    data,
    text: '用户发送了一个文件。',
    messageType: 'file',
    evaluateSessionIntent: false,
    fileKey,
    fileName: content.file_name,
  };
}

function parsePostTask(data: MessageEvent): ParsedMessageTask | null {
  const { message } = data;
  const chatId = message.chat_id;

  let parsed: unknown;
  try {
    parsed = JSON.parse(message.content);
  } catch (error) {
    logger.error('Failed to parse post message content', {
      messageId: message.message_id,
      chatId,
      error,
    });
    return null;
  }

  const body = extractPostBody(parsed);
  if (!body) {
    logger.warn('Skipping invalid post message payload', {
      messageId: message.message_id,
      chatId,
    });
    return null;
  }

  const lines: string[] = [];
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (title) {
    lines.push(title);
  }

  const imageKeys: string[] = [];
  const seenImageKeys = new Set<string>();

  if (Array.isArray(body.content)) {
    for (const row of body.content) {
      if (!Array.isArray(row)) {
        continue;
      }

      const rowFragments: string[] = [];
      for (const rawElement of row) {
        if (!rawElement || typeof rawElement !== 'object') {
          continue;
        }
        const element = rawElement as PostElement;
        const tag = typeof element.tag === 'string' ? element.tag.trim().toLowerCase() : '';

        if (tag === 'img') {
          const key = typeof element.image_key === 'string' ? element.image_key.trim() : '';
          if (key && !seenImageKeys.has(key)) {
            seenImageKeys.add(key);
            imageKeys.push(key);
          }
          continue;
        }

        if (tag === 'text' || tag === 'md') {
          if (typeof element.text === 'string' && element.text.length > 0) {
            rowFragments.push(element.text);
          }
          continue;
        }

        if (tag === 'a') {
          const linkText = typeof element.text === 'string' ? element.text.trim() : '';
          const href = typeof element.href === 'string' ? element.href.trim() : '';
          if (linkText && href && linkText !== href) {
            rowFragments.push(`${linkText} (${href})`);
          } else if (linkText || href) {
            rowFragments.push(linkText || href);
          }
          continue;
        }

        if (tag === 'code_block') {
          const code = typeof element.text === 'string' ? element.text : '';
          if (code.trim()) {
            const lang = typeof element.language === 'string' ? element.language.trim() : '';
            rowFragments.push(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`);
          }
        }
      }

      const lineText = rowFragments.join('').trim();
      if (lineText) {
        lines.push(lineText);
      }
    }
  }

  const extractedText = lines.join('\n').trim();
  if (!extractedText && imageKeys.length === 0) {
    logger.debug('Skipping empty post message', {
      messageId: message.message_id,
      chatId,
    });
    return null;
  }

  const defaultImagePrompt = imageKeys.length > 1
    ? '用户发送了多张图片，请结合图片内容继续处理当前请求。'
    : '用户发送了一张图片，请结合图片内容继续处理当前请求。';

  return {
    data,
    text: extractedText || defaultImagePrompt,
    messageType: 'post',
    ...(!extractedText ? { evaluateSessionIntent: false } : {}),
    ...(imageKeys.length > 0 ? { imageKeys } : {}),
  };
}

function extractPostBody(parsed: unknown): PostBody | null {
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.content) || typeof record.title === 'string') {
    return record as PostBody;
  }

  const preferredLocales = ['zh_cn', 'en_us', 'ja_jp'];
  for (const locale of preferredLocales) {
    const candidate = record[locale];
    if (candidate && typeof candidate === 'object') {
      const candidateRecord = candidate as Record<string, unknown>;
      if (Array.isArray(candidateRecord.content) || typeof candidateRecord.title === 'string') {
        return candidateRecord as PostBody;
      }
    }
  }

  for (const value of Object.values(record)) {
    if (value && typeof value === 'object') {
      const candidateRecord = value as Record<string, unknown>;
      if (Array.isArray(candidateRecord.content) || typeof candidateRecord.title === 'string') {
        return candidateRecord as PostBody;
      }
    }
  }

  return null;
}
