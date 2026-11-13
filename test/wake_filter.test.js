// v2 第四刀红测：订阅过滤（wake_policy 默认 all→mention/订阅驱动，只拉相关者）
// 规格：显式 wake_policy:'all' 不过滤（兜底）；默认/mention＝四路相关过滤——
//   ①@命中（@handle 或 handle 子串）②消息 mentions 字段命中 ③订阅关键词命中
//   ④文本 ord 卡号命中本人的卡；无关者一律不拉起（无效唤醒趋近于零）。
// 红测先行锁规格：先红后绿，绿了才许接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filterRelevant } from '../src/wake.js';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zjz-wakefilter-'));
}

function seedCard(home, orderId, assignee) {
  const dir = path.join(home, 'data', 'orders');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${orderId}.json`), JSON.stringify({ order_id: orderId, assignee, status: 'dispatched' }), 'utf8');
}

function msg(seq, text, extra = {}) {
  return { seq, author: 'zjz-中军帐主人-e1257aac', text, ...extra };
}

const SLUG = 'zjz-hermes-0961206e';
const OTHER = 'zjz-codex-56a7717a';

test('哨兵1 默认＝相关过滤：@到才拉，无关不拉（默认不再是 all）', () => {
  const home = tmpHome();
  const messages = [msg(1, '今晚加个菜'), msg(2, `@${SLUG} 交 S13`), msg(3, `@${OTHER} 你来`)];
  const kept = filterRelevant(home, { slug: SLUG, adapter_kind: 'notify' }, SLUG, messages);
  assert.equal(kept.length, 1, JSON.stringify(kept));
  assert.equal(kept[0].seq, 2);
});

test('哨兵2 mentions 字段命中：正文没@也拉', () => {
  const home = tmpHome();
  const messages = [msg(1, '活来了', { mentions: [SLUG] }), msg(2, '活来了', { mentions: [OTHER] })];
  const kept = filterRelevant(home, { slug: SLUG }, SLUG, messages);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].seq, 1);
});

test('哨兵3 订阅关键词命中：订阅了就拉，没订阅不拉', () => {
  const home = tmpHome();
  const registered = { slug: SLUG, subscriptions: ['S13'] };
  const messages = [msg(1, 'S13 收工了'), msg(2, 'S10 收工了')];
  const kept = filterRelevant(home, registered, SLUG, messages);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].seq, 1);
});

test('哨兵4 卡号命中：自己卡的消息拉，别人的卡不拉', () => {
  const home = tmpHome();
  const mine = 'ord_a1a1a1a1a1a1a1a1';
  const theirs = 'ord_b2b2b2b2b2b2b2b2';
  seedCard(home, mine, SLUG);
  seedCard(home, theirs, OTHER);
  const messages = [msg(1, `${mine} 需求微调`), msg(2, `${theirs} 需求微调`)];
  const kept = filterRelevant(home, { slug: SLUG }, SLUG, messages);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].seq, 1);
});

test('哨兵5 显式 all 兜底不过滤', () => {
  const home = tmpHome();
  const messages = [msg(1, '今晚加个菜'), msg(2, '纯闲聊')];
  const kept = filterRelevant(home, { slug: SLUG, wake_policy: 'all' }, SLUG, messages);
  assert.equal(kept.length, 2);
});

test('哨兵6 手算对照：5 消息×2 成员，逐条对程序总计', () => {
  const home = tmpHome();
  const mine = 'ord_a1a1a1a1a1a1a1a1';
  seedCard(home, mine, SLUG);
  const messages = [
    msg(1, `@${SLUG} 交 S13`),        // SLUG：@命中
    msg(2, '今晚加个菜'),              // 谁都不拉
    msg(3, 'S13 进度同步'),            // SLUG：订阅命中（下面注册）
    msg(4, `@${OTHER} 你来`),          // OTHER：@命中
    msg(5, '活来了', { mentions: [SLUG] }), // SLUG：mentions 命中
    msg(6, `${mine} 微调`),            // SLUG：卡号命中
  ];
  const keptA = filterRelevant(home, { slug: SLUG, subscriptions: ['S13'] }, SLUG, messages);
  const keptB = filterRelevant(home, { slug: OTHER }, OTHER, messages);
  assert.equal(keptA.length, 4, '手算：1+1+1+1=4');
  assert.deepEqual(keptA.map((m) => m.seq), [1, 3, 5, 6]);
  assert.equal(keptB.length, 1, '手算：1');
  assert.deepEqual(keptB.map((m) => m.seq), [4]);
});

test('哨兵7 收紧：裸名不拉、@名才拉（正文含 handle 子串不再是唤醒理由）', () => {
  const home = tmpHome();
  const registered = { slug: SLUG, mention_handles: ['Hermes'] };
  const messages = [msg(1, 'Hermes 干活'), msg(2, '@Hermes 干活')];
  const kept = filterRelevant(home, registered, SLUG, messages);
  assert.equal(kept.length, 1, JSON.stringify(kept));
  assert.equal(kept[0].seq, 2);
});

test('哨兵8 收紧：@token 边界——前缀撞名不拉，短称模糊才拉', () => {
  const home = tmpHome();
  const registered = { slug: SLUG, mention_handles: ['MiMo', 'Hermes'] };
  const messages = [msg(1, '@HermesX 干活'), msg(2, '@MiMo 帮看')];
  const kept = filterRelevant(home, registered, SLUG, messages);
  assert.equal(kept.length, 1, JSON.stringify(kept));
  assert.equal(kept[0].seq, 2, '前缀撞名不命中；短称模糊命中（与成单口径一致）');
});
