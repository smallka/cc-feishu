import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import feishuClient from '../bot/client';
import logger from '../utils/logger';

const FEISHU_MEDIA_DIR = path.resolve(process.cwd(), 'tmp', 'feishu-media');
const DEFAULT_MEDIA_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MEDIA_MAX_FILES = 200;
const DEFAULT_SEND_TIMEOUT_MS = 15_000;
const DEFAULT_REACTION_TIMEOUT_MS = 5_000;
const INLINE_CODE_WRAPPED_URL_RE = /(^|[^`])`(https?:\/\/[^\s`]+)`(?=($|[^\w/=&?#%.-]))/g;

export class FeishuApiError extends Error {
  readonly code: number | string;
  readonly msg: string;
  readonly action: string;

  constructor(action: string, code: number | string, msg?: string) {
    const detail = msg?.trim() ? `: ${msg.trim()}` : '';
    super(`${action} failed with Feishu code ${code}${detail}`);
    this.name = 'FeishuApiError';
    this.action = action;
    this.code = code;
    this.msg = msg ?? '';
  }
}

export class FeishuDeliveryTimeoutError extends Error {
  readonly outcome = 'unknown' as const;
  readonly action: string;
  readonly timeoutMs: number;

  constructor(action: string, timeoutMs: number) {
    super(`${action} timed out after ${timeoutMs}ms`);
    this.name = 'FeishuDeliveryTimeoutError';
    this.action = action;
    this.timeoutMs = timeoutMs;
  }
}

export interface SendMessageRequestOptions {
  uuid?: string;
  timeoutMs?: number;
}

export function isDeliveryOutcomeUnknownError(error: unknown): boolean {
  if (error instanceof FeishuDeliveryTimeoutError) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }

  const record = error as {
    name?: unknown;
    code?: unknown;
    outcome?: unknown;
    message?: unknown;
  };
  if (record.outcome === 'unknown') {
    return true;
  }
  if (record.name === 'AbortError' || record.name === 'CanceledError') {
    return true;
  }
  if (
    record.code === 'ECONNABORTED'
    || record.code === 'ETIMEDOUT'
    || record.code === 'ERR_CANCELED'
  ) {
    return true;
  }
  if (error instanceof FeishuApiError) {
    return false;
  }
  return typeof record.message === 'string' && /timed?\s*out/i.test(record.message);
}

function assertFeishuResponseOk(response: unknown, action: string): void {
  if (!response || typeof response !== 'object') {
    return;
  }

  const record = response as { code?: unknown; msg?: unknown };
  if (record.code === undefined || record.code === null || record.code === 0 || record.code === '0') {
    return;
  }

  const code = typeof record.code === 'number' || typeof record.code === 'string'
    ? record.code
    : String(record.code);
  const msg = typeof record.msg === 'string' ? record.msg : '';
  throw new FeishuApiError(action, code, msg);
}

async function runWithTransportTimeout<T>(
  action: () => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  const outerCtx = feishuClient.getCurrentRequestContext();
  const onOuterAbort = () => controller.abort();
  if (outerCtx?.signal) {
    if (outerCtx.signal.aborted) {
      controller.abort();
    } else {
      outerCtx.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  const hasLocalTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const localDeadline = hasLocalTimeout ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
  const outerDeadline = typeof outerCtx?.deadlineAt === 'number' ? outerCtx.deadlineAt : Number.POSITIVE_INFINITY;
  const effectiveDeadline = Math.min(localDeadline, outerDeadline);

  if (!Number.isFinite(effectiveDeadline)) {
    try {
      return await feishuClient.runWithRequestContext({ signal: controller.signal }, action);
    } finally {
      outerCtx?.signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  const effectiveTimeoutMs = Math.max(1, effectiveDeadline - Date.now());
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new FeishuDeliveryTimeoutError(label, hasLocalTimeout ? timeoutMs : effectiveTimeoutMs));
    }, effectiveTimeoutMs);
  });

  const requestPromise = feishuClient.runWithRequestContext(
    { deadlineAt: effectiveDeadline, signal: controller.signal },
    action,
  );
  requestPromise.catch(() => {});

  try {
    return await Promise.race([requestPromise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    outerCtx?.signal?.removeEventListener('abort', onOuterAbort);
  }
}

class MessageService {
  async addReaction(
    messageId: string,
    emojiType: string,
    timeoutMs = DEFAULT_REACTION_TIMEOUT_MS,
  ): Promise<string | null> {
    let timedOut = false;
    try {
      const client = feishuClient.getClient();
      const controller = new AbortController();
      const hasFiniteTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
      const deadlineAt = hasFiniteTimeout ? Date.now() + timeoutMs : undefined;

      const requestPromise = feishuClient.runWithRequestContext(
        { deadlineAt, signal: controller.signal },
        () => (client.im.messageReaction as any).create({
          path: { message_id: messageId },
          data: { reaction_type: { emoji_type: emojiType } },
        }),
      );

      requestPromise.then((lateRes: any) => {
        if (!timedOut) {
          return;
        }
        try {
          assertFeishuResponseOk(lateRes, 'Feishu addReaction');
          const lateReactionId = lateRes?.data?.reaction_id;
          if (typeof lateReactionId === 'string' && lateReactionId) {
            logger.warn('Compensating late addReaction after timeout', {
              messageId,
              emojiType,
              reactionId: lateReactionId,
            });
            void this.removeReaction(messageId, lateReactionId, timeoutMs);
          }
        } catch {
          // Non-zero business code means no reaction was created.
        }
      }).catch(() => {});

      let res: any;
      if (hasFiniteTimeout) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new FeishuDeliveryTimeoutError('Feishu addReaction', timeoutMs));
          }, timeoutMs);
        });
        try {
          res = await Promise.race([requestPromise, timeoutPromise]);
        } finally {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
        }
      } else {
        res = await requestPromise;
      }

      assertFeishuResponseOk(res, 'Feishu addReaction');
      return res?.data?.reaction_id ?? null;
    } catch (error) {
      logger.warn('Failed to add reaction', { messageId, emojiType, error });
      return null;
    }
  }

  async removeReaction(
    messageId: string,
    reactionId: string,
    timeoutMs = DEFAULT_REACTION_TIMEOUT_MS,
  ): Promise<void> {
    try {
      const client = feishuClient.getClient();
      const res = await runWithTransportTimeout(
        () => (client.im.messageReaction as any).delete({
          path: { message_id: messageId, reaction_id: reactionId },
        }),
        timeoutMs,
        'Feishu removeReaction',
      );
      assertFeishuResponseOk(res, 'Feishu removeReaction');
    } catch (error) {
      logger.warn('Failed to remove reaction', { messageId, reactionId, error });
    }
  }

  async sendTextMessage(
    chatId: string,
    text: string,
    options?: SendMessageRequestOptions,
  ): Promise<void> {
    try {
      const client = feishuClient.getClient();
      const effectiveTimeoutMs = options?.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;

      const res = await runWithTransportTimeout(
        () => client.im.message.create({
          params: {
            receive_id_type: 'chat_id',
          },
          data: {
            receive_id: chatId,
            msg_type: 'text',
            content: JSON.stringify({ text }),
            ...(options?.uuid ? { uuid: options.uuid } : {}),
          },
        }),
        effectiveTimeoutMs,
        'Feishu sendTextMessage',
      );
      assertFeishuResponseOk(res, 'Feishu sendTextMessage');

      logger.info('Text message sent', { chatId, text });
    } catch (error) {
      logger.error('Failed to send text message', { error, chatId });
      throw error;
    }
  }

  async sendCardMessage(
    chatId: string,
    markdown: string,
    options?: SendMessageRequestOptions,
  ): Promise<void> {
    try {
      const client = feishuClient.getClient();
      const normalizedMarkdown = normalizeFeishuMarkdown(markdown);
      const effectiveTimeoutMs = options?.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;

      const res = await runWithTransportTimeout(
        () => client.im.message.create({
          params: {
            receive_id_type: 'chat_id',
          },
          data: {
            receive_id: chatId,
            msg_type: 'interactive',
            content: JSON.stringify({
              config: {
                wide_screen_mode: true,
              },
              elements: [
                {
                  tag: 'markdown',
                  content: normalizedMarkdown,
                },
              ],
            }),
            ...(options?.uuid ? { uuid: options.uuid } : {}),
          },
        }),
        effectiveTimeoutMs,
        'Feishu sendCardMessage',
      );
      assertFeishuResponseOk(res, 'Feishu sendCardMessage');

      logger.info('Card message sent', {
        chatId,
        contentLength: normalizedMarkdown.length,
        markdown: normalizedMarkdown,
      });
    } catch (error) {
      logger.error('Failed to send card message', { error, chatId });
      throw error;
    }
  }

  async downloadMessageImage(messageId: string, imageKey: string): Promise<string> {
    const resource = await this.downloadMessageResource(messageId, imageKey, 'image');
    const extension = resolveImageExtension(resource?.headers);
    const filePath = path.join(FEISHU_MEDIA_DIR, `${messageId}-${Date.now()}${extension}`);
    await resource.writeFile(filePath);

    logger.info('Downloaded image message resource', {
      messageId,
      imageKey,
      filePath,
    });

    void cleanupExpiredMediaFiles(FEISHU_MEDIA_DIR).catch((cleanupError) => {
      logger.warn('Failed to clean up expired media files', { error: cleanupError });
    });

    return filePath;
  }

  async downloadMessageFile(messageId: string, fileKey: string, fileName?: string): Promise<string> {
    const resource = await this.downloadMessageResource(messageId, fileKey, 'file');
    const fallbackExtension = resolveFileExtension(resource?.headers);
    const safeFileName = buildStoredFileName(messageId, fileName, fallbackExtension);
    const filePath = path.join(FEISHU_MEDIA_DIR, safeFileName);
    await resource.writeFile(filePath);

    logger.info('Downloaded file message resource', {
      messageId,
      fileKey,
      fileName,
      filePath,
    });

    void cleanupExpiredMediaFiles(FEISHU_MEDIA_DIR).catch((cleanupError) => {
      logger.warn('Failed to clean up expired media files', { error: cleanupError });
    });

    return filePath;
  }

  private async downloadMessageResource(messageId: string, fileKey: string, type: 'image' | 'file'): Promise<any> {
    const client = feishuClient.getClient();
    await mkdir(FEISHU_MEDIA_DIR, { recursive: true });

    return (client.im.messageResource as any).get({
      path: {
        message_id: messageId,
        file_key: fileKey,
      },
      params: {
        type,
      },
    });
  }
}

export function normalizeFeishuMarkdown(markdown: string): string {
  return markdown.replace(INLINE_CODE_WRAPPED_URL_RE, (_match, prefix: string, url: string) => {
    return `${prefix}[${url}](${url})`;
  });
}

function resolveImageExtension(headers: unknown): string {
  const contentType = readHeader(headers, 'content-type');
  switch (contentType) {
    case 'image/jpeg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    case 'image/bmp':
      return '.bmp';
    case 'image/tiff':
      return '.tiff';
    case 'image/x-icon':
      return '.ico';
    default:
      return '.img';
  }
}

function readHeader(headers: unknown, targetName: string): string {
  if (!headers || typeof headers !== 'object') {
    return '';
  }

  const normalizedTargetName = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== normalizedTargetName) {
      continue;
    }

    if (Array.isArray(value)) {
      return `${value[0] ?? ''}`.toLowerCase();
    }

    return `${value ?? ''}`.toLowerCase();
  }

  return '';
}

function resolveFileExtension(headers: unknown): string {
  const contentDisposition = readHeader(headers, 'content-disposition');
  const match = contentDisposition.match(/filename\*?=(?:UTF-8''|\"?)([^\";]+)/i);
  if (match?.[1]) {
    const candidate = decodeURIComponent(match[1].replace(/^\"|\"$/g, ''));
    return path.extname(candidate) || '.bin';
  }

  return '.bin';
}

function buildStoredFileName(messageId: string, fileName: string | undefined, fallbackExtension: string): string {
  const timestamp = Date.now();
  const sanitizedBaseName = sanitizeBaseName(fileName);
  const extension = path.extname(fileName ?? '') || fallbackExtension;
  return `${messageId}-${timestamp}-${sanitizedBaseName}${extension}`;
}

function sanitizeBaseName(fileName?: string): string {
  const baseName = path.basename(fileName ?? '', path.extname(fileName ?? '')).trim();
  const sanitized = baseName.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').replace(/\s+/g, '_');
  return sanitized || 'file';
}

export interface MediaCleanupOptions {
  maxAgeMs?: number;
  maxFiles?: number;
  nowMs?: number;
}

export async function cleanupExpiredMediaFiles(
  mediaDir = FEISHU_MEDIA_DIR,
  options: MediaCleanupOptions = {},
): Promise<number> {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MEDIA_MAX_AGE_MS;
  const maxFiles = options.maxFiles ?? DEFAULT_MEDIA_MAX_FILES;
  const nowMs = options.nowMs ?? Date.now();

  let entries: string[];
  try {
    entries = await readdir(mediaDir);
  } catch {
    return 0;
  }

  const fileStats: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    const filePath = path.join(mediaDir, entry);
    try {
      const fileStat = await stat(filePath);
      if (fileStat.isFile()) {
        fileStats.push({ filePath, mtimeMs: fileStat.mtimeMs });
      }
    } catch {
      // ignore files removed concurrently
    }
  }

  const filesToDelete = new Set<string>();
  const retained: Array<{ filePath: string; mtimeMs: number }> = [];

  for (const item of fileStats) {
    if (maxAgeMs > 0 && nowMs - item.mtimeMs > maxAgeMs) {
      filesToDelete.add(item.filePath);
    } else {
      retained.push(item);
    }
  }

  if (maxFiles >= 0 && retained.length > maxFiles) {
    retained.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const overflow = retained.length - maxFiles;
    for (let index = 0; index < overflow; index += 1) {
      filesToDelete.add(retained[index].filePath);
    }
  }

  let deletedCount = 0;
  for (const filePath of filesToDelete) {
    try {
      await unlink(filePath);
      deletedCount += 1;
    } catch {
      // ignore unlink failures
    }
  }

  return deletedCount;
}

export default new MessageService();
