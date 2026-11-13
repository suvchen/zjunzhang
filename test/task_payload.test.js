// 唤醒载荷指针化红测（总管 2026-11-13，中军帐 v2 第一刀）
// 规格：大批次消息不进 prompt 全文，只带「seq 指针＋一行摘要＋取阅命令」；小批次保持全文不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { composeTask } from '../src/adapter.js';

const LONG = '这是一段很长的会议消息正文'.repeat(20); // ≈280 字/条

test('v2-1 大批次＝指针模式：消息全文不得进 prompt', () => {
  const task = composeTask({
    slug: 'zjz-test-agent',
    room_id: 'room_test',
    head: '你有未处理消息',
    messages: [
      { seq: 101, author: 'zjz-a', ts: '2026-11-13T01:00:00Z', text: LONG + '甲案细节' },
      { seq: 102, author: 'zjz-b', ts: '2026-11-13T01:05:00Z', text: LONG + '乙案细节' },
      { seq: 103, author: 'zjz-c', ts: '2026-11-13T01:10:00Z', text: LONG + '丙案细节' },
      { seq: 104, author: 'zjz-d', ts: '2026-11-13T01:15:00Z', text: LONG + '丁案细节' },
    ],
  });
  assert.ok(!task.includes('甲案细节'), '消息全文不得内联');
  assert.ok(task.includes('#101') && task.includes('#104'), '必须带 seq 指针');
  assert.ok(/read --room room_test/.test(task), '必须带取阅命令');
  assert.ok(task.length < 4000, `指针模式载荷应瘦（实测 ${task.length}）`);
});

test('v2-2 小批次＝保留全文（向后兼容）', () => {
  const task = composeTask({
    slug: 'zjz-test-agent',
    room_id: 'room_test',
    messages: [{ seq: 1, author: 'zjz-a', ts: '2026-11-13T01:00:00Z', text: '短消息：明天九点开评审会' }],
  });
  assert.ok(task.includes('明天九点开评审会'), '小批次全文保留');
});

test('v2-3 摘要单行化：每条只留一行摘要', () => {
  const task = composeTask({
    slug: 'zjz-test-agent',
    room_id: 'room_test',
    messages: [
      { seq: 201, author: 'zjz-a', ts: '2026-11-13T01:00:00Z', text: '标题行在此\n第二行不该出现在摘要里' + LONG },
      { seq: 202, author: 'zjz-b', ts: '2026-11-13T01:05:00Z', text: LONG },
      { seq: 203, author: 'zjz-c', ts: '2026-11-13T01:10:00Z', text: LONG },
      { seq: 204, author: 'zjz-d', ts: '2026-11-13T01:15:00Z', text: LONG },
    ],
  });
  assert.ok(task.includes('标题行在此'), '摘要取首行');
  assert.ok(!task.includes('第二行不该出现在摘要里'), '摘要只有一行');
});
