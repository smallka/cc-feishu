export class AgyConcurrentTurnError extends Error {
  constructor(message = 'An AGY turn is already in progress for this session.') {
    super(message);
    this.name = 'AgyConcurrentTurnError';
  }
}

export class AgyTurnAbortedError extends Error {
  constructor(message = 'The current AGY turn was aborted.') {
    super(message);
    this.name = 'AgyTurnAbortedError';
  }
}

export class AgyInputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgyInputValidationError';
  }
}

export class AgyAuthError extends Error {
  constructor(message = 'AGY 未登录或鉴权已失效，请先在运行主机执行 agy 完成登录。') {
    super(message);
    this.name = 'AgyAuthError';
  }
}

export class AgyInvalidModelError extends Error {
  readonly modelId: string;

  constructor(modelId: string, detail?: string) {
    const suffix = detail ? `（${detail}）` : '';
    super(`模型 "${modelId}" 不可用${suffix}，请使用 /model 查看可用模型。`);
    this.name = 'AgyInvalidModelError';
    this.modelId = modelId;
  }
}

export function isAcpAuthError(error: unknown): boolean {
  if (error instanceof AgyAuthError) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error ?? '');
  return /authentication required|please sign in|code=-32000/i.test(message);
}

export function isAcpInvalidModelError(error: unknown): boolean {
  if (error instanceof AgyInvalidModelError) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error ?? '');
  return /unknown model id|invalid model|model not found|session\/set_model:.*code=-32602/i.test(message);
}
