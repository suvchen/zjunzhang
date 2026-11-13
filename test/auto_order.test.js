// v2 第二刀红测：消息→任务卡自动成单（@即成单）
// 四件套＝ID/负责人/截止/验收；白板层＝全文只存任务卡一处（指针层另议）。
// 红测先行锁规格：这 10 条先红后绿，绿了才许接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoOrderFromMessage, parseDueAt, extractAcceptance, isReceiptText } from '../src/autotask.js';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zjz-autotask-'));
}

function seedMembers(home, roomId, slugs) {
  const dir = path.join(home, 'data', 'rooms', roomId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'members.json'), JSON.stringify(slugs.map((slug) => ({ slug, role: 'member' }))), 'utf8');
}

function ordersOnDisk(home) {
  const dir = path.join(home, 'data', 'orders');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
}

const NOW = new Date('2026-11-13T10:00:00+08:00');
const MASTER = 'zjz-中军帐主人-e1257aac';
const HERMES = 'zjz-hermes-0961206e';
const CODEX = 'zjz-codex-56a7717a';

test('哨兵1 @即成单：四件套齐全，全文进卡（白板唯一存放处）', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES, CODEX]);
  const text = '@zjz-hermes-0961206e 今天 22:00 前把 S13 终渲收尾。验收：出段后贴路径报行';
  const r = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_x1', seq: 7, author: MASTER, text, now: NOW });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.created.length, 1, `应成单 1 张，实际 ${JSON.stringify(r)}`);
  const card = r.created[0];
  assert.match(card.order_id, /^ord_[0-9a-f]{16}$/, 'ID 四件套之一');
  assert.equal(card.assignee, HERMES, '负责人四件套之一');
  assert.equal(card.due_at, new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 22, 0).toISOString(), '截止四件套之一');
  assert.equal(card.acceptance, '出段后贴路径报行', '验收四件套之一');
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'data', 'orders', `${card.order_id}.json`), 'utf8'));
  assert.equal(saved.status, 'dispatched');
  assert.equal(saved.assignee, HERMES, '负责人必须落卡');
  assert.equal(saved.due_at, card.due_at, '截止必须落卡');
  assert.equal(saved.acceptance, card.acceptance, '验收必须落卡');
  assert.equal(saved.deliverables, text, '全文只存一处＝任务卡');
  assert.equal(saved.title, '今天 22:00 前把 S13 终渲收尾', '一行摘要进标题');
  assert.equal(saved.source.msg_id, 'msg_x1');
  assert.equal(saved.trace_id, 'msg_x1', 'trace_id 指回消息');
  assert.equal(saved.dispatched_by, MASTER);
  assert.equal(saved.auto, true);
});

test('哨兵2 截止解析矩阵：今天/明天/明早/今晚/小时/裸时间顺延/缺省24h', () => {
  const d = (off, h, m) => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + off, h, m, 0, 0).toISOString();
  assert.equal(parseDueAt('今天 22:00 前', NOW), d(0, 22, 0));
  assert.equal(parseDueAt('明天 10:00 截止', NOW), d(1, 10, 0));
  assert.equal(parseDueAt('明早', NOW), d(1, 9, 0));
  assert.equal(parseDueAt('今晚', NOW), d(0, 22, 0));
  assert.equal(parseDueAt('3小时内交', NOW), new Date(NOW.getTime() + 3 * 3600000).toISOString());
  assert.equal(parseDueAt('22:00 前', NOW), d(0, 22, 0), '裸时间未过点→当天');
  assert.equal(parseDueAt('09:00 前', NOW), d(1, 9, 0), '裸时间已过点→顺延明天');
  assert.equal(parseDueAt('越快越好', NOW), new Date(NOW.getTime() + 24 * 3600000).toISOString(), '无时间信息→缺省24h');
  assert.equal(parseDueAt('回复于2026-11-13 09:55（UTC+08）｜今天 22:00 前交', NOW), d(0, 22, 0), '时间标钟点不吃截止');
  assert.equal(parseDueAt('回复于2026-11-13 09:55（UTC+08）｜尽快交', NOW), new Date(NOW.getTime() + 24 * 3600000).toISOString(), '只剩时间标→缺省24h，不吃 09:55');
  assert.equal(parseDueAt('manifest 显示 15:19 起渲、16:03 出片', NOW), new Date(NOW.getTime() + 24 * 3600000).toISOString(), '叙述钟点（无截止标记）不吃截止');
  assert.equal(parseDueAt('14:00 裸测开始', NOW), new Date(NOW.getTime() + 24 * 3600000).toISOString(), '日程钟点不吃截止');
  assert.equal(parseDueAt('15:19 起渲，22:00 前收尾', NOW), d(0, 22, 0), '跳过叙述钟点取真截止（带"前"标记）');
});

test('哨兵3 回执不成单：四态一行制与代答回执都不产卡', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const cases = [
    '收到',
    '收到（seq 142）',
    '执行中',
    '完成',
    '阻塞',
    'ord_8a8f373cba37afa3 完成',
    'ord_8a8f373cba37afa3 收到，马上办',
    '分身代答：收到（seq 142）',
    '回复于2026-11-13 14:02（UTC+08）｜收到（seq 142，未读合并回执），主会话稍后处理',
  ];
  cases.forEach((text, i) => {
    const r = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: `msg_r${i}`, author: HERMES, text, mentions: [MASTER], now: NOW });
    assert.equal(r.created.length, 0, `回执不应成单：${text}`);
    assert.ok(r.skipped.some((s) => s.reason === 'receipt'), `应标记 receipt：${text}`);
  });
  assert.equal(ordersOnDisk(home).length, 0);
});

test('哨兵4 不该成单的不成单：未@、@自己、@非成员', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const r1 = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_n1', author: MASTER, text: '今晚加个菜', now: NOW });
  assert.equal(r1.created.length, 0, '未@不成单');
  const r2 = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_n2', author: MASTER, text: `@${MASTER} 自己的事自己干`, now: NOW });
  assert.equal(r2.created.length, 0, '@自己不成单');
  const r3 = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_n3', author: MASTER, text: '@zjz-路人-000000 干活', now: NOW });
  assert.equal(r3.created.length, 0, '@非成员不成单');
  assert.ok(r3.skipped.some((s) => s.reason === 'unknown'), '非成员指名要留痕');
  assert.equal(ordersOnDisk(home).length, 0);
});

test('哨兵5 幂等防双响：同一消息同一负责人只成一张单', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const payload = { room_id: 'room_a', msg_id: 'msg_dup', author: MASTER, text: '@zjz-hermes-0961206e 今天 22:00 前交 S13', now: NOW };
  const a = autoOrderFromMessage(home, payload);
  const b = autoOrderFromMessage(home, payload);
  assert.equal(a.created.length, 1);
  assert.equal(a.created[0].order_id, b.created[0].order_id, '幂等键=msg_id|assignee，二次调用同单号');
  assert.equal(b.created[0].deduped, true, '二次调用必须标记 deduped');
  assert.equal(ordersOnDisk(home).length, 1);
});

test('哨兵6 多人@各成各单：负责人不串卡', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES, CODEX]);
  const r = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_m1', author: MASTER, text: '@zjz-hermes-0961206e 出剧本，@zjz-codex-56a7717a 出代码。今天 21:00 前', now: NOW });
  assert.equal(r.created.length, 2, JSON.stringify(r));
  assert.deepEqual(r.created.map((c) => c.assignee).sort(), [HERMES, CODEX].sort());
  assert.notEqual(r.created[0].order_id, r.created[1].order_id);
  assert.equal(ordersOnDisk(home).length, 2);
});

test('哨兵7 验收标准：显式提取，缺省给默认文案', () => {
  assert.equal(extractAcceptance('干活。验收：出报告'), '出报告');
  assert.equal(extractAcceptance('干活'), '');
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES]);
  const r = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_a1', author: MASTER, text: '@zjz-hermes-0961206e 干活', now: NOW });
  assert.ok(r.created[0].acceptance.includes('回执四态'), `缺省验收文案应含回执四态，实际 ${r.created[0].acceptance}`);
});

test('哨兵8 短称匹配与含糊保护：@MiMo 认领，含糊指名不成单', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', ['zjz-总管mimo-2f7059c4', 'zjz-米团米-aaa111', 'zjz-五团米-bbb222']);
  const r1 = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_s1', author: MASTER, text: '@MiMo 帮我看下这个', now: NOW });
  assert.equal(r1.created.length, 1, JSON.stringify(r1));
  assert.equal(r1.created[0].assignee, 'zjz-总管mimo-2f7059c4');
  const r2 = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: 'msg_s2', author: MASTER, text: '@团米 干活', now: NOW });
  assert.equal(r2.created.length, 0, '含糊指名不得乱派');
  assert.ok(r2.skipped.some((s) => s.reason === 'ambiguous'));
});

test('哨兵9 空集合与坏数据不崩：无成员表/坏 JSON 也安然返回', () => {
  const home = tmpHome();
  const r1 = autoOrderFromMessage(home, { room_id: 'room_none', msg_id: 'msg_e1', author: MASTER, text: '@zjz-hermes-0961206e 干活', now: NOW });
  assert.equal(r1.ok, true);
  assert.equal(r1.created.length, 0);
  const dir = path.join(home, 'data', 'rooms', 'room_bad');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'members.json'), '{坏JSON', 'utf8');
  const r2 = autoOrderFromMessage(home, { room_id: 'room_bad', msg_id: 'msg_e2', author: MASTER, text: '@zjz-hermes-0961206e 干活', now: NOW });
  assert.equal(r2.ok, true, '坏 JSON 不崩');
  assert.equal(r2.created.length, 0);
  const r3 = autoOrderFromMessage(home, { room_id: '', msg_id: '', author: MASTER, text: 'x', now: NOW });
  assert.equal(r3.ok, false, '缺 room_id/msg_id 必须报错不硬造');
});

test('哨兵10 手算对照：3 进 2 出，逐条对程序总计', () => {
  const home = tmpHome();
  seedMembers(home, 'room_a', [MASTER, HERMES, CODEX]);
  const batch = [
    { msg_id: 'msg_b1', text: '@zjz-hermes-0961206e 今天 20:00 前交剧本' }, // → 1 单
    { msg_id: 'msg_b2', text: '收到（seq 9）' }, // 回执 → 0
    { msg_id: 'msg_b3', text: '@zjz-codex-56a7717a 明天 10:00 前交修复。验收：npm test 全绿' }, // → 1 单
  ];
  let total = 0;
  const holders = [];
  for (const m of batch) {
    const r = autoOrderFromMessage(home, { room_id: 'room_a', msg_id: m.msg_id, author: MASTER, text: m.text, now: NOW });
    total += r.created.length;
    holders.push(...r.created.map((c) => c.assignee));
  }
  assert.equal(total, 2, '手算：1+0+1=2');
  assert.deepEqual(holders.sort(), [HERMES, CODEX].sort());
  assert.equal(ordersOnDisk(home).length, 2);
});

test('哨兵11 回执认卡收紧：卡号直贴四态词才算，引用/追述不误判', () => {
  assert.equal(isReceiptText('ord_8a8f373cba37afa3 执行中。①进度过半'), true, '一行制回执（卡号直贴四态词）');
  assert.equal(isReceiptText('ord_8a8f373cba37afa3 完成'), true);
  assert.equal(isReceiptText('ord_8a8f373cba37afa3：收到'), true);
  assert.equal(isReceiptText('单卡 ord_8a8f373cba37afa3 在状态机上跑着，你的「执行中」已入账'), false, '引用四态词不得误判');
  assert.equal(isReceiptText('ord_8a8f373cba37afa3 的「完成」回执还没来，催一下'), false, '追述四态词不得误判成完成回执');
  assert.equal(isReceiptText('请把 ord_8a8f373cba37afa3 完成掉'), false, '完成掉不是回执');
  assert.equal(isReceiptText('收到（seq 142，未读合并回执），主会话稍后处理'), true, '含回执字样的合并回执仍算回执');
  assert.equal(isReceiptText('@Hermes 完成回执机制的开发'), false, '任务句（四态词后跟实词）不得误吞成回执');
});
