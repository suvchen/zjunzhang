// src/whiteboard.js — v2 第五刀：白板治理（摘要压缩/卡片压缩/快照/字段权限/过期清理）
// 设计依据《中军帐-三通信方案学习与应用设计.md》§3.2 治理层＋§3.3 量化表（日 token 降一个量级）。
// 铁律：①全文只存一处——房间原文在 messages.jsonl 不动，摘要只留一行摘录＋指针；
//   ②压缩前自动快照留原文 ③过期清理只清残件/陈旧登记，不碰任何进程（E16 红线）。
// 规格由 test/whiteboard.test.js 8 哨兵锁定。
import fs from 'node:fs';
import path from 'node:path';

const EXCERPT_LEN = 40;
const COMPRESS_HEAD_LEN = 80;
const KEEP_EDGES = 2; // history/receipts 收头尾各 2 条
const CHANNEL_STALE_MS = 30 * 60 * 1000;
const CHILD_STALE_MS = 24 * 60 * 60 * 1000;

function root(home) {
  return path.resolve(home);
}

function ordersDir(home) {
  return path.join(root(home), 'data', 'orders');
}

function readCardFiles(home) {
  const dir = ordersDir(home);
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const card = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (card && card.order_id) out.push(card);
    } catch { /* 坏卡跳过 */ }
  }
  return out;
}

function writeCardFile(home, card) {
  const dir = ordersDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${card.order_id}.json`);
  const tmp = `${file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(card, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function readJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

// ①房间历史摘要：一行摘录＋指针，原文一字不动（全文只存 messages.jsonl 一处）
export function summarizeHistory(home, payload = {}) {
  const roomId = String(payload.room_id || payload.roomId || '');
  const keepRecent = Number(payload.keep_recent ?? 20);
  const dir = path.join(root(home), 'data', 'rooms', roomId);
  const rows = [];
  try {
    for (const line of fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line);
        if (m && m.seq !== undefined) rows.push(m);
      } catch { /* 坏行跳过 */ }
    }
  } catch { /* 无历史 */ }
  rows.sort((a, b) => Number(a.seq) - Number(b.seq));
  const participants = {};
  for (const m of rows) participants[m.author] = (participants[m.author] || 0) + 1;
  const recent = rows.slice(-Math.max(0, keepRecent)).map((m) => ({ seq: m.seq, author: m.author, excerpt: oneLine(m.text).slice(0, EXCERPT_LEN) }));
  const summary = {
    generated_at: new Date().toISOString(),
    room_id: roomId,
    total: rows.length,
    participants,
    oldest_seq: rows.length ? rows[0].seq : null,
    newest_seq: rows.length ? rows[rows.length - 1].seq : null,
    recent,
  };
  const summaryPath = path.join(dir, 'summary.json');
  writeJson(summaryPath, summary);
  return { ok: true, ...summary, summary_path: summaryPath };
}

// ③快照：全卡落盘（回放评测/压缩前留档）
export function snapshotCards(home, payload = {}) {
  const now = payload.now ? new Date(payload.now) : new Date();
  const cards = readCardFiles(home);
  const stamp = now.toISOString().replace(/[:]/g, '-');
  const file = path.join(root(home), 'data', 'whiteboard', 'snapshots', `${stamp}.json`);
  writeJson(file, { generated_at: now.toISOString(), count: cards.length, cards });
  return { ok: true, path: file, count: cards.length };
}

function compressArray(arr) {
  if (!Array.isArray(arr) || arr.length <= KEEP_EDGES * 2) return arr || [];
  return [...arr.slice(0, KEEP_EDGES), ...arr.slice(-KEEP_EDGES)];
}

// ②卡片压缩：闭单超期收体量——全文收头、history/receipts 收头尾、compressed_counts 记账；
//   压缩前自动快照留原文；新鲜/未闭/已压的不动（幂等）。
export function compressCards(home, payload = {}) {
  const now = payload.now ? new Date(payload.now) : new Date();
  const keepDays = Number(payload.keep_days ?? 30);
  const snapshot = snapshotCards(home, { now });
  const compressed = [];
  let skipped = 0;
  for (const card of readCardFiles(home)) {
    const fresh = !card.closed_at || (now.getTime() - new Date(card.closed_at).getTime()) <= keepDays * 86400000;
    if (card.status !== 'closed' || fresh || card.compressed) { skipped += 1; continue; }
    card.compressed_counts = {
      deliverables_len: String(card.deliverables || '').length,
      history: Array.isArray(card.history) ? card.history.length : 0,
      receipts: Array.isArray(card.receipts) ? card.receipts.length : 0,
    };
    card.deliverables = String(card.deliverables || '').slice(0, COMPRESS_HEAD_LEN) + '…';
    card.history = compressArray(card.history);
    card.receipts = compressArray(card.receipts);
    card.compressed = true;
    writeCardFile(home, card);
    compressed.push(card.order_id);
  }
  return { ok: true, snapshot_path: snapshot.path, compressed, skipped };
}

// ⑤过期清理：tmp 残件＋陈旧通道/子进程登记（只清登记，不碰任何进程——E16 红线）
export function cleanupExpired(home, payload = {}) {
  const now = payload.now ? new Date(payload.now) : new Date();
  const removed = { tmp: [], channels: [], children: [] };
  const walk = (dir, depth) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) { walk(full, depth + 1); continue; }
      if (/\.tmp\d*$/.test(name)) {
        try { fs.unlinkSync(full); removed.tmp.push(path.relative(path.join(root(home), 'data'), full)); } catch { /* 残件删不掉不拦 */ }
      }
    }
  };
  walk(path.join(root(home), 'data'), 0);
  const channelsFile = path.join(root(home), 'data', 'wake', 'channels.json');
  const channels = readJson(channelsFile, null);
  if (channels && typeof channels === 'object') {
    for (const [slug, ts] of Object.entries(channels)) {
      if (now.getTime() - Number(ts) > CHANNEL_STALE_MS) {
        delete channels[slug];
        removed.channels.push(slug);
      }
    }
    writeJson(channelsFile, channels);
  }
  const childrenFile = path.join(root(home), 'data', 'wake', 'children.json');
  const children = readJson(childrenFile, null);
  if (children && typeof children === 'object') {
    for (const [slug, row] of Object.entries(children)) {
      const started = row && row.started_at ? new Date(row.started_at).getTime() : 0;
      if (now.getTime() - started > CHILD_STALE_MS) {
        delete children[slug];
        removed.children.push(slug);
      }
    }
    writeJson(childrenFile, children);
  }
  return { ok: true, removed };
}

// ④字段权限＋版本号：白板改卡分权——title/acceptance/due_at 仅派单人；progress_note 归负责人/派单人；
//   状态机字段（status/assignee/escalated_at…）不归白板改（BAD_INPUT），越权 FORBIDDEN。
const FIELD_OWNERS = {
  title: 'dispatcher',
  acceptance: 'dispatcher',
  due_at: 'dispatcher',
  progress_note: 'either',
};

export function updateCard(home, payload = {}) {
  const orderId = String(payload.order_id || '');
  const slug = String(payload.slug || '');
  const patch = payload.patch && typeof payload.patch === 'object' ? payload.patch : {};
  const file = path.join(ordersDir(home), `${orderId}.json`);
  if (!fs.existsSync(file)) return { ok: false, code: 'NOT_FOUND', message: '任务卡不存在' };
  const card = JSON.parse(fs.readFileSync(file, 'utf8'));
  const isDispatcher = card.dispatched_by === slug;
  const isAssignee = card.assignee === slug;
  for (const field of Object.keys(patch)) {
    const owner = FIELD_OWNERS[field];
    if (!owner) return { ok: false, code: 'BAD_INPUT', message: `白板改卡不得越权改状态机字段：${field}`, field };
    if (owner === 'dispatcher' && !isDispatcher) return { ok: false, code: 'FORBIDDEN', message: `字段 ${field} 仅派单人可改`, field };
    if (owner === 'either' && !isDispatcher && !isAssignee) return { ok: false, code: 'FORBIDDEN', message: `字段 ${field} 仅派单人/负责人可改`, field };
  }
  const at = new Date().toISOString();
  for (const [field, value] of Object.entries(patch)) card[field] = value;
  card.version = Number(card.version || 0) + 1;
  card.history = Array.isArray(card.history) ? card.history : [];
  card.history.push({ at, action: 'whiteboard.update', by: slug, from: null, to: null, note: Object.keys(patch).join(',') });
  writeCardFile(home, card);
  return { ok: true, order_id: orderId, version: card.version, fields: Object.keys(patch) };
}

export default { summarizeHistory, snapshotCards, compressCards, cleanupExpired, updateCard };
