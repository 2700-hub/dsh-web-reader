/**
 * 自动验收：开放式回合"边生成边读"。
 *
 * 背景：learnharness 这类交互式会话，一整轮里 agent 讲一段、问一句、再讲一段，
 * 回合尾标（data-turn-tail）要等整轮结束才出现。以前自动朗读必须等尾标，
 * 所以这些新内容一直不读。现在改成"边生成边读新增的完整句子"。
 *
 * 能验的：开放式回合被读、追加内容不重念、半句话不念、问题卡片念题干不念答案、
 *         回合结束后不重复整段。
 * 不能验的：真实出声（无头浏览器没有音频），这里用假的 speechSynthesis 记录调用。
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
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.addInitScript(() => {
  window.__spoken = [];
  const fake = {
    speaking: false,
    pending: false,
    paused: false,
    speak(u) {
      window.__spoken.push(String((u && u.text) || ''));
      this.speaking = true;
      // 慢一点结束：让"正在播的时候又来了新内容"这条路径真的被走到
      setTimeout(() => { try { u.onstart && u.onstart({}); } catch (err) { /* 忽略 */ } }, 5);
      setTimeout(() => {
        this.speaking = false;
        try { u.onend && u.onend({}); } catch (err) { /* 忽略 */ }
      }, 5000);
    },
    cancel() { this.speaking = false; },
    pause() {},
    resume() {},
    getVoices() { return []; },
    addEventListener() {},
  };
  try {
    Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true });
  } catch (err) { window.speechSynthesis = fake; }
  try { localStorage.setItem('dsh-reader.auto', '1'); } catch (err) { /* 忽略 */ }
  try { localStorage.setItem('dsh-reader.local', '0'); } catch (err) { /* 忽略 */ }
});
await context.addInitScript({ content: SCRIPT });

const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
await page.waitForSelector('#dsh-reader', { timeout: 30000 });
check('脚本注入并建立面板', !!(await page.evaluate(() => window.__dshBuild)), '');

// 基线：先放一条旧回合，避免新回合被当成历史
await page.evaluate(() => {
  const old = document.createElement('div');
  old.innerHTML = `
    <div data-chat-turn="1" data-chat-flow-kind="assistant-step"><p>旧消息，用来建立基线。</p></div>
    <div data-turn-tail="1" data-actions-reveal="always"></div>
  `;
  document.body.appendChild(old);
});
await page.waitForTimeout(2200);

// 开放式回合：没有 tail，模拟 agent 边讲边问
await page.evaluate(() => {
  const turn = document.createElement('div');
  turn.id = 'stream-turn';
  turn.innerHTML = `
    <div data-chat-turn="900" data-chat-flow-kind="assistant-step"><p id="s900">第一句话在这里。</p></div>
  `;
  document.body.appendChild(turn);
});
await page.waitForTimeout(1200);

const first = await page.evaluate(() => ({
  log: window.__dshAutoLog.slice(-8),
  sentences: window.__dshState.sentences.slice(),
  spoken: window.__spoken.slice(),
  closed: window.__dshStreamProbe(900) ? window.__dshStreamProbe(900).closed : null,
}));
check('开放式回合（没有尾标）也会开始朗读',
  first.sentences.join('').includes('第一句话在这里') && first.closed === false,
  JSON.stringify({ closed: first.closed, sentences: first.sentences }));

// 追加第二句：边播边接上，不能从头重念
await page.evaluate(() => {
  const p = document.getElementById('s900');
  p.textContent = p.textContent + '第二句话也来了。';
});
await page.waitForTimeout(900);
const second = await page.evaluate(() => ({
  sentences: window.__dshState.sentences.slice(),
  appends: window.__dshAutoLog.filter((e) => e.event === 'append' && e.turn === 900).length,
  plays: window.__dshAutoLog.filter((e) => e.event === 'play' && e.turn === 900).length,
  spoken: window.__spoken.join('|'),
  countFirst: window.__spoken.join('').split('第一句话在这里').length - 1,
  dbg: { playing: window.__dshState.playing, kind: window.__dshState.playKind, autoTurn: window.__dshState.autoTurn, index: window.__dshState.index, chunks: window.__dshState.chunks.length },
}));
check('追加的内容会接着读', second.sentences.join('').includes('第二句话也来了'), JSON.stringify(second.sentences));
check('追加时走队列追加，而不是重头播', second.appends >= 1, 'append=' + second.appends + ' play=' + second.plays + ' ' + JSON.stringify(second.dbg));
check('已读内容不重复', second.countFirst === 1, '第一句话在播放里出现 ' + second.countFirst + ' 次');

// 半句话：先不念，等标点
await page.evaluate(() => {
  const p = document.getElementById('s900');
  p.textContent = p.textContent + '第三句话还没写完';
});
await page.waitForTimeout(900);
const partial = await page.evaluate(() => window.__dshState.sentences.join(''));
check('半句话先不念', !partial.includes('第三句话还没写完'), partial.slice(-20));

await page.evaluate(() => {
  const p = document.getElementById('s900');
  p.textContent = p.textContent + '。';
});
await page.waitForTimeout(900);
const done = await page.evaluate(() => window.__dshState.sentences.join(''));
check('标点补上后把整句念完', done.includes('第三句话还没写完。'), done.slice(-24));

// 问题卡片：念题干，不念用户答案
await page.evaluate(() => {
  const q = document.createElement('div');
  q.innerHTML = `
    <div data-chat-turn="900" data-chat-flow-kind="question-reply">
      <dl><dt>问题：选哪个？</dt><dd>不知道</dd></dl>
    </div>
  `;
  document.getElementById('stream-turn').appendChild(q.firstElementChild);
});
await page.waitForTimeout(900);
const afterQ = await page.evaluate(() => ({
  sentences: window.__dshState.sentences.slice(),
  text: window.__dshState.sentences.join(''),
}));
check('问题卡片会念题干', afterQ.text.includes('问题：选哪个？'), JSON.stringify(afterQ.sentences.slice(-2)));
check('问题卡片不念用户答案', !afterQ.text.includes('不知道'), '');

// 回合结束：尾标出现，不能把整轮再念一遍
const beforeClose = await page.evaluate(() => window.__dshState.sentences.length);
await page.evaluate(() => {
  const tail = document.createElement('div');
  tail.setAttribute('data-turn-tail', '900');
  tail.setAttribute('data-actions-reveal', 'always');
  document.body.appendChild(tail);
});
await page.waitForTimeout(900);
const afterClose = await page.evaluate(() => ({
  sentences: window.__dshState.sentences.length,
  countFirst: window.__dshState.sentences.join('').split('第一句话在这里').length - 1,
  played: window.__dshState.autoSeen.has(900),
}));
check('回合结束后不重复整段', afterClose.sentences === beforeClose && afterClose.countFirst === 1,
  JSON.stringify({ before: beforeClose, after: afterClose.sentences, firstCount: afterClose.countFirst }));
check('回合结束后记为已读', afterClose.played, '');

// 思考行（data-chat-group-part="reasoning"）：流式时它可能还挂在最外层，
// 不能因为"没有嵌套"就当成回答念出来。
await page.evaluate(() => {
  const turn = document.createElement('div');
  turn.id = 'reason-turn';
  turn.innerHTML = `
    <div data-chat-turn="901" data-chat-flow-kind="assistant-step" data-chat-group-part="reasoning">
      <p id="r901">思考：先分析一下这道题。</p>
    </div>
  `;
  document.body.appendChild(turn);
});
await page.waitForTimeout(1200);
const reasoningOnly = await page.evaluate(() => ({
  text: window.__dshState.sentences.join(''),
  spoken: window.__spoken.join(''),
  probe: window.__dshStreamProbe(901),
}));
check('思考行不进朗读流', reasoningOnly.probe.streamLen === 0,
  'streamLen=' + reasoningOnly.probe.streamLen + ' els=' + reasoningOnly.probe.streamEls);
check('只有思考时不出声', !reasoningOnly.text.includes('先分析一下') && !reasoningOnly.spoken.includes('先分析一下'),
  'sentences=' + JSON.stringify(reasoningOnly.text.slice(-20)));

// 思考继续变长也不该触发朗读
await page.evaluate(() => {
  const p = document.getElementById('r901');
  p.textContent = p.textContent + '继续想，再补充一段推理。';
});
await page.waitForTimeout(900);
const reasoningGrow = await page.evaluate(() => ({
  text: window.__dshState.sentences.join(''),
  spoken: window.__spoken.join(''),
}));
check('思考变长也不读', !reasoningGrow.text.includes('继续想') && !reasoningGrow.spoken.includes('继续想'), '');

// 正式回答出现后才读
await page.evaluate(() => {
  const row = document.createElement('div');
  row.setAttribute('data-chat-turn', '901');
  row.setAttribute('data-chat-flow-kind', 'assistant-step');
  row.setAttribute('data-chat-group-part', 'response');
  row.innerHTML = '<p>正式回答第一句。</p>';
  document.getElementById('reason-turn').appendChild(row);
});
await page.waitForTimeout(1200);
const answerAfterReason = await page.evaluate(() => ({
  text: window.__dshState.sentences.join(''),
  spoken: window.__spoken.join(''),
}));
check('思考之后的正式回答会读', answerAfterReason.text.includes('正式回答第一句') || answerAfterReason.spoken.includes('正式回答第一句'),
  JSON.stringify(answerAfterReason.text.slice(-24)));
check('读正式回答时也不带思考', !answerAfterReason.text.includes('先分析') && !answerAfterReason.spoken.includes('先分析'), '');

// GenUI 类插件：渲染组件时把原始 ```dsh-ui 源码留在 display:none 的块里。
// 看不见的不能读（也不能进高亮缓存，否则光标会锚在没有矩形的位置上）。
await page.evaluate(() => {
  const turn = document.createElement('div');
  turn.id = 'genui-turn';
  turn.innerHTML = `
    <div data-chat-turn="902" data-chat-flow-kind="assistant-step">
      <p id="g902a">先说一句结论。</p>
      <div class="md-code-block" style="display:none">
        <div>代码块</div>
        <pre id="g902hidden">{"items":[{"type":"text","content":"隐藏源码甲"}]}</pre>
      </div>
      <div data-genui-svg="1"><p>可见的组件文字。</p></div>
      <div class="genui-text">GenUI 用 div 渲染的段落。</div>
      <div data-genui-steps>
        <div class="step"><span class="step-title">第一步标题</span><span class="step-body">GET 一次页面</span></div>
      </div>
      <button>复制</button>
      <p hidden>hidden 属性的旧内容。</p>
      <p aria-hidden="true">aria-hidden 的旧内容。</p>
      <p id="g902b">源码之后还有一段可见的话。</p>
    </div>`;
  document.body.appendChild(turn);
});
await page.waitForTimeout(1600);
const genui = await page.evaluate(() => {
  const row = document.querySelector('[data-chat-turn="902"]');
  return {
    probe: window.__dshStreamProbe(902),
    text: window.__dshState.sentences.join(''),
    spoken: window.__spoken.join(''),
    rawLen: (row.textContent || '').length,
    hl: window.__dshHlProbe(),
  };
});
check('GenUI 隐藏源码不进朗读流',
  !genui.probe.streamHead.includes('"items"') && !genui.text.includes('隐藏源码甲') && !genui.spoken.includes('"items"'),
  JSON.stringify(genui.probe.streamHead.slice(0, 50)));
check('隐藏块被统计出来', genui.probe.hiddenBlocks >= 3, 'hiddenBlocks=' + genui.probe.hiddenBlocks);
check('可见的组件文字照常读',
  genui.text.includes('可见的组件文字') || genui.spoken.includes('可见的组件文字'),
  JSON.stringify(genui.text.slice(-30)));
check('可见的后半段也读（不会卡在隐藏块上）',
  genui.text.includes('源码之后还有一段可见的话') || genui.spoken.includes('源码之后还有一段可见的话'),
  JSON.stringify(genui.text.slice(-30)));
check('div/span 渲染的段落也要读（GenUI 不用 p 包文字）',
  genui.text.includes('GenUI 用 div 渲染的段落') || genui.spoken.includes('GenUI 用 div 渲染的段落'),
  JSON.stringify(genui.text.slice(-60)));
check('GenUI 步骤组件的标题和正文要读',
  (genui.text.includes('第一步标题') || genui.spoken.includes('第一步标题'))
  && (genui.text.includes('GET 一次页面') || genui.spoken.includes('GET 一次页面')),
  JSON.stringify(genui.text.slice(-60)));
check('按钮文案（复制）不读', !genui.text.includes('复制') && !genui.spoken.includes('复制'), '');
check('hidden / aria-hidden 的内容不读',
  !genui.text.includes('属性') && !genui.text.includes('aria-hidden') && !genui.spoken.includes('属性'),
  JSON.stringify(genui.text.slice(-40)));
check('高亮缓存不含隐藏文字',
  genui.hl.cacheNormLen > 0 && genui.hl.cacheNormLen < genui.rawLen - 40,
  'cacheNormLen=' + genui.hl.cacheNormLen + ' rawLen=' + genui.rawLen);

check('页面无 JS 异常', errors.length === 0, errors.slice(0, 2).join(' | '));

const failed = results.filter((r) => !r.ok);
await browser.close();
if (failed.length) {
  console.log('\nFAIL ' + failed.length + '/' + results.length);
  process.exit(1);
}
console.log('\nALL PASS ' + results.length + '/' + results.length);
