import * as lark from '@larksuiteoapi/node-sdk';
import config from '../config';
import logger from '../utils/logger';

const DEFAULT_FEISHU_HTTP_TIMEOUT_MS = 30_000;

class FeishuClient {
  private client: lark.Client;

  constructor() {
    this.client = new lark.Client({
      appId: config.feishu.appId,
      appSecret: config.feishu.appSecret,
      appType: lark.AppType.SelfBuild,
      domain: lark.Domain.Feishu,
    });

    const httpInstance = this.client.httpInstance as { defaults?: { timeout?: number } } | undefined;
    if (httpInstance?.defaults && !httpInstance.defaults.timeout) {
      httpInstance.defaults.timeout = DEFAULT_FEISHU_HTTP_TIMEOUT_MS;
    }

    logger.info('Feishu client initialized', {
      appId: config.feishu.appId,
      httpTimeoutMs: httpInstance?.defaults?.timeout ?? DEFAULT_FEISHU_HTTP_TIMEOUT_MS,
    });
  }

  getClient(): lark.Client {
    return this.client;
  }
}

export default new FeishuClient();
