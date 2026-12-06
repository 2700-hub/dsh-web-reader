/**
 * 文档引用检查。
 *
 * 死代码删掉之后，文档还写着 `pickNewTurns()`、链到已删文件、引用不存在的
 * 章节号，是这类项目最常见的「文档说谎」。可机器查的四条：
 *   1. `AGENTS.md` 和 `docs/*.md` 里的相对链接必须指向真实存在的文件
 *   2. 反引号里的 `name()` 必须是脚本里真实存在的函数 / `window.__dshXxx`
 *   3. `§N` 章节引用必须在目标文档里真实存在（改章节号必须同步）
 *   4. `docs/` 里每份文档都要在 `AGENTS.md` 的文档地图里出现（不留孤儿）
 *
 * 查不了、也不查：段落描述是否还成立（那是人看的，见 WORKFLOW §8）。
 * 不检查 `CHANGELOG.md`：它记录历史，提到已删函数是对的。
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

export function sectionNumbers(src) {
  const nums = new Set();
  for (const m of src.matchAll(/^#{2,3}\s+(\d+(?:\.\d+)*)[.、]?\s/gm)) nums.add(m[1]);
  return nums;
}

export function findBrokenSections(docs) {
  const byPath = new Map(
    docs.map((d) => [path.resolve(root, d.file), sectionNumbers(d.text)]),
  );
  const broken = [];
  for (const d of docs) {
    const self = path.resolve(root, d.file);
    d.text.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(/§(\d+(?:\.\d+)*)/g)) {
        const before = line.slice(0, m.index);
        let target = self;
        const links = [...before.matchAll(/\]\(([^)\s#]+\.md)[^)]*\)/g)];
        if (links.length) {
          target = path.resolve(path.dirname(self), links[links.length - 1][1]);
        } else if (/SPEC\b/i.test(before)) {
          target = path.join(root, 'docs', 'SPEC.md');
        }
        const nums = byPath.get(target);
        if (!nums) {
          broken.push(`${d.file}:${i + 1}: §${m[1]}（目标文档不存在）`);
        } else if (!nums.has(m[1])) {
          broken.push(`${d.file}:${i + 1}: §${m[1]}`);
        }
      }
    });
  }
  return broken;
}

export function findOrphanDocs(docs) {
  const agents = docs.find((d) => d.file === 'AGENTS.md');
  const linked = new Set(
    [...agents.text.matchAll(/\]\(([^)\s#]+\.md)/g)].map((m) => path.normalize(m[1])),
  );
  return docs
    .filter((d) => d.file !== 'AGENTS.md')
    .map((d) => d.file)
    .filter((f) => !linked.has(path.normalize(f)));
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

test('文档引用的章节号都存在', () => {
  assert.deepEqual(findBrokenSections(docs), []);
});

test('docs/ 里没有孤儿文档（都在 AGENTS.md 登记）', () => {
  assert.deepEqual(findOrphanDocs(docs), []);
});

test('检查器自检：能抓到失效函数引用、坏链接、坏章节、孤儿文档', () => {
  const sample = [
    { file: 'AGENTS.md', text: '[规格](docs/SPEC.md)' },
    { file: 'docs/SPEC.md', text: '## 2. DOM 契约\n## 5. 不变量\n' },
    {
      file: 'docs/a.md',
      text: '用 `pickNewTurns()` 选回合，见 [旧文档](gone.md) §2–§99。',
    },
    { file: 'docs/orphan.md', text: '## 1. 没人引用我' },
  ];
  assert.deepEqual(findBrokenRefs(sample, new Set(['readTurnDelta'])), [
    'docs/a.md: pickNewTurns()',
  ]);
  assert.deepEqual(findBrokenLinks(sample), ['docs/a.md: gone.md']);
  assert.deepEqual(findBrokenSections(sample), [
    'docs/a.md:1: §2（目标文档不存在）',
    'docs/a.md:1: §99（目标文档不存在）',
  ]);
  assert.deepEqual(findOrphanDocs(sample), ['docs/a.md', 'docs/orphan.md']);
});
