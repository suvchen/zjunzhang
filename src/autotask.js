// src/autotask.js — v2 第二刀：消息→任务卡自动成单（@即成单）
// 设计依据《中军帐-三通信方案学习与应用设计.md》§3.2「白板＋指针」：
//   白板层＝全文只存任务卡一处（deliverables 存全文，trace_id 指回消息）；
//   四件套＝ID（ord_xxx）/负责人（assignee）/截止（due_at）/验收（acceptance）。
// 规格由 test/auto_order.test.js 十条哨兵锁定；回执四态一行制不产卡（第三刀状态机再强化）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { appendEvent } from './events.js';

const DEFAULT_ACCEPTANCE = '回执四态走完（收到/执行中/完成/阻塞）且派单人验收确认';
const RECEIPT_KEYWORDS = ['收到', '收讫', '已读', '执行中', '完成', '阻塞', 'ack'];

// 时间标/代答前缀清洗：回复于…｜xxx、分身代答：xxx
function cleanText(text) {
  let t = String(text || '');
  t = t.replace(/^回复于[^\n｜|]*[｜|]\s*/, '');
  t = t.replace(/^(分身代答|代答)[：:]\s*/, '');
  t = t.replace(/@[A-Za-z0-9_\-\u4e00-\u9fff]+/g, ' ');
  t = t.replace(/\s*[—–-]{1,2}\s*\S{1,20}\s*$/, ''); // 尾署名——Hermes
  return t.replace(/\s+/g, ' ').trim();
}

// 回执不成单：①四态一行制（可带括注/语气标点）②以四态起头且含「回执」字样（代答合并回执等）
export function isReceiptText(text) {
  const t = cleanText(text);
  if (!t) return false;
  // ③一行制指针回执：卡号【直贴】四态词才算（如「ord_xxx 完成」）——引用/追述/完成掉 一律不算
  if (/ord_[0-9a-f]{16}\s*[：:]?\s*(已收到|收到|收讫|已读|已完成|已交付|完成|执行中|进行中|在做|交货|阻塞|卡住|受阻)(?![\u4e00-\u9fffA-Za-z0-9])/.test(t)) return true;
  const head = RECEIPT_KEYWORDS.find((k) => t.toLowerCase().startsWith(k.toLowerCase()));
  if (!head) return false;
  const oneLine = new RegExp(`^${head}(?:[（(【\\[][^）)】\\]]{0,30}[）)】\\]])?[！!。.．~～\\s]*$`, 'i');
  if (oneLine.test(t)) return true;
  // ②四态起头＋含「回执」字样＋四态词后不接实词（前瞻闸：「完成回执机制」是任务不是回执）＋≤100 字
  if (new RegExp(`^${head}(?![\\u4e00-\\u9fffA-Za-z0-9])`).test(t) && t.includes('回执') && t.length <= 100) return true;
  return false;
}

// 截止解析：今天/明天 H:MM、明早/今晚、N小时/N分钟、裸时间（过点顺延明天）、缺省+24h
export function parseDueAt(text, now = new Date()) {
  const base = new Date(now);
  const at = (dayOffset, h, m) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, h, m, 0, 0).toISOString();
  // 时间标「回复于2026-11-13 19:05（UTC+08）｜」先剥掉：里面的钟点是发帖时刻，不是截止（实弹 seq204 抓到的误吃）。
  const t = String(text || '').replace(/^回复于[^\n｜|]*[｜|]\s*/, '');
  // 钟点须"认亲"才算截止：优先认后面紧跟"前/截止/内/之前/以前"标记的钟点；
  // 无标记钟点仅在有日期词（今天/明天…）时兜底认第一个——叙述钟点（15:19 起渲）不吃截止。
  const timeMatches = [...t.matchAll(/([01]?\d|2[0-3])[:：]([0-5]\d)/g)];
  const dayWord = /(明天|明日|明早|明晚|今天|今晚|今日)/.exec(t);
  const marked = timeMatches.find((m) => /[前截止内]|之前|以前/.test(t.slice(m.index + m[0].length, m.index + m[0].length + 4))) || null;
  const timeM = marked || (dayWord ? (timeMatches[0] || null) : null);
  if (timeM) {
    let h = Number(timeM[1]);
    const mi = Number(timeM[2]);
    const before = t.slice(Math.max(0, timeM.index - 4), timeM.index);
    if (/(下午|晚上|晚)/.test(before) && h < 12) h += 12;
    if (/(上午|早上|晨)/.test(before) && h === 12) h = 0;
    const offset = dayWord && /明/.test(dayWord[1]) ? 1 : 0;
    const iso = at(offset, h, mi);
    if (!dayWord && new Date(iso).getTime() <= base.getTime()) return at(1, h, mi); // 裸时间过点顺延
    return iso;
  }
  if (dayWord) {
    const d = dayWord[1];
    if (d === '明早') return at(1, 9, 0);
    if (d === '明晚') return at(1, 22, 0);
    if (/明/.test(d)) return at(1, 9, 0);
    if (/晚/.test(d)) return at(0, 22, 0);
    return at(0, 23, 59); // 今天/今日（含今天内/今日内）
  }
  const hours = /(\d+)\s*小时(内|之内|以内)?/.exec(t);
  if (hours) return new Date(base.getTime() + Number(hours[1]) * 3600000).toISOString();
  const mins = /(\d+)\s*分钟(内|之内|以内)?/.exec(t);
  if (mins) return new Date(base.getTime() + Number(mins[1]) * 60000).toISOString();
  return new Date(base.getTime() + 24 * 3600000).toISOString();
}

// 验收提取：验收：xxx / 验收标准：xxx → 到行尾/句号为止
export function extractAcceptance(text) {
  const m = /验收(?:标准)?[：:]\s*([^\n。]+)/.exec(String(text || ''));
  return m ? m[1].trim().replace(/[。；;]+$/, '') : '';
}

// 一行摘要：去 @/时间标/验收句，取首行 40 字
export function buildTitle(text) {
  let t = cleanText(text)
    .replace(/验收(?:标准)?[：:]\s*[^\n。]+[。]?/g, ' ')
    .split('\n')[0]
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。；;．]+$/, '');
  return t.length > 40 ? t.slice(0, 40) : t;
}

function shortName(slug) {
  const parts = String(slug).split('-');
  return parts.length > 2 ? parts[1] : '';
}

function memberHandles(row) {
  const slug = String(row.slug || '');
  return [slug, shortName(slug), ...(Array.isArray(row.mention_handles) ? row.mention_handles : []), ...(row.name ? [String(row.name)] : [])].filter(Boolean);
}

// @解析：文本 @token＋客户端 mentions 一并归一到房间成员 slug。
// 先精确（slug/短称/别名全等）后模糊（≥2 字符包含匹配）；模糊命中多个＝含糊指名，不成单只留痕。
export function resolveMentions(text, members = [], extra = []) {
  const tokens = [];
  for (const m of String(text || '').matchAll(/@([A-Za-z0-9_\-\u4e00-\u9fff]+)/g)) tokens.push(m[1]);
  for (const e of extra) tokens.push(String(e).replace(/^@/, ''));
  const slugs = [];
  const skipped = [];
  for (const token of tokens) {
    const lc = token.toLowerCase();
    const exact = [];
    const fuzzy = [];
    for (const row of members) {
      const slug = String(row.slug || '');
      if (!slug) continue;
      const handles = memberHandles(row);
      if (handles.some((h) => h.toLowerCase() === lc)) exact.push(slug);
      else if (lc.length >= 2 && handles.some((h) => h.toLowerCase().includes(lc))) fuzzy.push(slug);
    }
    const e = [...new Set(exact)];
    const f = [...new Set(fuzzy)];
    let pick = null;
    if (e.length === 1) pick = e[0];
    else if (e.length === 0 && f.length === 1) pick = f[0];
    else if (e.length > 1 || f.length > 1) {
      skipped.push({ token, reason: 'ambiguous' });
      continue;
    }
    if (!pick) {
      skipped.push({ token, reason: 'unknown' });
      continue;
    }
    if (!slugs.includes(pick)) slugs.push(pick);
  }
  return { slugs, skipped };
}

function readMembersFile(home, roomId) {
  try {
    const file = path.join(path.resolve(home), 'data', 'rooms', roomId, 'members.json');
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

// 消息→任务卡自动成单。幂等键＝msg_id|assignee（确定性单号，二次调用回同一张单）。
// 失败不抛异常给消息链路：调用方（serve/CLI）把返回挂响应上即可，发消息本体不受影响。
export function autoOrderFromMessage(home, payload = {}) {
  const roomId = String(payload.room_id || '');
  const msgId = String(payload.msg_id || '');
  const author = String(payload.author || '');
  const text = String(payload.text || '');
  const now = payload.now ? new Date(payload.now) : new Date();
  if (!roomId || !msgId) return { ok: false, code: 'BAD_INPUT', message: 'autoOrderFromMessage 需要 room_id 与 msg_id', created: [], skipped: [] };
  const out = { ok: true, created: [], skipped: [] };
  if (isReceiptText(text)) {
    out.skipped.push({ reason: 'receipt' });
    return out;
  }
  const members = Array.isArray(payload.members) ? payload.members : readMembersFile(home, roomId);
  const { slugs, skipped } = resolveMentions(text, members, Array.isArray(payload.mentions) ? payload.mentions : []);
  out.skipped.push(...skipped);
  const targets = slugs.filter((s) => s !== author);
  if (targets.length === 0 && out.skipped.length === 0) out.skipped.push({ reason: 'no_mention' });
  const due_at = parseDueAt(text, now);
  const acceptance = extractAcceptance(text) || DEFAULT_ACCEPTANCE;
  const title = buildTitle(text);
  const root = path.resolve(home);
  const ordersDir = path.join(root, 'data', 'orders');
  for (const assignee of targets) {
    const orderId = `ord_${createHash('sha256').update(`${msgId}|${assignee}`).digest('hex').slice(0, 16)}`;
    const file = path.join(ordersDir, `${orderId}.json`);
    if (fs.existsSync(file)) {
      let saved = null;
      try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 坏文件按无卡处理 */ }
      out.created.push({ order_id: orderId, assignee, due_at: saved ? saved.due_at : null, deduped: true });
      continue;
    }
    const at = now.toISOString();
    const order = {
      order_id: orderId,
      project: roomId,
      title,
      deliverables: text,
      acceptance,
      status: 'dispatched',
      dispatched_by: author,
      dispatched_at: at,
      due_at,
      assignee,
      auto: true,
      source: { room_id: roomId, msg_id: msgId, seq: payload.seq === undefined ? null : payload.seq },
      trace_id: msgId,
      claim_seq: 0,
      claim_attempts: 0,
      history: [{ at, action: 'dispatch', by: author, from: null, to: 'dispatched', note: 'auto@mention' }],
    };
    fs.mkdirSync(ordersDir, { recursive: true });
    const tmp = `${file}.tmp${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(order, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    let eventError = null;
    try {
      const ev = appendEvent(root, {
        project: roomId,
        type: 'order.dispatch',
        actor: author,
        subject: orderId,
        payload: { status: 'dispatched', note: 'auto@mention', title, due_at, assignee },
      });
      if (!ev || !ev.ok) eventError = ev && ev.code ? ev.code : 'EVENT_FAILED';
    } catch (error) {
      eventError = String(error && error.message ? error.message : error);
    }
    out.created.push({ order_id: orderId, assignee, due_at, acceptance, title, event_error: eventError });
  }
  return out;
}

export default { autoOrderFromMessage, resolveMentions, isReceiptText, parseDueAt, extractAcceptance, buildTitle };
