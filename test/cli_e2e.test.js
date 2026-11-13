// E51 常驻哨兵：接线改动必须有端到端覆盖（语法检查≠可执行）。
// 真跑 bin/zjz.mjs 全路径两条链：①@成单→指针回执认卡 ②whiteboard 五命令（含越权拦）。
// 来历：第二刀实弹抓漏 E51（漏 import 语法检查照绿）——冒烟从 .work/tmp 游击件焊成常驻回归网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'zjz.mjs');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zjz-e2e-'));
}

function run(home, args) {
  const r = spawnSync(process.execPath, [CLI, '--home', home, ...args], { encoding: 'utf8' });
  const out = String(r.stdout || '');
  let json = null;
  try { json = JSON.parse(out.trim()); } catch {
    const i = out.indexOf('{');
    const j = out.lastIndexOf('}');
    if (i >= 0 && j > i) { try { json = JSON.parse(out.slice(i, j + 1)); } catch { /* 输出坏 */ } }
  }
  return { json, out };
}

function findSlug(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.slug === 'string' && obj.slug.startsWith('zjz-')) return obj.slug;
  for (const v of Object.values(obj)) {
    const hit = findSlug(v);
    if (hit) return hit;
  }
  return null;
}

function findMatch(obj, re) {
  if (!obj || typeof obj !== 'object') return null;
  for (const v of Object.values(obj)) {
    if (typeof v === 'string' && re.test(v)) return v;
    const hit = findMatch(v, re);
    if (hit) return hit;
  }
  return null;
}

test('E51-A CLI 全链：建人建房→@成单→指针回执认卡 done', () => {
  const home = tmpHome();
  const idA = run(home, ['identity', 'new', '--name', '甲']);
  const slugA = findSlug(idA.json);
  assert.ok(idA.json && idA.json.ok && slugA, `identity new 甲：${idA.out}`);
  const mk = run(home, ['--slug', slugA, 'new', '--name', 'e2e房']);
  const roomId = findMatch(mk.json, /^room_/);
  const invite = findMatch(mk.json, /^ZJZ-/);
  assert.ok(mk.json && mk.json.ok && roomId && invite, `建房：${mk.out}`);
  const idB = run(home, ['identity', 'new', '--name', '乙']);
  const slugB = findSlug(idB.json);
  assert.ok(idB.json && idB.json.ok && slugB && slugB !== slugA, `identity new 乙：${idB.out}`);
  assert.ok(run(home, ['--slug', slugB, 'join', invite]).json, '乙入房');

  const s1 = run(home, ['--slug', slugA, 'send', `@${slugB} 今天 22:00 前交活。验收：活好`, '--room', roomId]);
  const auto = s1.json && s1.json.auto_orders;
  assert.ok(s1.json && s1.json.ok && auto && auto.ok, `派单：${s1.out}`);
  assert.equal(auto.created.length, 1, `应成单一张：${JSON.stringify(auto)}`);
  assert.equal(auto.created[0].assignee, slugB);
  const orderId = auto.created[0].order_id;
  assert.match(orderId, /^ord_[0-9a-f]{16}$/);

  const s2 = run(home, ['--slug', slugB, 'send', `${orderId} 完成`, '--room', roomId]);
  const rc = s2.json && s2.json.receipt;
  assert.ok(s2.json && s2.json.ok && rc && rc.ok, `回执：${s2.out}`);
  assert.equal(rc.order_id, orderId, '回执认回同一张卡');
  assert.equal(rc.state, 'done');
});

test('E51-B CLI whiteboard 五命令：摘要/快照/压缩/改卡分权/清理', () => {
  const home = tmpHome();
  const ordersDir = path.join(home, 'data', 'orders');
  fs.mkdirSync(ordersDir, { recursive: true });
  fs.writeFileSync(path.join(ordersDir, 'ord_a1a1a1a1a1a1a1a1.json'), JSON.stringify({
    order_id: 'ord_a1a1a1a1a1a1a1a1',
    project: 'room_a',
    title: '出活',
    deliverables: 'x'.repeat(200),
    acceptance: '能用',
    status: 'closed',
    dispatched_by: 'zjz-甲-00000001',
    assignee: 'zjz-乙-00000002',
    closed_at: '2026-07-01T10:00:00+08:00',
    receipt_state: 'done',
    receipts: [1, 2, 3, 4, 5].map((i) => ({ at: '2026-07-01T10:00:00+08:00', by: 'zjz-乙-00000002', state: 'received', note: `r${i}` })),
    history: [1, 2, 3, 4, 5, 6].map((i) => ({ at: '2026-07-01T10:00:00+08:00', action: `h${i}`, by: 'zjz-乙-00000002' })),
  }, null, 2), 'utf8');
  const roomDir = path.join(home, 'data', 'rooms', 'room_a');
  fs.mkdirSync(roomDir, { recursive: true });
  fs.writeFileSync(path.join(roomDir, 'messages.jsonl'), [1, 2, 3, 4, 5].map((i) => JSON.stringify({ seq: i, id: `msg_${i}`, author: 'zjz-甲-00000001', ts: '2026-11-13T10:00:00+08:00', text: `第${i}条消息正文`, sig: 'x' })).join('\n') + '\n', 'utf8');

  const s = run(home, ['whiteboard', 'summarize', '--room', 'room_a', '--keep-recent', '2']);
  assert.ok(s.json && s.json.ok && s.json.total === 5 && s.json.recent.length === 2, `summarize：${s.out}`);
  const snap = run(home, ['whiteboard', 'snapshot']);
  assert.ok(snap.json && snap.json.ok && snap.json.count === 1 && fs.existsSync(snap.json.path), `snapshot：${snap.out}`);
  const c = run(home, ['whiteboard', 'compress', '--keep-days', '30']);
  assert.ok(c.json && c.json.ok && c.json.compressed.length === 1, `compress：${c.out}`);
  const card = JSON.parse(fs.readFileSync(path.join(ordersDir, 'ord_a1a1a1a1a1a1a1a1.json'), 'utf8'));
  assert.equal(card.compressed, true);
  assert.equal(card.deliverables.length, 81);
  assert.equal(card.compressed_counts.deliverables_len, 200);
  const u = run(home, ['--slug', 'zjz-甲-00000001', 'whiteboard', 'update', 'ord_a1a1a1a1a1a1a1a1', '--patch', '{"title":"新题"}']);
  assert.ok(u.json && u.json.ok && u.json.version === 1, `update 放行：${u.out}`);
  const u2 = run(home, ['--slug', 'zjz-乙-00000002', 'whiteboard', 'update', 'ord_a1a1a1a1a1a1a1a1', '--patch', '{"title":"越权"}']);
  assert.equal(u2.json && u2.json.code, 'FORBIDDEN', `越权必须拦：${u2.out}`);
  const cl = run(home, ['whiteboard', 'cleanup']);
  assert.ok(cl.json && cl.json.ok && cl.json.removed, `cleanup：${cl.out}`);
});
