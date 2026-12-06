import { AsyncLocalStorage } from 'node:async_hooks';
import * as lark from '@larksuiteoapi/node-sdk';
import config from '../config';
import logger from '../utils/logger';

const DEFAULT_FEISHU_HTTP_TIMEOUT_MS = 30_000;

export interface FeishuRequestContext {
  deadlineAt?: number;
  signal?: AbortSignal;
}

const requestContextStorage = new AsyncLocalStorage<FeishuRequestContext>();

class FeishuClient {
  private client: lark.Client;

  constructor() {
    this.client = new lark.Client({
      appId: config.feishu.appId,
      appSecret: config.feishu.appSecret,
      appType: lark.AppType.SelfBuild,
      domain: lark.Domain.Feishu,
    });

    const httpInstance = this.client.httpInstance as {
      defaults?: { timeout?: number };
      interceptors?: {
        request?: {
          use?: (fn: (req: any) => any) => unknown;
        };
      };
    } | undefined;
    if (httpInstance?.defaults && !httpInstance.defaults.timeout) {
      httpInstance.defaults.timeout = DEFAULT_FEISHU_HTTP_TIMEOUT_MS;
    }

    httpInstance?.interceptors?.request?.use?.((req: any) => {
      const ctx = requestContextStorage.getStore();
      if (!ctx) {
        return req;
      }

      if (ctx.signal && !req.signal) {
        req.signal = ctx.signal;
      }
      if (typeof ctx.deadlineAt === 'number') {
        const remainingMs = Math.max(1, ctx.deadlineAt - Date.now());
        const currentTimeout = typeof req.timeout === 'number' && req.timeout > 0
          ? req.timeout
          : Number.POSITIVE_INFINITY;
        req.timeout = Math.min(currentTimeout, remainingMs);
      }
      return req;
    });

    logger.info('Feishu client initialized', {
      appId: config.feishu.appId,
      httpTimeoutMs: httpInstance?.defaults?.timeout ?? DEFAULT_FEISHU_HTTP_TIMEOUT_MS,
    });
  }

  getClient(): lark.Client {
    return this.client;
  }

  runWithRequestContext<T>(context: FeishuRequestContext, fn: () => Promise<T>): Promise<T> {
    return requestContextStorage.run(context, fn);
  }

  getCurrentRequestContext(): FeishuRequestContext | undefined {
    return requestContextStorage.getStore();
  }
}

export default new FeishuClient();
