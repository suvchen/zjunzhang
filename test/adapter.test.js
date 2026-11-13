// adapter 层红测（总管 2026-11-12）：消息必达课题 L2 规格锁死
// 规格：①超时≠失败不计熔断 ②失败必落证（exit/errno/stderr）③熔断半开自愈（退避后可重试）④成功即清零
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { adapter } from '../src/adapter.js';

function tmpHome() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'zjz-adapter-test-'));
  fs.mkdirSync(path.join(h, 'data', 'members'), { recursive: true });
  fs.writeFileSync(path.join(h, 'data', 'members', 'zjz-test-agent.json'), JSON.stringify({
    slug: 'zjz-test-agent', adapter_kind: 'spawn',
    argv: ['node', '-e', 'setTimeout(()=>{},10000)', '{task}'],
    cooldown_ms: 0, max_consecutive: 2, timeout_ms: 500,
  }, null, 2));
  return h;
}
function tmpHomeFail() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'zjz-adapter-test-'));
  fs.mkdirSync(path.join(h, 'data', 'members'), { recursive: true });
  fs.writeFileSync(path.join(h, 'data', 'members', 'zjz-test-agent.json'), JSON.stringify({
    slug: 'zjz-test-agent', adapter_kind: 'spawn',
    argv: ['X:/definitely/not/exist/agent.exe', '{task}'],
    cooldown_ms: 0, max_consecutive: 2, timeout_ms: 5000,
  }, null, 2));
  return h;
}
function readState(h) {
  return JSON.parse(fs.readFileSync(path.join(h, 'data', 'adapters', 'zjz-test-agent.state.json'), 'utf8'));
}

test('① 超时＝进程已起但慢，不得计入连续失败', () => {
  const h = tmpHome();
  const r = adapter.run(h, { slug: 'zjz-test-agent', task: 't1' });
  assert.equal(r.status, 'timeout');
  assert.equal(r.spawned, true);
  const st = readState(h);
  assert.equal(st.consecutive_failures, 0, `超时不应计失败，实际 ${st.consecutive_failures}`);
});

test('② 真 spawn 失败必须留证（errno/exit/message）且计失败', () => {
  const h = tmpHomeFail();
  const r = adapter.run(h, { slug: 'zjz-test-agent', task: 't2' });
  assert.equal(r.status, 'spawn_failed');
  assert.ok(r.errno !== undefined || r.code, '必须带 errno/code 证据');
  assert.ok(r.message, '必须带错误信息');
  assert.ok(r.task_file, '必须带 task_file 溯源');
  const st = readState(h);
  assert.equal(st.consecutive_failures, 1, '真失败应计 1');
});

test('③ 熔断半开自愈：到上限后退避期满允许重试（不再 41ms 速拒锁死）', () => {
  const h = tmpHomeFail();
  adapter.run(h, { slug: 'zjz-test-agent', task: 't3' });
  adapter.run(h, { slug: 'zjz-test-agent', task: 't4' });
  // 连续失败 2 次＝达上限
  let st = readState(h);
  assert.equal(st.consecutive_failures, 2);
  // 立即再跑＝应拒（闭合态）
  let r = adapter.run(h, { slug: 'zjz-test-agent', task: 't5' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ADAPTER_MAX_CONSECUTIVE');
  // 把上次尝试时间拨回退避窗口之外＝半开探测应放行
  st = readState(h);
  st.last_spawn_at = Date.now() - 11 * 60 * 1000;
  fs.writeFileSync(path.join(h, 'data', 'adapters', 'zjz-test-agent.state.json'), JSON.stringify(st));
  r = adapter.run(h, { slug: 'zjz-test-agent', task: 't6' });
  assert.equal(r.ok, true, '退避期满应放行半开探测');
  assert.equal(r.status, 'spawn_failed', '探测跑真拉起（失败也行，但必须真跑）');
});

test('④ 成功一次即清零连续失败', () => {
  const h = tmpHome();
  // 先造一次真失败
  fs.writeFileSync(path.join(h, 'data', 'members', 'zjz-test-agent.json'), JSON.stringify({
    slug: 'zjz-test-agent', adapter_kind: 'spawn', argv: ['X:/nope.exe', '{task}'], cooldown_ms: 0, max_consecutive: 3, timeout_ms: 5000,
  }));
  adapter.run(h, { slug: 'zjz-test-agent', task: 'x1' });
  assert.equal(readState(h).consecutive_failures, 1);
  // 换成秒回命令＝成功
  fs.writeFileSync(path.join(h, 'data', 'members', 'zjz-test-agent.json'), JSON.stringify({
    slug: 'zjz-test-agent', adapter_kind: 'spawn', argv: ['node', '-e', 'process.exit(0)', '{task}'], cooldown_ms: 0, max_consecutive: 3, timeout_ms: 5000,
  }));
  const r = adapter.run(h, { slug: 'zjz-test-agent', task: 'x2' });
  assert.equal(r.status, 'spawned');
  assert.equal(readState(h).consecutive_failures, 0);
});
