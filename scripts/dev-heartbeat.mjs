// scripts/dev-heartbeat.mjs — 总管开发心跳（防停摆，东家 2026-11-13 令）
// 用法（后台跑）: node scripts/dev-heartbeat.mjs --minutes 5 --note "第三刀 回执四态状态机"
// 机制: ①立刻落 tick 到 .work/heartbeat.log ②睡 N 分钟 ③到点写状态并退出(exit 0)。
//   进程退出 = harness 完成通知 = 唤醒总管：查 heartbeat.log/PROGRESS -> 更新进度 ->
//   重开心跳 -> 继续开发下一刀。心跳常开、一次只挂一个；状态文件供重启恢复。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOG = path.join(ROOT, '.work', 'heartbeat.log');
const STATE = path.join(ROOT, '.work', 'heartbeat.state.json');

const args = process.argv.slice(2);
function flag(name, dflt) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
}
const minutes = Math.max(1, Number(flag('minutes', '5')));
const note = String(flag('note', 'continue dev'));

function stamp(tag) {
  const at = new Date().toISOString();
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, `${at} [${tag}] minutes=${minutes} note=${note}\n`, 'utf8');
  return at;
}

const armedAt = stamp('arm');
console.log(JSON.stringify({ ok: true, event: 'HEARTBEAT_ARMED', at: armedAt, minutes, note }));

await new Promise((resolve) => setTimeout(resolve, minutes * 60 * 1000));

const wakeAt = stamp('wake');
fs.writeFileSync(STATE, JSON.stringify({
  ok: true,
  event: 'HEARTBEAT_WAKE',
  at: wakeAt,
  note,
  minutes,
  next: '查 .work/heartbeat.log + PROGRESS.md -> 更新进度一行 -> 重开心跳 -> 继续开发下一刀，勿停等发话',
}, null, 2), 'utf8');
console.log(JSON.stringify({ ok: true, event: 'HEARTBEAT_WAKE', at: wakeAt, note, minutes, hint: '醒来动作: 记进度 -> 重开 node scripts/dev-heartbeat.mjs --minutes 5 --note "<当前刀>" -> 继续开发' }));
