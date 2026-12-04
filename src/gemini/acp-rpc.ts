import logger from '../utils/logger';
import {
  AcpPermissionOption,
  AcpRequestPermissionParams,
  JsonRpcErrorShape,
  JsonRpcNotificationShape,
  JsonRpcRequestShape,
  JsonRpcResponseShape,
} from './acp-types';

type LoggerLike = Pick<typeof logger, 'info' | 'warn' | 'error'>;
type WritableLike = Pick<NodeJS.WritableStream, 'write'>;
type NotificationListener = (method: string, params: Record<string, unknown>) => void;

interface PendingRequest {
  method: string;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

export interface GeminiAcpRpcClientOptions {
  stdin: WritableLike;
  autoApprovePermissions?: boolean;
  logger?: LoggerLike;
}

export class GeminiAcpRpcClient {
  private readonly stdin: WritableLike;
  private readonly autoApprovePermissions: boolean;
  private readonly rpcLogger: LoggerLike;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private readonly notificationListeners = new Set<NotificationListener>();

  private nextRequestId = 1;

  constructor(options: GeminiAcpRpcClientOptions) {
    this.stdin = options.stdin;
    this.autoApprovePermissions = options.autoApprovePermissions ?? true;
    this.rpcLogger = options.logger ?? logger;
  }

  onNotification(listener: NotificationListener): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  request<TResult = Record<string, unknown>>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<TResult> {
    const id = this.nextRequestId;
    this.nextRequestId += 1;

    const payload: JsonRpcRequestShape<unknown> = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<TResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          const pending = this.pendingRequests.get(id);
          if (!pending) {
            return;
          }
          this.pendingRequests.delete(id);
          pending.reject(new Error(`${method}: request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof (timer as { unref?: () => unknown }).unref === 'function') {
          (timer as { unref: () => unknown }).unref();
        }
      }

      this.pendingRequests.set(id, {
        method,
        timer,
        resolve: resolve as (result: unknown) => void,
        reject,
      });

      try {
        this.write(payload);
      } catch (error) {
        if (timer) {
          clearTimeout(timer);
        }
        this.pendingRequests.delete(id);
        reject(asError(error, `Failed to send ${method} request`));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    const payload: JsonRpcNotificationShape<unknown> = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.write(payload);
  }

  handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.rpcLogger.warn('[GeminiAcpRpcClient] Ignoring non-JSON stdout line', {
        preview: trimmed.slice(0, 200),
      });
      return;
    }

    if (isServerRequestMessage(parsed)) {
      this.handleServerRequest(parsed);
      return;
    }

    if (isResponseMessage(parsed)) {
      this.handleResponse(parsed);
      return;
    }

    if (isNotificationMessage(parsed)) {
      const params = isObjectRecord(parsed.params) ? parsed.params : {};
      for (const listener of this.notificationListeners) {
        listener(parsed.method, params);
      }
    }
  }

  closeAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRequests.entries()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      this.pendingRequests.delete(id);
      pending.reject(error);
    }
  }

  private handleResponse(message: JsonRpcResponseShape<unknown>): void {
    const pending = this.pendingRequests.get(message.id);
    if (!pending) {
      return;
    }

    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    this.pendingRequests.delete(message.id);

    if (message.error) {
      pending.reject(buildRpcError(pending.method, message.error));
      return;
    }

    pending.resolve(message.result ?? {});
  }

  private handleServerRequest(message: JsonRpcRequestShape<Record<string, unknown>>): void {
    if (message.method === 'session/request_permission') {
      const params = (isObjectRecord(message.params) ? message.params : {}) as AcpRequestPermissionParams;
      const option = selectPermissionOption(params.options, this.autoApprovePermissions);

      this.rpcLogger.info('[GeminiAcpRpcClient] Responding to session/request_permission', {
        toolTitle: params.toolCall?.title,
        toolKind: params.toolCall?.kind,
        selectedOptionId: option?.optionId ?? null,
        selectedKind: option?.kind ?? 'cancelled',
      });

      this.respond(message.id, {
        outcome: option
          ? { outcome: 'selected', optionId: option.optionId }
          : { outcome: 'cancelled' },
      });
      return;
    }

    this.rpcLogger.warn('[GeminiAcpRpcClient] Rejecting unsupported server request', {
      method: message.method,
    });
    this.respondError(message.id, -32601, `Method not supported by client: ${message.method}`);
  }

  private respond(id: number, result: Record<string, unknown>): void {
    const payload: JsonRpcResponseShape<Record<string, unknown>> = {
      jsonrpc: '2.0',
      id,
      result,
    };
    this.write(payload);
  }

  private respondError(id: number, code: number, message: string): void {
    const payload: JsonRpcResponseShape<never> = {
      jsonrpc: '2.0',
      id,
      error: { code, message },
    };
    this.write(payload);
  }

  private write(
    payload: JsonRpcRequestShape<unknown> | JsonRpcNotificationShape<unknown> | JsonRpcResponseShape<unknown>,
  ): void {
    this.stdin.write(`${JSON.stringify(payload)}\n`);
  }
}

function selectPermissionOption(
  options: AcpPermissionOption[] | undefined,
  autoApprove: boolean,
): AcpPermissionOption | null {
  if (!Array.isArray(options) || options.length === 0) {
    return null;
  }

  if (autoApprove) {
    return (
      options.find(option => option.kind === 'allow_always') ??
      options.find(option => option.kind === 'allow_once') ??
      options[0]
    );
  }

  return (
    options.find(option => option.kind === 'reject_once') ??
    options.find(option => option.kind === 'reject_always') ??
    null
  );
}

function buildRpcError(method: string, error: JsonRpcErrorShape): Error {
  const detail = extractReadableErrorMessage(error.message) ?? 'unknown error';
  const codeSuffix = error.code !== undefined ? ` (code=${error.code})` : '';
  return new Error(`${method}: ${detail}${codeSuffix}`);
}

function extractReadableErrorMessage(rawMessage: unknown): string | null {
  if (typeof rawMessage !== 'string') {
    return null;
  }

  let current = rawMessage.trim();
  if (!current) {
    return null;
  }

  // Gemini CLI sometimes wraps upstream JSON error payloads inside nested JSON strings.
  for (let depth = 0; depth < 3; depth += 1) {
    if (!current.startsWith('{')) {
      break;
    }

    try {
      const parsed = JSON.parse(current) as Record<string, unknown>;
      const nested =
        (isObjectRecord(parsed.error) && typeof parsed.error.message === 'string' && parsed.error.message) ||
        (typeof parsed.message === 'string' && parsed.message) ||
        null;
      if (!nested || nested.trim() === current) {
        break;
      }
      current = nested.trim();
    } catch {
      break;
    }
  }

  return current;
}

function asError(error: unknown, fallbackMessage: string): Error {
  return error instanceof Error ? error : new Error(fallbackMessage);
}

function isServerRequestMessage(message: unknown): message is JsonRpcRequestShape<Record<string, unknown>> {
  return isObjectRecord(message) && typeof message.id === 'number' && typeof message.method === 'string';
}

function isResponseMessage(message: unknown): message is JsonRpcResponseShape<unknown> {
  return isObjectRecord(message) && typeof message.id === 'number' && ('result' in message || 'error' in message);
}

function isNotificationMessage(message: unknown): message is JsonRpcNotificationShape<Record<string, unknown>> {
  return isObjectRecord(message) && typeof message.method === 'string';
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}
