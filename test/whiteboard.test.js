// v2 第五刀红测：白板治理（摘要压缩/卡片压缩/快照/字段权限/过期清理）
// 规格：①房间历史摘要 summary.json＝一行摘录＋指针，原文不动（全文只存一处）
//   ②闭单超期卡压缩：deliverables 收头、history/receipts 收头尾、compressed_counts 记账，
//     压缩前自动快照留原文 ③快照＝全卡落盘回放 ④改卡字段分权＋version 递增
//   ⑤过期清理只清残件/陈旧登记（*.tmp、stale channels/children），不碰任何进程（E16 红线）。
// 红测先行锁规格：先红后绿，绿了才许接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summarizeHistory, snapshotCards, compressCards, cleanupExpired, updateCard } from '../src/whiteboard.js';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zjz-whiteboard-'));
}

function must(res, where) {
  assert.equal(res && res.ok, true, `${where} 应成功，实际 ${JSON.stringify(res)}`);
  return res;
}

function assertCode(res, code, where) {
  assert.equal(res && res.ok, false, `${where} 应失败，实际 ${JSON.stringify(res)}`);
  assert.equal(res.code, code, `${where} 错误码应为 ${code}，实际 ${res && res.code}`);
}

function writeCard(home, card) {
  const dir = path.join(home, 'data', 'orders');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${card.order_id}.json`), JSON.stringify(card, null, 2), 'utf8');
}

function readCard(home, orderId) {
  return JSON.parse(fs.readFileSync(path.join(home, 'data', 'orders', `${orderId}.json`), 'utf8'));
}

const NOW = new Date('2026-11-13T10:00:00+08:00');
const LONGAGO = new Date('2026-07-01T10:00:00+08:00');
const MASTER = 'zjz-中军帐主人-e1257aac';
const HERMES = 'zjz-hermes-0961206e';

function card(orderId, over) {
  return {
    order_id: orderId,
    project: 'room_a',
    title: '出活',
    deliverables: 'x'.repeat(200),
    acceptance: '能用',
    status: 'closed',
    dispatched_by: MASTER,
    assignee: HERMES,
    closed_at: LONGAGO.toISOString(),
    receipt_state: 'done',
    receipts: [1, 2, 3, 4, 5].map((i) => ({ at: LONGAGO.toISOString(), by: HERMES, state: 'received', note: `r${i}` })),
    history: [1, 2, 3, 4, 5, 6].map((i) => ({ at: LONGAGO.toISOString(), action: `h${i}`, by: HERMES })),
    ...over,
  };
}

test('哨兵1 字段权限：派单人改三件放行，负责人改三件拦下', () => {
  const home = tmpHome();
  writeCard(home, card('ord_a1a1a1a1a1a1a1a1', { status: 'dispatched', closed_at: undefined }));
  const r1 = must(updateCard(home, { order_id: 'ord_a1a1a1a1a1a1a1a1', slug: MASTER, patch: { acceptance: '新验收', due_at: '2026-11-14T00:00:00.000Z' } }), '派单人改');
  assert.equal(readCard(home, 'ord_a1a1a1a1a1a1a1a1').acceptance, '新验收');
  assertCode(updateCard(home, { order_id: 'ord_a1a1a1a1a1a1a1a1', slug: HERMES, patch: { acceptance: '我改' } }), 'FORBIDDEN', '负责人改 acceptance 拦');
  assertCode(updateCard(home, { order_id: 'ord_a1a1a1a1a1a1a1a1', slug: HERMES, patch: { title: '我改' } }), 'FORBIDDEN', '负责人改 title 拦');
  assert.equal(readCard(home, 'ord_a1a1a1a1a1a1a1a1').acceptance, '新验收', '被拦的不许落库');
  const r2 = must(updateCard(home, { order_id: 'ord_a1a1a1a1a1a1a1a1', slug: HERMES, patch: { progress_note: '做到一半' } }), '负责人记进度');
  assert.equal(readCard(home, 'ord_a1a1a1a1a1a1a1a1').progress_note, '做到一半');
  assertCode(updateCard(home, { order_id: 'ord_a1a1a1a1a1a1a1a1', slug: MASTER, patch: { status: 'closed' } }), 'BAD_INPUT', '白板改卡不得越权改状态机字段');
});

test('哨兵2 version 递增：每改一次加一', () => {
  const home = tmpHome();
  writeCard(home, card('ord_a2a2a2a2a2a2a2a2', {}));
  const v1 = must(updateCard(home, { order_id: 'ord_a2a2a2a2a2a2a2a2', slug: MASTER, patch: { title: '一改' } }), '改1').version;
  const v2 = must(updateCard(home, { order_id: 'ord_a2a2a2a2a2a2a2a2', slug: MASTER, patch: { title: '二改' } }), '改2').version;
  assert.equal(v2, v1 + 1);
  assert.equal(readCard(home, 'ord_a2a2a2a2a2a2a2a2').version, v2);
});

test('哨兵3 快照：全卡落盘可回放，二次快照不覆盖', () => {
  const home = tmpHome();
  writeCard(home, card('ord_a3a3a3a3a3a3a3a3', {}));
  const s1 = must(snapshotCards(home, { now: NOW }), 'snapshot1');
  assert.equal(s1.count, 1);
  assert.ok(fs.existsSync(s1.path), '快照文件必须落盘');
  const saved = JSON.parse(fs.readFileSync(s1.path, 'utf8'));
  assert.equal(saved.cards.length, 1);
  assert.equal(saved.cards[0].order_id, 'ord_a3a3a3a3a3a3a3a3');
  const s2 = must(snapshotCards(home, { now: new Date(NOW.getTime() + 1000) }), 'snapshot2');
  assert.notEqual(s2.path, s1.path, '二次快照新文件');
  assert.ok(fs.existsSync(s1.path), '旧快照不许被覆盖');
});

test('哨兵4 卡片压缩：闭单超期收体量，新鲜/未闭不动，压缩前自动快照留原文', () => {
  const home = tmpHome();
  const oldId = 'ord_a4a4a4a4a4a4a4a4';
  const freshId = 'ord_b4b4b4b4b4b4b4b4';
  const openId = 'ord_c4c4c4c4c4c4c4c4';
  writeCard(home, card(oldId, {}));
  writeCard(home, card(freshId, { closed_at: NOW.toISOString() }));
  writeCard(home, card(openId, { status: 'dispatched', closed_at: undefined }));
  const r = must(compressCards(home, { keep_days: 30, now: NOW }), 'compress');
  assert.deepEqual(r.compressed, [oldId], '只压闭单超期那张');
  const got = readCard(home, oldId);
  assert.equal(got.compressed, true);
  assert.equal(got.deliverables.length, 81, '全文收头 80 字＋省略号');
  assert.deepEqual(got.compressed_counts, { deliverables_len: 200, history: 6, receipts: 5 }, '原体量记账');
  assert.equal(got.history.length, 4, 'history 收头 2 尾 2');
  assert.equal(got.receipts.length, 4, 'receipts 收头 2 尾 2');
  assert.ok(r.snapshot_path, '压缩前必须先快照');
  const snap = JSON.parse(fs.readFileSync(r.snapshot_path, 'utf8'));
  assert.equal(snap.cards.find((c) => c.order_id === oldId).deliverables.length, 200, '原文在快照里留档');
  assert.equal(readCard(home, freshId).compressed, undefined, '新鲜闭单不动');
  assert.equal(readCard(home, openId).deliverables.length, 200, '未闭合不动');
});

test('哨兵5 过期清理：残件与陈旧登记清掉，新鲜留着，不碰任何进程', () => {
  const home = tmpHome();
  const wakeDir = path.join(home, 'data', 'wake');
  fs.mkdirSync(wakeDir, { recursive: true });
  fs.writeFileSync(path.join(wakeDir, 'channels.json'), JSON.stringify({ stale: NOW.getTime() - 3600000, fresh: NOW.getTime() }), 'utf8');
  fs.writeFileSync(path.join(wakeDir, 'children.json'), JSON.stringify({
    old: { pid: 1, prefix: [], started_at: LONGAGO.toISOString() },
    neu: { pid: 2, prefix: [], started_at: NOW.toISOString() },
  }), 'utf8');
  const ordersDir = path.join(home, 'data', 'orders');
  fs.mkdirSync(ordersDir, { recursive: true });
  fs.writeFileSync(path.join(ordersDir, 'ord_a5a5a5a5a5a5a5a5.json.tmp999'), '{}', 'utf8');
  const r = must(cleanupExpired(home, { now: NOW }), 'cleanup');
  const channels = JSON.parse(fs.readFileSync(path.join(wakeDir, 'channels.json'), 'utf8'));
  assert.equal(channels.stale, undefined, '陈旧通道登记清掉');
  assert.equal(channels.fresh, NOW.getTime(), '新鲜登记不动');
  const children = JSON.parse(fs.readFileSync(path.join(wakeDir, 'children.json'), 'utf8'));
  assert.equal(children.old, undefined, '陈旧子进程登记清掉（只清登记，不碰进程）');
  assert.ok(children.neu, '新鲜登记不动');
  assert.ok(!fs.existsSync(path.join(ordersDir, 'ord_a5a5a5a5a5a5a5a5.json.tmp999')), 'tmp 残件清掉');
  assert.ok(r.removed, '清理要留账');
});

test('哨兵6 房间历史摘要：一行摘录＋指针，原文不动', () => {
  const home = tmpHome();
  const dir = path.join(home, 'data', 'rooms', 'room_a');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [1, 2, 3, 4, 5].map((i) => JSON.stringify({ seq: i, id: `msg_${i}`, author: i % 2 ? MASTER : HERMES, ts: NOW.toISOString(), text: `第${i}条消息正文`, sig: 'x' }));
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), lines.join('\n') + '\n', 'utf8');
  const r = must(summarizeHistory(home, { roomId: 'room_a', keep_recent: 2 }), 'summarize');
  assert.equal(r.total, 5);
  assert.equal(r.recent.length, 2);
  assert.equal(r.recent[0].seq, 4);
  assert.ok(r.recent[0].excerpt, '每条留一行摘录');
  assert.equal(fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).length, 5, '原文一字不动');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
  assert.equal(saved.total, 5);
  assert.ok(saved.participants[MASTER] === 3 && saved.participants[HERMES] === 2, '参与人计数');
});

test('哨兵7 空集合与坏数据不崩', () => {
  const home = tmpHome();
  assert.equal(must(snapshotCards(home, { now: NOW }), 'snap empty').count, 0);
  assert.deepEqual(must(compressCards(home, { keep_days: 30, now: NOW }), 'compress empty').compressed, []);
  assert.deepEqual(must(cleanupExpired(home, { now: NOW }), 'cleanup empty').removed.tmp, []);
  assert.equal(must(summarizeHistory(home, { roomId: 'room_none', keep_recent: 2 }), 'summarize empty').total, 0);
  assertCode(updateCard(home, { order_id: 'ord_ffffffffffffffff', slug: MASTER, patch: { title: 'x' } }), 'NOT_FOUND', '无卡报 NOT_FOUND 不硬造');
});

test('哨兵8 手算对照：3 卡 5 讯逐条对程序总计', () => {
  const home = tmpHome();
  writeCard(home, card('ord_a8a8a8a8a8a8a8a8', {}));                       // 闭单超期 → 压 1
  writeCard(home, card('ord_b8b8b8b8b8b8b8b8', { closed_at: NOW.toISOString() })); // 新鲜 → 不压
  writeCard(home, card('ord_c8c8c8c8c8c8c8c8', { status: 'claimed', closed_at: undefined })); // 未闭 → 不压
  const dir = path.join(home, 'data', 'rooms', 'room_a');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [1, 2, 3, 4, 5].map((i) => JSON.stringify({ seq: i, id: `msg_${i}`, author: MASTER, ts: NOW.toISOString(), text: `第${i}条`, sig: 'x' }));
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), lines.join('\n') + '\n', 'utf8');
  const c = must(compressCards(home, { keep_days: 30, now: NOW }), 'compress');
  const s = must(summarizeHistory(home, { roomId: 'room_a', keep_recent: 3 }), 'summarize');
  assert.equal(c.compressed.length, 1, '手算：压 1 张');
  assert.equal(s.total, 5, '手算：5 条全计');
  assert.equal(s.recent.length, 3, '手算：留 3 条摘录');
});
