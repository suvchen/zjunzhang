// v2 第三刀红测：回执四态状态机（收到/执行中/完成/阻塞）
// 规格：①回执一行制认卡（文本 ord 号 或 reply_to 经 trace_id）②状态机强制流转
// （同态幂等、跨态非法一律 BAD_STATE 拦住）③未回执（未到完成态）不可 close
// ④超时未完成自动升级改派（escalate：留痕＋负责人清空回 dispatched 可改派）。
// 红测先行锁规格：先红后绿，绿了才许接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as zjz from '../src/core.js';
import { autoOrderFromMessage } from '../src/autotask.js';
import { parseReceiptState, applyReceipt, escalateOverdue } from '../src/receipt.js';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zjz-receipt-'));
}

function must(res, where) {
  assert.equal(res && res.ok, true, `${where} 应成功，实际 ${JSON.stringify(res)}`);
  return res;
}

function assertCode(res, code, where) {
  assert.equal(res && res.ok, false, `${where} 应失败，实际 ${JSON.stringify(res)}`);
  assert.equal(res.code, code, `${where} 错误码应为 ${code}，实际 ${res && res.code}`);
}

function seedMembers(home, roomId, slugs) {
  const dir = path.join(home, 'data', 'rooms', roomId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'members.json'), JSON.stringify(slugs.map((slug) => ({ slug, role: 'member' }))), 'utf8');
}

function readCard(home, orderId) {
  return JSON.parse(fs.readFileSync(path.join(home, 'data', 'orders', `${orderId}.json`), 'utf8'));
}

const NOW = new Date('2026-11-13T10:00:00+08:00');
const LATER = new Date('2026-11-13T20:00:00+08:00');
const MASTER = 'zjz-中军帐主人-e1257aac';
const HERMES = 'zjz-hermes-0961206e';

function autoCard(home, msgId, text) {
  const r = must(autoOrderFromMessage(home, { room_id: 'room_a', msg_id: msgId, author: MASTER, text, now: NOW }), `auto order ${msgId}`);
  assert.equal(r.created.length, 1, `${msgId} 应成单一张`);
  return r.created[0].order_id;
}

test('哨兵1 首态落账：@成单后「收到」回执认卡入账', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  assert.equal(parseReceiptState('收到'), 'received');
  assert.equal(parseReceiptState('执行中'), 'in_progress');
  assert.equal(parseReceiptState('完成'), 'done');
  assert.equal(parseReceiptState('阻塞'), 'blocked');
  assert.equal(parseReceiptState('瞎说'), null);
  const orderId = autoCard(home, 'msg_t1', '@zjz-hermes-0961206e 今天 22:00 前交 S13');
  const r = must(applyReceipt(home, { msg_id: 'msg_r1', author: HERMES, text: `${orderId} 收到`, now: NOW }), 'applyReceipt');
  assert.equal(r.order_id, orderId);
  assert.equal(r.state, 'received');
  assert.equal(r.previous, null);
  assert.equal(r.updated, true);
  const card = readCard(home, orderId);
  assert.equal(card.receipt_state, 'received', 'receipt_state 必须落卡');
  assert.equal(card.receipts.length, 1);
  assert.equal(card.receipts[0].by, HERMES);
  assert.equal(card.receipts[0].state, 'received');
  assert.ok(card.history.some((h) => h.action === 'receipt:received'), '历史必须留痕');
});

test('哨兵2 合法流转链：收到→执行中→完成 逐级生效', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const orderId = autoCard(home, 'msg_t2', '@zjz-hermes-0961206e 今天 22:00 前交 S13');
  must(applyReceipt(home, { msg_id: 'm1', author: HERMES, text: `${orderId} 收到`, now: NOW }), '收到');
  const r2 = must(applyReceipt(home, { msg_id: 'm2', author: HERMES, text: `${orderId} 执行中`, now: NOW }), '执行中');
  assert.equal(r2.previous, 'received');
  assert.equal(r2.state, 'in_progress');
  const r3 = must(applyReceipt(home, { msg_id: 'm3', author: HERMES, text: `${orderId} 完成`, now: NOW }), '完成');
  assert.equal(r3.previous, 'in_progress');
  assert.equal(r3.state, 'done');
  const card = readCard(home, orderId);
  assert.equal(card.receipt_state, 'done');
  assert.equal(card.receipts.length, 3, '三态三条回执');
});

test('哨兵3 非法流转拦住＋同态幂等：done 后不得倒退', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const orderId = autoCard(home, 'msg_t3', '@zjz-hermes-0961206e 今天 22:00 前交 S13');
  must(applyReceipt(home, { msg_id: 'm1', author: HERMES, text: `${orderId} 完成`, now: NOW }), '完成');
  assertCode(applyReceipt(home, { msg_id: 'm2', author: HERMES, text: `${orderId} 执行中`, now: NOW }), 'BAD_STATE', 'done 后执行中＝倒退');
  assertCode(applyReceipt(home, { msg_id: 'm3', author: HERMES, text: `${orderId} 收到`, now: NOW }), 'BAD_STATE', 'done 后收到＝倒退');
  const again = must(applyReceipt(home, { msg_id: 'm4', author: HERMES, text: `${orderId} 完成`, now: NOW }), '完成再来');
  assert.equal(again.updated, false, '同态幂等不重复记账');
  const card = readCard(home, orderId);
  assert.equal(card.receipt_state, 'done', '倒退不得改库');
  assert.equal(card.receipts.length, 1, '非法/幂等都不增回执条数');
});

test('哨兵4 未回执不可结单：无完成回执 close 拦住，有则放行', () => {
  const home = tmpHome();
  const master = must(zjz.identity.create(home, '派单人'), 'identity master');
  const worker = must(zjz.identity.create(home, '干活人'), 'identity worker');
  const order = must(zjz.order.dispatch(home, master.slug, { project: 'T4', title: '出活', acceptance: '能用' }), 'dispatch');
  must(zjz.order.claim(home, worker.slug, order.order_id), 'claim');
  must(zjz.order.deliver(home, worker.slug, order.order_id, '交货'), 'deliver');
  must(zjz.order.accept(home, master.slug, order.order_id, '验收通过'), 'accept');
  assertCode(zjz.order.close(home, master.slug, order.order_id), 'NO_RECEIPT', '未回执不可结单');
  must(applyReceipt(home, { msg_id: 'r1', author: worker.slug, text: `${order.order_id} 完成`, now: NOW }), '完成回执');
  must(zjz.order.close(home, master.slug, order.order_id, '结单'), '有完成回执可结单');
});

test('哨兵5 超时升级改派：过期未完成清负责人回 dispatched，到期/完成不动', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const overDue = autoCard(home, 'msg_t5a', '@zjz-hermes-0961206e 今天 09:00 前交'); // 截止已过（now=10:00）
  const notDue = autoCard(home, 'msg_t5b', '@zjz-hermes-0961206e 明天 22:00 前交'); // 未到期
  const doneCard = autoCard(home, 'msg_t5c', '@zjz-hermes-0961206e 今天 09:00 前交'); // 到期但已完成
  must(applyReceipt(home, { msg_id: 'r1', author: HERMES, text: `${overDue} 收到`, now: NOW }), '收到');
  must(applyReceipt(home, { msg_id: 'r2', author: HERMES, text: `${doneCard} 完成`, now: NOW }), '完成');
  const r = must(escalateOverdue(home, { now: LATER }), 'escalate');
  assert.deepEqual(r.escalated.map((e) => e.order_id), [overDue], '只升过期未完成的那张');
  const card = readCard(home, overDue);
  assert.ok(card.escalated_at, '升级要留时间戳');
  assert.equal(card.assignee, null, '负责人清空＝可改派');
  assert.equal(card.status, 'dispatched');
  assert.equal(card.reassign_from, HERMES, '旧负责人留痕');
  assert.ok(card.history.some((h) => h.action === 'escalate'), '历史留痕');
  assert.equal(readCard(home, notDue).escalated_at, undefined, '未到期不升级');
  assert.equal(readCard(home, doneCard).escalated_at, undefined, '完成不升级');
  const again = must(escalateOverdue(home, { now: LATER }), 'escalate again');
  assert.equal(again.escalated.length, 0, '幂等：同一单不重复升级');
});

test('哨兵6 认卡两路＋认不到不崩：ord 号直认 / reply_to 经 trace_id', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const orderId = autoCard(home, 'msg_t6', '@zjz-hermes-0961206e 今天 22:00 前交 S13');
  const byReply = must(applyReceipt(home, { msg_id: 'r1', author: HERMES, text: '收到', reply_to: 'msg_t6', now: NOW }), 'reply_to 认卡');
  assert.equal(byReply.order_id, orderId, '经 trace_id 认回卡');
  assert.equal(byReply.state, 'received');
  const noCard = must(applyReceipt(home, { msg_id: 'r2', author: HERMES, text: '收到', reply_to: 'msg_不存在', now: NOW }), '认不到不崩');
  assert.equal(noCard.skipped, 'no_order');
  assert.equal(noCard.updated, false);
  assertCode(applyReceipt(home, { msg_id: 'r3', author: HERMES, text: '天王盖地虎', now: NOW }), 'BAD_INPUT', '缺四态关键词必须报错');
});

test('哨兵7 空集合不崩：无单可升、无卡可回执都安然', () => {
  const home = tmpHome();
  const r = must(escalateOverdue(home, { now: LATER }), 'escalate empty');
  assert.deepEqual(r.escalated, []);
});

test('哨兵8 手算对照：3 进 1 出终态 done，非法 2 条零新增', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const orderId = autoCard(home, 'msg_t8', '@zjz-hermes-0961206e 今天 22:00 前交 S13');
  const chain = ['收到', '执行中', '完成'];
  for (const [i, kw] of chain.entries()) {
    must(applyReceipt(home, { msg_id: `c${i}`, author: HERMES, text: `${orderId} ${kw}`, now: NOW }), kw);
  }
  assertCode(applyReceipt(home, { msg_id: 'x1', author: HERMES, text: `${orderId} 执行中`, now: NOW }), 'BAD_STATE', '非法1');
  assertCode(applyReceipt(home, { msg_id: 'x2', author: HERMES, text: `${orderId} 收到`, now: NOW }), 'BAD_STATE', '非法2');
  const card = readCard(home, orderId);
  assert.equal(card.receipt_state, 'done', '终态 done');
  assert.equal(card.receipts.length, 3, '手算：3 条合法＋0 条非法＝3');
});

test('哨兵9 回执联动工单：完成回执自动交付，accept/close 全通', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const master = must(zjz.identity.create(home, '派单人'), 'identity master');
  const r = must(autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_t9', author: master.slug, text: '@zjz-hermes-0961206e 今天 22:00 前交 S13', now: NOW }), 'auto order');
  assert.equal(r.created.length, 1);
  const orderId = r.created[0].order_id;
  must(applyReceipt(home, { msg_id: 'r1', author: HERMES, text: `${orderId} 完成`, now: NOW }), '完成回执');
  const card = readCard(home, orderId);
  assert.equal(card.status, 'delivered', 'done 回执自动交付（dispatched→delivered）');
  assert.ok(card.delivered_at, '交付时间留痕');
  // 幂等重放也自动补交付（掉账自愈）
  const again = must(applyReceipt(home, { msg_id: 'r2', author: HERMES, text: `${orderId} 完成`, now: NOW }), '重放');
  assert.equal(again.updated, false);
  // 派单人验收→结单全通（close 前提＝回执 done 已满足）
  must(zjz.order.accept(home, master.slug, orderId, '验收通过'), 'accept');
  must(zjz.order.close(home, master.slug, orderId, '结单'), 'close');
  assert.equal(readCard(home, orderId).status, 'closed');
});
