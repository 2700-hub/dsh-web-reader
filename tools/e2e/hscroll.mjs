/**
 * 自动验收：朗读长卡片 / 宽表格时，横向滚动要跟着当前朗读位置走。
 *
 * 场景：GenUI 会把表格放进 overflow-x:auto 的卡片里，卡片比视口窄。
 * 朗读到右边几列时，卡片自己应该横向滚过去，不用人手动拖。
 *
 * 不能验的：真实出声；这里用带 onstart/onboundary 的假引擎驱动高亮。
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = fs.readFileSync(path.join(root, 'dsh-web-reader.user.js'), 'utf8');

const BROWSER_CANDIDATES = [
  process.env.E2E_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const CHROME = BROWSER_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.error('找不到可用的 Edge/Chrome，可用 E2E_BROWSER 指定路径');
  process.exit(1);
}
let URL = process.env.E2E_URL || process.env.DSH_URL || '';
if (!URL) {
  try {
    const f = path.join(process.env.USERPROFILE || '', '.dsh', 'e2e-url.txt');
    if (fs.existsSync(f)) URL = fs.readFileSync(f, 'utf8').trim();
  } catch (err) { /* 忽略 */ }
}
if (!URL) URL = 'http://127.0.0.1:3080';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  —— ' + detail : ''));
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
await context.addInitScript(() => {
  window.__spoken = [];
  const fake = {
    speaking: false, pending: false, paused: false, _q: [], _busy: false, _t: null,
    speak(u) {
      this._q.push(u);
      if (!this._busy) this._playNext();
    },
    _playNext() {
      const u = this._q.shift();
      if (!u) { this._busy = false; this.speaking = false; return; }
      this._busy = true;
      this.speaking = true;
      window.__spoken.push(String(u.text || ''));
      try { u.onstart && u.onstart({}); } catch (err) { /* 忽略 */ }
      const text = String(u.text || '');
      let i = 0;
      clearInterval(this._t);
      this._t = setInterval(() => {
        i += 2; // 20 字/秒左右，接近日常语速；太快时滚动跟不上属于测试假象
        if (i >= text.length) {
          clearInterval(this._t);
          this.speaking = false;
          this._busy = false;
          try { u.onend && u.onend({}) } catch (err) { /* 忽略 */ }
          if (!this._busy) this._playNext();
          return;
        }
        try { u.onboundary && u.onboundary({ charIndex: i, name: 'word' }) } catch (err) { /* 忽略 */ }
      }, 100);
    },
    cancel() { clearInterval(this._t); this._q = []; this._busy = false; this.speaking = false; },
    pause() { this.paused = true; },
    resume() { this.paused = false; },
    getVoices() { return []; },
    addEventListener() {},
  };
  try { Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true }); } catch (err) { window.speechSynthesis = fake; }
  try { localStorage.setItem('dsh-reader.auto', '1'); } catch (err) { /* 忽略 */ }
  try { localStorage.setItem('dsh-reader.local', '0'); } catch (err) { /* 忽略 */ }
});
await context.addInitScript({ content: SCRIPT });

const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
await page.waitForSelector('#dsh-reader', { timeout: 30000 });

// 基线：一条旧回合
await page.evaluate(() => {
  const old = document.createElement('div');
  old.innerHTML = `
    <div data-chat-turn="1" data-chat-flow-kind="assistant-step"><p>旧消息，用来建立基线。</p></div>
    <div data-turn-tail="1" data-actions-reveal="always"></div>
  `;
  document.body.appendChild(old);
});
await page.waitForTimeout(2000);

// 宽卡片：3 列 x 4 行，外面是 360px 的横向滚动容器
await page.evaluate(() => {
  const cell = (t) => `<td style="min-width:300px;padding:8px">${t}</td>`;
  const turn = document.createElement('div');
  turn.id = 'wide-turn';
  turn.innerHTML = `
    <div data-chat-turn="910" data-chat-flow-kind="assistant-step">
      <p>先看一张对比表。</p>
      <div id="hwrap" style="overflow-x:auto;width:360px;border:1px solid #999">
        <table style="width:1000px;border-collapse:collapse"><tbody>
          <tr>${cell('第一列甲，这里是用来把表格撑宽的一段说明文字。')}${cell('第二列乙，内容也很长，用来保证需要横向滚动。')}${cell('第三列丙，读到这里时卡片应该已经滚过去了。')}</tr>
          <tr>${cell('第二行第一列，继续念下去不能卡住。')}${cell('第二行第二列，横向滚动继续跟着走。')}${cell('第二行第三列，最后一段收尾。')}</tr>
        </tbody></table>
      </div>
    </div>`;
  document.body.appendChild(turn);
});

const samples = [];
let last = null;
for (let i = 0; i < 90; i += 1) {
  last = await page.evaluate(() => {
    const wrap = document.getElementById('hwrap');
    const box = document.querySelector('.dshr-play-hl');
    const r = box && box.style.display !== 'none' ? box.getBoundingClientRect() : null;
    const wr = wrap ? wrap.getBoundingClientRect() : null;
    return {
      playing: window.__dshState.playing,
      scrollLeft: wrap ? wrap.scrollLeft : -1,
      wrapRight: wr ? wr.right : null,
      boxRight: r ? r.right : null,
      boxLeft: r ? r.left : null,
      boxWidth: r ? r.width : null,
      wrapLeft: wr ? wr.left : null,
      wrapWidth: wrap ? wrap.clientWidth : null,
      wrapScrollWidth: wrap ? wrap.scrollWidth : null,
      boxDisplay: box ? box.style.display : '',
      sentences: window.__dshState.sentences.join(''),
      traceX: (window.__dshScrollTrace || []).some((e) => typeof e.scrollX === 'number'),
      index: window.__dshState.index,
    };
  });
  samples.push({ ms: i * 250, ...last });
  if (last.playing === false && i > 6) break;
  await page.waitForTimeout(250);
}

if (process.env.E2E_DEBUG) {
  console.log('SAMPLES ' + JSON.stringify(samples.map((s) => ({
    t: s.ms, sl: Math.round(s.scrollLeft), br: s.boxRight == null ? null : Math.round(s.boxRight),
    wr: s.wrapRight == null ? null : Math.round(s.wrapRight), d: s.boxDisplay,
  }))));
  console.log('TRACE ' + JSON.stringify(await page.evaluate(() => (window.__dshScrollTrace || []))));
}

const scrolled = samples.some((s) => s.scrollLeft > 0);const traceX = samples.some((s) => s.traceX);
const visible = samples.filter((s) => s.scrollLeft > 0 && s.boxDisplay === 'block' && s.boxRight != null && s.wrapRight != null);
const inView = visible.length > 0 && visible.every((s) => s.boxRight <= s.wrapRight + 12);
const posVals = [...new Set(samples.map((s) => s.scrollLeft).filter((v) => v > 0))];
const paged = posVals.length > 0 && posVals.length <= 6 && posVals.every((v) => v >= 100);
const atLeft = visible.length > 0 && visible.every((s) => s.boxRight <= s.wrapRight - 60);
const readTable = last.sentences.includes('第三列丙') || last.sentences.includes('第二行第三列');
const played = await page.evaluate(() => window.__spoken.join(''));

check('宽卡片会被横向自动滚动', scrolled, 'maxScrollLeft=' + Math.max(...samples.map((s) => s.scrollLeft))
  + ' traceX=' + traceX);
check('横向滚动有记录（scrollX 事件）', traceX, '');
check('高亮始终留在卡片可见范围内', inView,
  'maxOverflow=' + (visible.length ? Math.max(...visible.map((s) => Math.round(s.boxRight - s.wrapRight))) : 'n/a'));
check('横向是整页翻，不是逐字挪', paged, 'scrollLeft=' + JSON.stringify(posVals));
check('翻页后字在左边，右边露出后文', atLeft,
  'minRightGap=' + (visible.length ? Math.min(...visible.map((s) => Math.round(s.wrapRight - s.boxRight))) : 'n/a'));
check('表格后面的内容也读了', readTable, JSON.stringify(last.sentences.slice(-40)));
check('朗读内容覆盖了表格文字', played.includes('第一列甲') && played.includes('第三列丙'), played.slice(0, 60));
check('页面无 JS 异常', errors.length === 0, errors.slice(0, 2).join(' | '));

await browser.close();
const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.log('\nFAIL ' + failed.length + '/' + results.length);
  process.exit(1);
}
console.log('\nALL PASS ' + results.length + '/' + results.length);
