// src/receipt.js — v2 第三刀：回执四态状态机（收到/执行中/完成/阻塞）
// 规格（test/receipt_state.test.js 8 哨兵锁定）：
//   ①回执一行制认卡：文本带 ord_xxx 直认；无卡号则 reply_to 经 trace_id/source.msg_id 认卡；
//   ②状态机强制流转：null→任意；received→{in_progress,done,blocked}；in_progress→{done,blocked}；
//     blocked→{in_progress,done}；done→终态。同态幂等（updated:false）；非法一律 BAD_STATE 不改库；
//   ③未回执（未到 done）不可结单——见 core.closeOrder 的 NO_RECEIPT 闸；
//   ④超时升级改派：过期未完成 → escalated_at 留痕＋负责人清空回 dispatched（reassign_from 留旧人）。
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent } from './events.js';

const STATE_KEYWORDS = [
  ['received', ['收到', '收讫', '已读']],
  ['in_progress', ['执行中', '进行中', '在做']],
  ['done', ['完成', '已交付', '交货']],
  ['blocked', ['阻塞', '卡住', '受阻']],
];

const LEGAL = {
  received: ['received', 'in_progress', 'done', 'blocked'],
  in_progress: ['in_progress', 'done', 'blocked'],
  blocked: ['blocked', 'in_progress', 'done'],
  done: ['done'],
};

function ordersDir(home) {
  return path.join(path.resolve(home), 'data', 'orders');
}

function writeOrderFile(home, order) {
  const dir = ordersDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${order.order_id}.json`);
  const tmp = `${file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(order, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// 四态关键词：文本里最先出现者胜（同位按表序）；没有关键词＝不是回执
export function parseReceiptState(text) {
  const t = String(text || '');
  let best = null;
  for (const [state, words] of STATE_KEYWORDS) {
    for (const w of words) {
      const i = t.indexOf(w);
      if (i >= 0 && (best === null || i < best.index)) best = { state, index: i };
    }
  }
  return best ? best.state : null;
}

// 认卡两路：①文本 ord 号 ②reply_to 经 trace_id/source.msg_id（取 dispatched_at 最新一张）
export function findOrderForReceipt(home, { text, reply_to } = {}) {
  const dir = ordersDir(home);
  const m = /ord_[0-9a-f]{16}/.exec(String(text || ''));
  if (m) {
    const file = path.join(dir, `${m[0]}.json`);
    if (!fs.existsSync(file)) return null;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  }
  const trace = String(reply_to || '');
  if (!trace || !fs.existsSync(dir)) return null;
  let best = null;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    let order = null;
    try { order = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!order || !order.order_id) continue;
    if (order.trace_id === trace || (order.source && order.source.msg_id === trace)) {
      const key = `${order.dispatched_at || ''}|${order.order_id}`;
      if (!best || key > best.key) best = { order, key };
    }
  }
  return best ? best.order : null;
}

// 回执 done 对应工单"已交付"：把 dispatched/claimed 自动推到 delivered，
// 派单人验收（accept）与结单（close）闸才走得动（实弹抓到双轨脱节后立案）。
function advanceOnDone(order) {
  if (order.receipt_state === 'done' && (order.status === 'dispatched' || order.status === 'claimed')) {
    const at = new Date().toISOString();
    const from = order.status;
    order.status = 'delivered';
    order.delivered_at = at;
    order.history = Array.isArray(order.history) ? order.history : [];
    order.history.push({ at, action: 'deliver', by: order.assignee || 'system', from, to: 'delivered', note: 'receipt:done 自动交付' });
    return true;
  }
  return false;
}

// 回执入账：认卡→状态机校验→落 receipt_state/receipts/history＋事件。认不到卡只留痕不落账。
export function applyReceipt(home, payload = {}) {
  const text = String(payload.text || '');
  const author = String(payload.author || '');
  const now = payload.now ? new Date(payload.now) : new Date();
  const state = parseReceiptState(text);
  if (!state) return { ok: false, code: 'BAD_INPUT', message: '回执缺四态关键词（收到/执行中/完成/阻塞）', updated: false };
  const order = findOrderForReceipt(home, { text, reply_to: payload.reply_to });
  if (!order) return { ok: true, skipped: 'no_order', updated: false };
  const previous = order.receipt_state || null;
  const legal = previous === null ? true : (LEGAL[previous] || []).includes(state);
  if (!legal) {
    return { ok: false, code: 'BAD_STATE', message: `回执状态 ${previous} 不可转 ${state}`, order_id: order.order_id, previous, state, updated: false };
  }
  if (previous === state) {
    // 同态幂等：不重复记账，但若 done 落账时没联动交付（历史掉账），重放顺手自愈。
    const healed = advanceOnDone(order);
    if (healed) writeOrderFile(home, order);
    return { ok: true, order_id: order.order_id, state, previous, updated: false, idempotent: true, advanced: healed };
  }
  const at = now.toISOString();
  order.receipt_state = state;
  order.receipts = Array.isArray(order.receipts) ? order.receipts : [];
  order.receipts.push({ at, by: author, state, msg_id: payload.msg_id === undefined ? null : String(payload.msg_id), note: text.slice(0, 200) });
  order.history = Array.isArray(order.history) ? order.history : [];
  order.history.push({ at, action: `receipt:${state}`, by: author, from: previous, to: state, note: '' });
  const advanced = advanceOnDone(order);
  writeOrderFile(home, order);
  let eventError = null;
  try {
    const ev = appendEvent(path.resolve(home), {
      project: order.project || 'default',
      type: `order.receipt.${state}`,
      actor: author,
      subject: order.order_id,
      payload: { previous, state },
    });
    if (!ev || !ev.ok) eventError = ev && ev.code ? ev.code : 'EVENT_FAILED';
  } catch (error) {
    eventError = String(error && error.message ? error.message : error);
  }
  return { ok: true, order_id: order.order_id, state, previous, updated: true, advanced, event_error: eventError };
}

// 超时升级改派：过期（due_at<now）＋未到 done＋未升级过 → 留痕＋负责人清空回 dispatched 可改派。幂等。
export function escalateOverdue(home, payload = {}) {
  const now = payload.now ? new Date(payload.now) : new Date();
  const dir = ordersDir(home);
  const escalated = [];
  if (!fs.existsSync(dir)) return { ok: true, escalated };
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    let order = null;
    try { order = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!order || !order.order_id) continue;
    if (!['dispatched', 'claimed'].includes(order.status)) continue;
    if (order.receipt_state === 'done') continue;
    if (order.escalated_at) continue;
    if (!order.due_at || new Date(order.due_at).getTime() >= now.getTime()) continue;
    const at = now.toISOString();
    const prevStatus = order.status;
    const prevAssignee = order.assignee === undefined ? null : order.assignee;
    order.escalated_at = at;
    order.reassign_from = prevAssignee;
    order.assignee = null;
    order.status = 'dispatched';
    order.history = Array.isArray(order.history) ? order.history : [];
    order.history.push({ at, action: 'escalate', by: 'system', from: prevStatus, to: 'dispatched', note: `due_at ${order.due_at} 未完成，升级改派（原负责人留痕 reassign_from）` });
    writeOrderFile(home, order);
    try {
      appendEvent(path.resolve(home), {
        project: order.project || 'default',
        type: 'order.escalate',
        actor: 'system',
        subject: order.order_id,
        payload: { due_at: order.due_at, reassign_from: prevAssignee },
      });
    } catch { /* 事件失败不拦升级 */ }
    escalated.push({ order_id: order.order_id, reassign_from: prevAssignee, due_at: order.due_at });
  }
  return { ok: true, escalated };
}

export default { parseReceiptState, findOrderForReceipt, applyReceipt, escalateOverdue };
