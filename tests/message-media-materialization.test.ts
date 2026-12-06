import type { ChatAgent } from '../src/agent/types';
import type { ChatBindingStore } from '../src/bot/chat-binding-store';
import type { CreateAgentOptions } from '../src/agent/factory';
import assert from 'assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';
process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin';

const {
  parseMessageTask,
} = require('../src/handlers/message-intake') as typeof import('../src/handlers/message-intake');
const {
  materializeQueuedTask,
} = require('../src/handlers/message-media-materialization') as typeof import('../src/handlers/message-media-materialization');
const { chatManager } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');
const messageService = (require('../src/services/message.service') as typeof import('../src/services/message.service')).default;
import type { MessageEvent } from '../src/handlers/message-intake';

function createEvent(
  messageId: string,
  chatId: string,
  messageType: 'text' | 'image' | 'file' | 'post',
  content: string,
): MessageEvent {
  return {
    sender: {
      sender_id: {
        open_id: 'ou_admin',
      },
      sender_type: 'user',
    },
    message: {
      message_id: messageId,
      message_type: messageType,
      content,
      chat_id: chatId,
      chat_type: 'group_chat',
    },
  };
}

async function main(): Promise<void> {
  const originalGetProvider = chatManager.getProvider.bind(chatManager);
  const originalSendTextMessage = messageService.sendTextMessage.bind(messageService);
  const originalDownloadImage = messageService.downloadMessageImage.bind(messageService);
  const originalDownloadFile = messageService.downloadMessageFile.bind(messageService);

  try {
    const sentTexts: string[] = [];
    let imageDownloadCount = 0;
    let fileDownloadCount = 0;

    chatManager.getProvider = ((chatId?: string) => {
      if (chatId === 'oc_media_claude') {
        return 'claude';
      }
      if (chatId === 'oc_media_agy') {
        return 'agy';
      }
      return 'codex';
    }) as typeof chatManager.getProvider;
    messageService.sendTextMessage = (async (_chatId: string, text: string) => {
      sentTexts.push(text);
    }) as typeof messageService.sendTextMessage;
    messageService.downloadMessageImage = (async (_messageId: string, imageKey: string) => {
      imageDownloadCount += 1;
      if (imageKey === 'img_fail') {
        throw new Error('image download failed');
      }
      return imageKey === 'img_ok'
        ? 'C:\\work\\cc-feishu\\tmp\\image.png'
        : `C:\\work\\cc-feishu\\tmp\\${imageKey}.png`;
    }) as typeof messageService.downloadMessageImage;
    messageService.downloadMessageFile = (async (_messageId: string, fileKey: string, _fileName?: string) => {
      fileDownloadCount += 1;
      if (fileKey === 'file_fail') {
        throw new Error('file download failed');
      }
      return 'C:\\work\\cc-feishu\\tmp\\report.txt';
    }) as typeof messageService.downloadMessageFile;

    const textTask = parseMessageTask(createEvent('om_media_text', 'oc_media_codex', 'text', JSON.stringify({ text: 'hello' })));
    assert.ok(textTask);
    const materializedTextTask = await materializeQueuedTask(textTask);
    assert.equal(materializedTextTask?.text, 'hello');
    assert.equal(materializedTextTask?.messageType, 'text');
    assert.equal(typeof materializedTextTask?.enqueuedAt, 'number');
    assert.equal(materializedTextTask?.imagePaths, undefined);

    const unsupportedImageTask = parseMessageTask(
      createEvent('om_media_img_unsupported', 'oc_media_claude', 'image', JSON.stringify({ image_key: 'img_ok' })),
    );
    assert.ok(unsupportedImageTask);
    assert.equal(await materializeQueuedTask(unsupportedImageTask), null);
    assert.equal(imageDownloadCount, 0);
    assert.equal(sentTexts.at(-1), '当前仅 Codex / AGY 支持图片消息，请先使用 /agent 切换到 Codex / AGY。');

    const unsupportedFileTask = parseMessageTask(
      createEvent('om_media_file_unsupported', 'oc_media_claude', 'file', JSON.stringify({ file_key: 'file_ok' })),
    );
    assert.ok(unsupportedFileTask);
    assert.equal(await materializeQueuedTask(unsupportedFileTask), null);
    assert.equal(fileDownloadCount, 0);
    assert.equal(sentTexts.at(-1), '当前仅 Codex / AGY 支持文件消息，请先使用 /agent 切换到 Codex / AGY。');

    const agyImageTask = parseMessageTask(
      createEvent('om_media_agy_img_ok', 'oc_media_agy', 'image', JSON.stringify({ image_key: 'img_ok' })),
    );
    assert.ok(agyImageTask);
    const materializedAgyImage = await materializeQueuedTask(agyImageTask);
    assert.equal(imageDownloadCount, 1);
    assert.deepEqual(materializedAgyImage?.imagePaths, ['C:\\work\\cc-feishu\\tmp\\image.png']);

    const agyFileTask = parseMessageTask(
      createEvent(
        'om_media_agy_file_ok',
        'oc_media_agy',
        'file',
        JSON.stringify({ file_key: 'file_ok', file_name: 'spec.md' }),
      ),
    );
    assert.ok(agyFileTask);
    const materializedAgyFile = await materializeQueuedTask(agyFileTask);
    assert.equal(fileDownloadCount, 1);
    assert.match(materializedAgyFile?.text ?? '', /spec\.md/);

    const imageFailureTask = parseMessageTask(
      createEvent('om_media_img_fail', 'oc_media_codex', 'image', JSON.stringify({ image_key: 'img_fail' })),
    );
    assert.ok(imageFailureTask);
    assert.equal(await materializeQueuedTask(imageFailureTask), null);
    assert.equal(imageDownloadCount, 2);
    assert.equal(sentTexts.at(-1), '图片下载失败，请稍后重试。');

    const fileFailureTask = parseMessageTask(
      createEvent(
        'om_media_file_fail',
        'oc_media_codex',
        'file',
        JSON.stringify({ file_key: 'file_fail', file_name: 'broken.txt' }),
      ),
    );
    assert.ok(fileFailureTask);
    assert.equal(await materializeQueuedTask(fileFailureTask), null);
    assert.equal(fileDownloadCount, 2);
    assert.equal(sentTexts.at(-1), '文件下载失败，请稍后重试。');

    const fileSuccessTask = parseMessageTask(
      createEvent(
        'om_media_file_ok',
        'oc_media_codex',
        'file',
        JSON.stringify({ file_key: 'file_ok', file_name: 'report.txt' }),
      ),
    );
    assert.ok(fileSuccessTask);
    const materializedFileTask = await materializeQueuedTask(fileSuccessTask);
    assert.equal(fileDownloadCount, 3);
    assert.equal(materializedFileTask?.messageType, 'file');
    assert.equal(
      materializedFileTask?.text,
      [
        '用户发送了一个文件：report.txt。',
        '文件已保存到本地路径：C:\\work\\cc-feishu\\tmp\\report.txt',
        '请先读取该文件，再继续处理当前请求。',
      ].join('\n'),
    );

    const imageSuccessTask = parseMessageTask(
      createEvent('om_media_img_ok', 'oc_media_codex', 'image', JSON.stringify({ image_key: 'img_ok' })),
    );
    assert.ok(imageSuccessTask);
    const materializedImageTask = await materializeQueuedTask(imageSuccessTask);
    assert.equal(imageDownloadCount, 3);
    assert.deepEqual(materializedImageTask?.imagePaths, ['C:\\work\\cc-feishu\\tmp\\image.png']);
    assert.equal(materializedImageTask?.text, '用户发送了一张图片，请结合图片内容继续处理当前请求。');

    // Text-only post works even on Claude (no image download)
    const claudeTextPost = parseMessageTask(
      createEvent('om_post_text_claude', 'oc_media_claude', 'post', JSON.stringify({
        content: [[{ tag: 'text', text: '仅文本富文本' }]],
      })),
    );
    assert.ok(claudeTextPost);
    const materializedClaudeTextPost = await materializeQueuedTask(claudeTextPost);
    assert.equal(materializedClaudeTextPost?.text, '仅文本富文本');
    assert.equal(materializedClaudeTextPost?.imagePaths, undefined);

    // Image-bearing post on Claude is rejected cleanly without downloading
    const claudeImgPost = parseMessageTask(
      createEvent('om_post_img_claude', 'oc_media_claude', 'post', JSON.stringify({
        content: [
          [{ tag: 'text', text: '看图' }],
          [{ tag: 'img', image_key: 'img_c1' }],
        ],
      })),
    );
    assert.ok(claudeImgPost);
    assert.equal(await materializeQueuedTask(claudeImgPost), null);
    assert.equal(imageDownloadCount, 3);
    assert.equal(sentTexts.at(-1), '当前仅 Codex / AGY 支持图片消息，请先使用 /agent 切换到 Codex / AGY。');

    // Multi-image post on AGY downloads all images and preserves user text
    const agyPost = parseMessageTask(
      createEvent('om_post_agy_multi', 'oc_media_agy', 'post', JSON.stringify({
        content: [
          [{ tag: 'text', text: '对比这两张截图的差异' }],
          [{ tag: 'img', image_key: 'img_p1' }, { tag: 'img', image_key: 'img_p2' }],
        ],
      })),
    );
    assert.ok(agyPost);
    const materializedAgyPost = await materializeQueuedTask(agyPost);
    assert.equal(imageDownloadCount, 5);
    assert.equal(materializedAgyPost?.messageType, 'post');
    assert.equal(materializedAgyPost?.text, '对比这两张截图的差异');
    assert.deepEqual(materializedAgyPost?.imagePaths, [
      'C:\\work\\cc-feishu\\tmp\\img_p1.png',
      'C:\\work\\cc-feishu\\tmp\\img_p2.png',
    ]);

    // Post image download failure sends error notice and drops task
    const failedPost = parseMessageTask(
      createEvent('om_post_fail', 'oc_media_agy', 'post', JSON.stringify({
        content: [[{ tag: 'img', image_key: 'img_fail' }]],
      })),
    );
    assert.ok(failedPost);
    assert.equal(await materializeQueuedTask(failedPost), null);
    assert.equal(sentTexts.at(-1), '图片下载失败，请稍后重试。');

    console.log('message-media-materialization.test.ts passed');
  } finally {
    chatManager.getProvider = originalGetProvider as typeof chatManager.getProvider;
    messageService.sendTextMessage = originalSendTextMessage as typeof messageService.sendTextMessage;
    messageService.downloadMessageImage = originalDownloadImage as typeof messageService.downloadMessageImage;
    messageService.downloadMessageFile = originalDownloadFile as typeof messageService.downloadMessageFile;
  }
}

main().then(runMediaSessionIntentRegression).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function runMediaSessionIntentRegression(): Promise<void> {
  process.env.FEISHU_APP_ID = 'test-app-id';
  process.env.FEISHU_APP_SECRET = 'test-app-secret';
  process.env.FEISHU_ALLOWED_OPEN_IDS = 'ou_admin';

  const { ChatManager, chatManager } = require('../src/bot/chat-manager') as typeof import('../src/bot/chat-manager');
  const { handleMessage, stopMessageHandling } = require('../src/handlers/message.handler') as typeof import('../src/handlers/message.handler');
  const { parseMessageTask } = require('../src/handlers/message-intake') as typeof import('../src/handlers/message-intake');
  const messageService = (require('../src/services/message.service') as typeof import('../src/services/message.service')).default;

  async function main(): Promise<void> {
    const managerOriginals = { sendMessage: chatManager.sendMessage, getProvider: chatManager.getProvider };
    const serviceOriginals = { sendTextMessage: messageService.sendTextMessage, addReaction: messageService.addReaction,
      removeReaction: messageService.removeReaction, downloadMessageImage: messageService.downloadMessageImage,
      downloadMessageFile: messageService.downloadMessageFile };
    const prompts: string[] = [];
    try {
      chatManager.getProvider = () => 'codex';
      messageService.sendTextMessage = async () => { assert.fail('unexpected media/error reply'); };
      messageService.addReaction = async () => null;
      messageService.removeReaction = async () => {};
      messageService.downloadMessageImage = async () => 'image.png';
      messageService.downloadMessageFile = async () => 'reset session.txt';

      const media: Array<[string, unknown]> = [
        ['image', { image_key: 'image' }],
        ['file', { file_key: 'file', file_name: 'reset session.txt' }],
        ['post', { content: [[{ tag: 'img', image_key: 'image' }]] }],
        ['post', { content: [[{ tag: 'img', image_key: 'a' }, { tag: 'img', image_key: 'b' }]] }],
      ];
      const genuine: Array<[string, unknown]> = [
        ['text', { text: '继续昨天那个任务' }],
        ['post', { content: [[{ tag: 'text', text: '继续昨天那个任务' }, { tag: 'img', image_key: 'image' }]] }],
        ['post', { title: '继续昨天那个任务', content: [[{ tag: 'img', image_key: 'image' }]] }],
      ];
      let index = 0;
      for (const sameDay of [false, true]) {
        for (const [kind, content] of [...media, ...genuine]) {
          const synthetic = index % (media.length + genuine.length) < media.length;
          const id = `intent-${index++}`;
          const options: CreateAgentOptions[] = [];
          const notices: string[] = [];
          const current = new Date(2026, 4, 17, 10).getTime();
          const previous = new Date(2026, 4, sameDay ? 17 : 16, 9).getTime();
          const manager = new ChatManager({
            defaultCwd: process.cwd(), defaultProvider: 'codex', agentIdleTtlMs: 0, now: () => current,
            sessionDecisionNotifier: async (_chatId, text) => { notices.push(text); },
            bindingStore: { get: () => null, setChatState: () => {} } as unknown as ChatBindingStore,
            agentFactory: input => {
              options.push(input);
              return { sendMessage: async (text: string) => { prompts.push(text); }, interrupt: () => true,
                destroy: async () => {}, getAgentId: () => 'fake', getCwd: () => input.cwd,
                getSessionId: () => input.resumeSessionId ?? 'new', isInitialized: () => true, isAlive: () => true,
                onResponse: () => {}, onError: () => {}, getStartTime: () => current } satisfies ChatAgent;
            },
          });
          (manager as any).chats.set(id, { cwd: process.cwd(), provider: 'codex', sessionId: 'previous', lastActiveAt: previous });
          let finished!: () => void;
          let failed!: (error: unknown) => void;
          const done = new Promise<void>((resolve, reject) => { finished = resolve; failed = reject; });
          chatManager.sendMessage = async (...args) => {
            try { await manager.sendMessage(...args); finished(); } catch (error) { failed(error); throw error; }
          };
          const event: MessageEvent = { sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin' } }, message: {
            message_id: id, chat_id: id, chat_type: 'p2p', message_type: kind, content: JSON.stringify(content),
          } };
          assert.equal(parseMessageTask(event)?.evaluateSessionIntent !== false, !synthetic);
          await handleMessage(event); await done;
          assert.equal(options[0].resumeSessionId, sameDay || !synthetic ? 'previous' : undefined, `${kind}: resume decision`);
          assert.deepEqual(notices, sameDay ? [] : synthetic
            ? ['已跨作息日，未检测到继续意图，已新开会话。']
            : ['检测到继续意图，沿用上一个会话。']);
        }
      }
      assert.ok(prompts.some(text => text.includes('请先读取该文件，再继续处理当前请求。')), 'file prompt remains intact');
      assert.ok(prompts.some(text => text === '用户发送了一张图片，请结合图片内容继续处理当前请求。'));
      await stopMessageHandling();
      console.log('message-media-materialization.test.ts: session intent regressions passed');
    } finally {
      Object.assign(chatManager, managerOriginals);
      Object.assign(messageService, serviceOriginals);
    }
  }

  const watchdog = setTimeout(() => { console.error('Media session intent regressions timed out'); process.exit(1); }, 15_000);
  try { await main(); } finally { clearTimeout(watchdog); }
}
