import assert from 'assert/strict';

process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'test-app-id';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'test-app-secret';

const {
  parseMessageTask,
} = require('../src/handlers/message-intake') as typeof import('../src/handlers/message-intake');
import type { MessageEvent } from '../src/handlers/message-intake';

function createEvent(messageType: string, content: string): MessageEvent {
  return {
    sender: {
      sender_id: {
        open_id: 'ou_admin',
      },
      sender_type: 'user',
    },
    message: {
      message_id: `om_intake_${messageType}_${Date.now()}`,
      message_type: messageType,
      content,
      chat_id: 'oc_message_intake',
      chat_type: 'p2p',
    },
  };
}

function main(): void {
  const textEvent = createEvent('text', JSON.stringify({ text: '  hello  ' }));
  assert.deepEqual(
    parseMessageTask(textEvent),
    {
      data: textEvent,
      text: 'hello',
      messageType: 'text',
    },
  );

  assert.equal(parseMessageTask(createEvent('text', JSON.stringify({ text: '   ' }))), null);
  assert.equal(parseMessageTask(createEvent('text', '{bad-json')), null);

  const imageEvent = createEvent('image', JSON.stringify({ image_key: ' img_key ' }));
  assert.deepEqual(
    parseMessageTask(imageEvent),
    {
      data: imageEvent,
      text: '用户发送了一张图片，请结合图片内容继续处理当前请求。',
      messageType: 'image',
      evaluateSessionIntent: false,
      imageKey: 'img_key',
    },
  );
  assert.equal(parseMessageTask(createEvent('image', JSON.stringify({ image_key: ' ' }))), null);
  assert.equal(parseMessageTask(createEvent('image', '{bad-json')), null);

  const fileEvent = createEvent('file', JSON.stringify({ file_key: ' file_key ', file_name: 'report.txt' }));
  assert.deepEqual(
    parseMessageTask(fileEvent),
    {
      data: fileEvent,
      text: '用户发送了一个文件。',
      messageType: 'file',
      evaluateSessionIntent: false,
      fileKey: 'file_key',
      fileName: 'report.txt',
    },
  );
  assert.equal(parseMessageTask(createEvent('file', JSON.stringify({ file_key: ' ' }))), null);
  assert.equal(parseMessageTask(createEvent('file', '{bad-json')), null);
  assert.equal(parseMessageTask(createEvent('audio', JSON.stringify({ file_key: 'audio_key' }))), null);

  // Feishu post rich text (direct shape with title, text, link, code_block, and multiple deduplicated images)
  const postEvent = createEvent('post', JSON.stringify({
    title: '报错排查',
    content: [
      [
        { tag: 'at', user_id: 'ou_bot', user_name: '家喵' },
        { tag: 'text', text: '帮我看下这两张图 ' },
        { tag: 'a', text: '文档', href: 'https://example.com/doc' },
      ],
      [
        { tag: 'img', image_key: 'img_1' },
        { tag: 'img', image_key: 'img_2' },
        { tag: 'img', image_key: 'img_1' },
      ],
      [
        { tag: 'code_block', language: 'ts', text: 'const x = 1;' },
      ],
    ],
  }));
  const parsedPost = parseMessageTask(postEvent);
  assert.ok(parsedPost);
  assert.equal(parsedPost.messageType, 'post');
  assert.equal(parsedPost.evaluateSessionIntent, undefined);
  assert.deepEqual(parsedPost.imageKeys, ['img_1', 'img_2']);
  assert.match(parsedPost.text, /报错排查/);
  assert.match(parsedPost.text, /帮我看下这两张图 文档 \(https:\/\/example\.com\/doc\)/);
  assert.match(parsedPost.text, /```ts\nconst x = 1;\n```/);

  // Locale-wrapped post with multiple images only (default multi-image prompt)
  const localePostEvent = createEvent('post', JSON.stringify({
    zh_cn: {
      title: '',
      content: [[
        { tag: 'img', image_key: 'img_a' },
        { tag: 'img', image_key: 'img_b' },
      ]],
    },
  }));
  const parsedLocalePost = parseMessageTask(localePostEvent);
  assert.ok(parsedLocalePost);
  assert.equal(parsedLocalePost.messageType, 'post');
  assert.equal(parsedLocalePost.evaluateSessionIntent, false);
  assert.deepEqual(parsedLocalePost.imageKeys, ['img_a', 'img_b']);
  assert.equal(parsedLocalePost.text, '用户发送了多张图片，请结合图片内容继续处理当前请求。');

  // Text-only post
  const textOnlyPostEvent = createEvent('post', JSON.stringify({
    content: [[{ tag: 'text', text: '纯富文本提问' }]],
  }));
  const parsedTextOnlyPost = parseMessageTask(textOnlyPostEvent);
  assert.deepEqual(parsedTextOnlyPost, {
    data: textOnlyPostEvent,
    text: '纯富文本提问',
    messageType: 'post',
  });

  assert.equal(parseMessageTask(createEvent('post', JSON.stringify({ content: [[]] }))), null);
  assert.equal(parseMessageTask(createEvent('post', '{bad-json')), null);

  console.log('message-intake.test.ts passed');
}

main();
