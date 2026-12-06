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
  assert.equal(hasExplicitContinueSessionIntent('按昨天那个来'), true);
  assert.equal(hasExplicitNewSessionIntent('换个话题'), true);
  assert.equal(hasExplicitNewSessionIntent('/new'), true);
  assert.equal(hasExplicitNewSessionIntent('怎么重置这个配置'), false);
  assert.equal(hasExplicitNewSessionIntent('重置会话'), true);

  for (const text of [
    '帮我查一下 git reset 的用法', 'CSS reset 怎么写', '点击 reset 按钮没反应',
    '新开一个分支', '动画怎么重新开始播放', '从头开始播放动画会卡顿',
  ]) {
    assert.equal(hasExplicitNewSessionIntent(text), false, text);
    assert.deepEqual(decideSession({ previousAtMs: at('2026-05-16T10:00:00+08:00'),
      currentAtMs: at('2026-05-16T11:00:00+08:00'), text }), { mode: 'continue', reason: 'same_workday' });
  }
  for (const text of [
    '/new', 'reset', 'RESET SESSION', 'reset chat', '换个话题', '新开', '新开会话',
    '新开一个对话', '新开一个话题', '新开聊天', '重新开始', '从头开始', '请重新开始',
    '重新开始会话', '从头开始聊天', '重新开始，帮我写个脚本', '重置会话', '重置对话',
    '不要接上文', '别接着', '不用沿用', '不要延续', '别继续',
  ]) {
    assert.equal(hasExplicitNewSessionIntent(text), true, text);
    assert.deepEqual(decideSession({ previousAtMs: at('2026-05-16T10:00:00+08:00'),
      currentAtMs: at('2026-05-16T11:00:00+08:00'), text }), { mode: 'new', reason: 'explicit_new' });
  }
  for (const text of ['继续', '接着写', '继续昨天的工作']) {
    assert.deepEqual(decideSession({ previousAtMs: at('2026-05-16T10:00:00+08:00'),
      currentAtMs: at('2026-05-16T11:00:00+08:00'), text }), { mode: 'continue', reason: 'same_workday' });
  }
  for (const text of ['继续', '/new', '新开会话']) {
    const base = { previousAtMs: at('2026-05-16T10:00:00+08:00'),
      currentAtMs: at('2026-05-16T11:00:00+08:00'), text, evaluateSessionIntent: false };
    assert.deepEqual(decideSession(base), { mode: 'continue', reason: 'same_workday' });
    assert.deepEqual(decideSession({ ...base, currentAtMs: at('2026-05-17T11:00:00+08:00') }),
      { mode: 'new', reason: 'cross_workday' });
    assert.deepEqual(decideSession({ ...base, previousAtMs: undefined }), { mode: 'new', reason: 'first_message' });
    assert.deepEqual(decideSession({ ...base, allowImplicitContinue: false }), { mode: 'new', reason: 'retention_expired' });
  }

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
