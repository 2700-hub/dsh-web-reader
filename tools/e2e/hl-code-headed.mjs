/**
 * 有头 Edge：验证代码块里的高亮是"整块"还是"逐字"。
 * 修复前：trace=ok-block，框宽 = pre 宽
 * 修复后：trace=ok，框宽 = 一个字
 */
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = fs.readFileSync(path.join(root, 'dsh-web-reader.user.js'), 'utf8');
const EDGE = process.env.E2E_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 3096;

const HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div data-chat-turn="1" data-chat-flow-kind="assistant-step"><p>旧消息。</p></div>
<div data-turn-tail="1" data-actions-reveal="always"></div>
</body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(HTML);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const browser = await chromium.launch({ executablePath: EDGE, headless: false, args: ['--no-first-run'] });
const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
await context.addInitScript(() => {
  try { localStorage.setItem('dsh-reader.auto', '1'); } catch (e) { /* 忽略 */ }
  try { localStorage.setItem('dsh-reader.local', '0'); } catch (e) { /* 忽略 */ }
  try { localStorage.setItem('dsh-reader.rate', '1.5'); } catch (e) { /* 忽略 */ }
});
await context.addInitScript({ content: SCRIPT });

const page = await context.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR:', String(e && e.message || e)));
await page.goto('http://127.0.0.1:' + PORT + '/', { waitUntil: 'load' });
await page.waitForSelector('#dsh-reader', { timeout: 20000 });
await page.mouse.click(500, 400);
await page.waitForTimeout(400);

await page.evaluate(() => {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div data-chat-turn="2" data-chat-flow-kind="assistant-step">
      <p>下面是代码。</p>
      <pre id="code">const a = 1;
const a = 1;
const a = 1;
function f(x) { return x + 1; }
// 重复词 alpha alpha alpha
console.log('测试', { a, b });</pre>
      <p>代码结束，再看特殊符号：⚡ 🚀 ✓ → ≤ ≥ ≠ αβγ，还有中文标点。</p>
    </div>
    <div data-turn-tail="2" data-actions-reveal="always"></div>`;
  document.body.appendChild(wrap);
});

await page.waitForFunction(() => window.speechSynthesis.speaking === true, null, { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(300);

const samples = [];
for (let i = 0; i < 120; i += 1) {
  const s = await page.evaluate(() => {
    const box = document.querySelector('.dshr-play-hl');
    const r = box && box.style.display !== 'none' ? box.getBoundingClientRect() : null;
    const pre = document.getElementById('code');
    const pr = pre ? pre.getBoundingClientRect() : null;
    return {
      playing: window.__dshState.playing,
      speaking: window.speechSynthesis.speaking,
      hl: window.__dshState.hlChunk ? window.__dshState.hlChunk.index : null,
      chunkIdx: window.__dshState.index,
      trace: window.__dshHlTrace ? window.__dshHlTrace.reason : null,
      boxW: r ? Math.round(r.width) : null,
      boxH: r ? Math.round(r.height) : null,
      boxTop: r ? Math.round(r.top) : null,
      preW: pr ? Math.round(pr.width) : null,
      preTop: pr ? Math.round(pr.top) : null,
      preBottom: pr ? Math.round(pr.bottom) : null,
    };
  });
  samples.push({ ms: i * 250, ...s });
  if (!s.playing && i > 4) break;
  await page.waitForTimeout(250);
}

// 找出落在 pre 范围内的样本
const inPre = samples.filter((s) => s.boxTop != null && s.preTop != null
  && s.boxTop >= s.preTop - 5 && s.boxTop <= s.preBottom + 5);
const blockSamples = inPre.filter((s) => s.trace === 'ok-block');
const charSamples = inPre.filter((s) => s.trace === 'ok' && s.boxW != null && s.boxW < 40);
const wideSamples = inPre.filter((s) => s.boxW != null && s.preW != null && s.boxW > s.preW * 0.6);
const traces = {};
for (const s of samples) traces[s.trace] = (traces[s.trace] || 0) + 1;
const notFound = samples.filter((s) => s.trace === 'not-found').length;

// 同一段内高亮只能前进，回退超过 2 个字符就算跳位（重复词 bug）
let badJumps = 0;
for (let i = 1; i < samples.length; i += 1) {
  const a = samples[i - 1];
  const b = samples[i];
  if (a.chunkIdx === b.chunkIdx && a.hl != null && b.hl != null && b.hl < a.hl - 2) badJumps += 1;
}

console.log('总样本:', samples.length, '| pre 内样本:', inPre.length);
console.log('ok-block 样本:', blockSamples.length, '| 逐字样本(宽<40):', charSamples.length, '| 近整块宽:', wideSamples.length);
console.log('trace 分布:', JSON.stringify(traces), '| not-found:', notFound, '| 大幅回跳:', badJumps);
console.log('pre 宽:', inPre.length ? inPre[0].preW : null);
console.log('前 12 个 pre 内样本:');
for (const s of inPre.slice(0, 12)) {
  console.log(`  t=${s.ms} trace=${s.trace} hl=${s.hl} boxW=${s.boxW} boxH=${s.boxH} top=${s.boxTop}`);
}

await page.screenshot({ path: path.join(root, 'tools', 'e2e', 'hl-code.png') });
await browser.close();
server.close();

const ok = charSamples.length > 0 && blockSamples.length === 0 && notFound === 0 && badJumps === 0;
console.log(ok ? 'RESULT: PASS（代码块逐字高亮，无丢失，无回跳）' : 'RESULT: FAIL（整块/丢失/回跳）');
process.exit(ok ? 0 : 1);
