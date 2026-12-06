/**
 * 文档引用检查。
 *
 * 死代码删掉之后，文档里还写着 `pickNewTurns()`、链到已删的文件，是这类项目
 * 最常见的「文档说谎」。两条规则：
 *   1. `AGENTS.md` 和 `docs/*.md` 里的相对链接必须指向真实存在的文件
 *   2. 反引号里的 `name()` 必须是脚本里真实存在的函数/`window.__dshXxx`
 *
 * 不检查 `CHANGELOG.md`：它记录的是历史，提到已删函数是对的。
 * 外部 API（speechSynthesis.cancel 等）不是项目函数，列在 EXTERNAL 里。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(root, 'dsh-web-reader.user.js'), 'utf8');

const DOC_FILES = [
  'AGENTS.md',
  ...fs.readdirSync(path.join(root, 'docs'))
    .filter((f) => f.endsWith('.md') && f !== 'CHANGELOG.md')
    .map((f) => path.join('docs', f)),
];

// 文档里提到、但不属于本项目的函数（浏览器 / Web Speech / DOM）
const EXTERNAL = new Set([
  'cancel', 'resume', 'speak', 'pause', 'play', 'load',
  'getVoices', 'addEventListener', 'removeEventListener',
  'querySelector', 'querySelectorAll', 'getBoundingClientRect', 'closest',
  'setTimeout', 'clearTimeout', 'setInterval', 'requestAnimationFrame',
]);

export function definedNames(src) {
  const names = new Set(
    [...src.matchAll(/^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1]),
  );
  for (const m of src.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)\s*=/g)) names.add(m[1]);
  for (const m of src.matchAll(/^\s*const\s+([A-Za-z_$][\w$]*)\s*=/gm)) names.add(m[1]);
  return names;
}

export function findBrokenRefs(docs, defined) {
  const broken = [];
  for (const { file, text } of docs) {
    const refs = new Set();
    for (const m of text.matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\(\)`/g)) {
      const name = m[1].split('.').pop();
      // `obj.method()` 形式多半是浏览器 API，只查裸名
      if (m[1] === name) refs.add(name);
    }
    for (const name of refs) {
      if (!defined.has(name) && !EXTERNAL.has(name)) broken.push(`${file}: ${name}()`);
    }
  }
  return broken;
}

export function findBrokenLinks(docs) {
  const broken = [];
  for (const { file, text } of docs) {
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1];
      if (/^(?:[a-z]+:|#)/i.test(target)) continue; // http(s): / mailto: / #anchor
      const clean = target.split('#')[0];
      if (!clean) continue;
      const resolved = path.resolve(path.dirname(path.join(root, file)), clean);
      if (!fs.existsSync(resolved)) broken.push(`${file}: ${target}`);
    }
  }
  return broken;
}

const docs = DOC_FILES.map((file) => ({
  file,
  text: fs.readFileSync(path.join(root, file), 'utf8'),
}));

test('文档引用的函数都存在', () => {
  assert.deepEqual(findBrokenRefs(docs, definedNames(SOURCE)), []);
});

test('文档里的相对链接都存在', () => {
  assert.deepEqual(findBrokenLinks(docs), []);
});

test('检查器自检：能抓到失效函数引用和坏链接', () => {
  const sample = [
    { file: 'docs/a.md', text: '用 `pickNewTurns()` 选回合，见 [旧文档](gone.md)。' },
  ];
  assert.deepEqual(findBrokenRefs(sample, new Set(['readTurnDelta'])), [
    'docs/a.md: pickNewTurns()',
  ]);
  assert.deepEqual(findBrokenLinks(sample), ['docs/a.md: gone.md']);
});
