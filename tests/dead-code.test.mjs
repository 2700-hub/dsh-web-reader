/**
 * 死代码检查（单文件 userscript 版）。
 *
 * 为什么不用 ESLint：这个项目是一个 IIFE 单文件，ESLint 抓不到 `state.xxx` 这种
 * 对象属性；而这次死掉的恰好一半是状态字段。这里用两条最小规则：
 *   1. 顶层 `function name(` 如果去掉 `__dshTest` 块后只剩定义，就是死函数
 *   2. `const state = {…}` 的键如果别处没有 `state.key`，就是死状态
 *
 * 局限：文本匹配，注释里提到名字会算“使用”；确实只给测试用的函数要进 ALLOW_TEST_ONLY。
 * 误报时改测试，不要改代码来迁就测试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(root, 'dsh-web-reader.user.js'), 'utf8');

// 只有测试在用、运行时不调的函数（显式列出来，不加就是死函数）
const ALLOW_TEST_ONLY = [];

function stripTestHook(src) {
  return src.replace(/window\.__dshTest\s*=\s*\{[\s\S]*?\n  \};/, '');
}

function countName(body, name) {
  return (body.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length;
}

export function findDeadFunctions(src) {
  const body = stripTestHook(src);
  const names = [...body.matchAll(/^  function ([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1]);
  return names.filter((name) => countName(body, name) <= 1 && !ALLOW_TEST_ONLY.includes(name));
}

export function findDeadStateKeys(src) {
  const stateBlock = src.match(/const state = \{([\s\S]*?)\n  \};/);
  if (!stateBlock) return [];
  const keys = [...stateBlock[1].matchAll(/^ {4}([A-Za-z_$][\w$]*):/gm)].map((m) => m[1]);
  const outside = src.replace(stateBlock[0], '');
  return keys.filter((key) => !new RegExp(`state\\.${key}\\b`).test(outside));
}

test('没有死函数', () => {
  assert.deepEqual(findDeadFunctions(SOURCE), []);
});

test('没有死状态字段', () => {
  assert.deepEqual(findDeadStateKeys(SOURCE), []);
});

test('检查器自检：能抓到死函数和死状态', () => {
  const sample = `
  const state = {
    liveKey: 1,
    deadKey: 2,
  };
  function liveFn() { state.liveKey; return runner(); }
  function runner() { return liveFn(); }
  function deadFn() { return 3; }
  window.__dshTest = {
    liveFn,
  };
  `;
  assert.deepEqual(findDeadFunctions(sample), ['deadFn'], '死函数没被抓到');
  assert.deepEqual(findDeadStateKeys(sample), ['deadKey'], '死状态没被抓到');
});
