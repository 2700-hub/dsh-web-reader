/**
 * 管道登记表检查。
 *
 * 管道 = 一条「把 DOM 变成朗读」的路径（手动点击 / 自动新回合 / 同回合追加 / 老版本兜底）。
 * 登记表在 userscript 的 `PIPELINES` 常量里，状态只有三种：
 *   active 正式；temp 探索期临时（发版守卫拒绝）；legacy 保留到 until。
 *
 * 这里只检查登记表自身是否合法；发版拦截在 scripts/release.mjs。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReader } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(root, 'dsh-web-reader.user.js'), 'utf8');
const { window } = loadReader();
const PIPES = window.__dshPipelines;

function functionNames(src) {
  return new Set([...src.matchAll(/function ([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
}

export function validatePipelines(pipes, src) {
  const errors = [];
  const names = functionNames(src);
  const entries = Object.entries(pipes || {});
  if (!entries.length) return ['登记表为空'];
  let active = 0;
  for (const [name, p] of entries) {
    if (!p || typeof p !== 'object') { errors.push(`${name}: 不是对象`); continue; }
    if (p.status === 'active') active += 1;
    if (!['active', 'temp', 'legacy'].includes(p.status)) errors.push(`${name}: 状态 ${p.status} 非法`);
    if (!p.entry) errors.push(`${name}: 缺 entry`);
    else if (!names.has(p.entry)) errors.push(`${name}: entry ${p.entry} 在脚本里不存在`);
    if (p.status === 'temp' && !p.decide) errors.push(`${name}: temp 必须写 decide（拍板时要定什么）`);
    if (p.status === 'legacy') {
      if (!/^\d+\.\d+\.\d+$/.test(p.until || '')) errors.push(`${name}: legacy 必须写 until x.y.z`);
      if (!p.note && !p.why) errors.push(`${name}: legacy 要写为什么保留`);
    }
  }
  if (!active) errors.push('没有 active 管道：至少保留一条正式路径');
  return errors;
}

test('管道登记表合法', () => {
  assert.ok(PIPES && typeof PIPES === 'object', '脚本没有暴露 __dshPipelines');
  assert.deepEqual(validatePipelines(PIPES, SOURCE), []);
});

test('自检：非法登记能被发现', () => {
  const src = 'function a() {}\nfunction b() {}\n';
  const bad = {
    ok: { status: 'active', entry: 'a' },
    noEntry: { status: 'active', entry: 'missing' },
    badStatus: { status: 'done', entry: 'a' },
    tempNoDecide: { status: 'temp', entry: 'b' },
    legacyNoUntil: { status: 'legacy', entry: 'b', note: 'x' },
  };
  const errs = validatePipelines(bad, src);
  assert.ok(errs.some((e) => e.includes('missing')), '缺 entry 函数没报');
  assert.ok(errs.some((e) => e.includes('done')), '非法状态没报');
  assert.ok(errs.some((e) => e.includes('decide')), 'temp 缺 decide 没报');
  assert.ok(errs.some((e) => e.includes('until')), 'legacy 缺 until 没报');
});
