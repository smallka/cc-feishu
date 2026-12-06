import assert from 'node:assert/strict';

import {
  decideSession,
  formatSessionDecisionNotice,
  hasExplicitContinueSessionIntent,
  hasExplicitNewSessionIntent,
  isSameWorkday,
} from '../src/bot/session-decision';

const at = (iso: string): number => new Date(iso).getTime();

async function main(): Promise<void> {
  assert.equal(
    isSameWorkday(
      at('2026-05-15T23:30:00+08:00'),
      at('2026-05-16T00:30:00+08:00'),
    ),
    true,
    'midnight should stay in the same workday before the cutoff',
  );

  assert.equal(
    isSameWorkday(
      at('2026-05-15T23:30:00+08:00'),
      at('2026-05-16T05:30:00+08:00'),
    ),
    false,
    '05:00 local cutoff should start a new workday',
  );

  assert.equal(hasExplicitContinueSessionIntent('继续'), true);
  assert.equal(hasExplicitContinueSessionIntent('请继续'), true);
  assert.equal(hasExplicitContinueSessionIntent('按昨天那个来'), true);
  assert.equal(hasExplicitContinueSessionIntent('不要重置会话，继续刚才的分析'), true);
  assert.equal(hasExplicitContinueSessionIntent('继续教育政策是什么？'), false);

  assert.equal(hasExplicitNewSessionIntent('换个话题'), true);
  assert.equal(hasExplicitNewSessionIntent('/new'), true);
  assert.equal(hasExplicitNewSessionIntent('reset'), true);
  assert.equal(hasExplicitNewSessionIntent('reset session'), true);
  assert.equal(hasExplicitNewSessionIntent('怎么重置这个配置'), false);
  assert.equal(hasExplicitNewSessionIntent('重置会话'), true);
  assert.equal(hasExplicitNewSessionIntent('请重新开始？'), true);
  assert.equal(hasExplicitNewSessionIntent('新开'), true);
  assert.equal(hasExplicitNewSessionIntent('新开一个会话'), true);
  assert.equal(hasExplicitNewSessionIntent('不要继续'), true);
  assert.equal(hasExplicitNewSessionIntent('别接着了'), true);
  assert.equal(hasExplicitNewSessionIntent('帮我查一下 git reset 的用法'), false);
  assert.equal(hasExplicitNewSessionIntent('CSS reset 怎么写'), false);
  assert.equal(hasExplicitNewSessionIntent('点击 reset 按钮没反应'), false);
  assert.equal(hasExplicitNewSessionIntent('新开一个分支'), false);
  assert.equal(hasExplicitNewSessionIntent('动画怎么重新开始播放'), false);
  assert.equal(hasExplicitNewSessionIntent('不要重置会话，继续刚才的分析'), false);
  assert.equal(hasExplicitNewSessionIntent('不要继续改代码，先解释上次的修改'), false);

  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '这个怎么处理',
    allowImplicitContinue: false,
  }), {
    mode: 'new',
    reason: 'retention_expired',
  });

  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '继续刚才的',
    allowImplicitContinue: false,
  }), {
    mode: 'continue',
    reason: 'explicit_continue',
  });

  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '这个怎么处理',
  }), {
    mode: 'continue',
    reason: 'same_workday',
  });

  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T05:30:00+08:00'),
    text: '这个怎么处理',
  }), {
    mode: 'new',
    reason: 'cross_workday',
  });

  assert.deepEqual(decideSession({
    currentAtMs: at('2026-05-16T05:30:00+08:00'),
    text: '继续',
  }), {
    mode: 'new',
    reason: 'continue_unavailable',
  });

  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T05:30:00+08:00'),
    text: '继续昨天那个',
  }), {
    mode: 'continue',
    reason: 'explicit_continue',
  });

  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '换个话题',
  }), {
    mode: 'new',
    reason: 'explicit_new',
  });

  // Same-workday continuation stays silent even when message contains "继续"
  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '继续优化这个函数',
  }), {
    mode: 'continue',
    reason: 'same_workday',
  });

  // Negated reset / task-level "不要继续改代码" must NOT reset active session
  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '不要重置会话，继续刚才的分析',
  }), {
    mode: 'continue',
    reason: 'same_workday',
  });
  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '不要继续改代码，先解释上次的修改',
  }), {
    mode: 'continue',
    reason: 'same_workday',
  });

  // Synthetic media prompts (evaluateSessionIntent: false) ignore embedded "继续"
  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T05:30:00+08:00'),
    text: '用户发送了一张图片，请结合图片内容继续处理当前请求。',
    evaluateSessionIntent: false,
  }), {
    mode: 'new',
    reason: 'cross_workday',
  });
  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '用户发送了一张图片，请结合图片内容继续处理当前请求。',
    allowImplicitContinue: false,
    evaluateSessionIntent: false,
  }), {
    mode: 'new',
    reason: 'retention_expired',
  });
  assert.deepEqual(decideSession({
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '用户发送了一张图片，请结合图片内容继续处理当前请求。',
    evaluateSessionIntent: false,
  }), {
    mode: 'new',
    reason: 'first_message',
  });

  // Compound nouns like "继续教育" must NOT resurrect expired sessions
  assert.deepEqual(decideSession({
    previousAtMs: at('2026-05-15T23:30:00+08:00'),
    currentAtMs: at('2026-05-16T00:30:00+08:00'),
    text: '继续教育政策是什么？',
    allowImplicitContinue: false,
  }), {
    mode: 'new',
    reason: 'retention_expired',
  });

  assert.equal(formatSessionDecisionNotice({ mode: 'continue', reason: 'same_workday' }), null);
  assert.equal(formatSessionDecisionNotice({ mode: 'new', reason: 'retention_expired' }), '已超过 agent 保留时长，未检测到继续意图，已新开会话。');
  assert.equal(formatSessionDecisionNotice({ mode: 'new', reason: 'cross_workday' }), '已跨作息日，未检测到继续意图，已新开会话。');
  assert.equal(formatSessionDecisionNotice({ mode: 'new', reason: 'continue_unavailable' }), '检测到继续意图，但当前没有可延续会话，已新开会话。');

  console.log('session-decision.test.ts passed');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
