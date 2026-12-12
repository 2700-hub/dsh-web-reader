// ==UserScript==
// @name         dsh web 朗读
// @namespace    local.dsh.reader
// @version      1.21.20
// @description  dsh web 回复朗读：连续播、语速、可拖动进度条、Alt+点哪儿从哪儿读
// @match        *://*/*
// @run-at       document-start
// @grant        none
// @homepageURL  https://github.com/2700-hub/dsh-web-reader
// @supportURL   https://github.com/2700-hub/dsh-web-reader/issues
// @downloadURL  https://raw.githubusercontent.com/2700-hub/dsh-web-reader/main/dsh-web-reader.user.js
// @updateURL    https://raw.githubusercontent.com/2700-hub/dsh-web-reader/main/dsh-web-reader.user.js
// ==/UserScript==

(function () {
  'use strict';

  // 全站匹配 + 运行时自检：只有本机 dsh web 才注入，其他网站立刻退出。
  // 这样就不依赖脚本猫对「带端口地址」的 @match 解析了。
  if (!/^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)$/i.test(location.hostname)) return;

  // ThoughtDAG 等插件用同源 iframe 承载画布（/thoughtdag/），
  // 在子框架里再注入会多出一个面板。只在顶层文档注入。
  if (window.top !== window.self) return;

  // 版本号：优先读管理器提供的 GM_info，拿不到再用本地常量
  const LOCAL_VERSION = '1.21.20';
  const SCRIPT_VERSION = (typeof GM_info !== 'undefined' && GM_info && GM_info.script && GM_info.script.version)
    ? GM_info.script.version
    : LOCAL_VERSION;

  // 当前脚本管理器（ScriptCat / Tampermonkey / Violentmonkey …），用于更新提示文案
  const SCRIPT_HANDLER = (typeof GM_info !== 'undefined' && GM_info && GM_info.scriptHandler)
    ? String(GM_info.scriptHandler)
    : '';

  // 更新检查：拉取仓库 main 上的脚本，比对 @version
  const UPDATE_URL = 'https://raw.githubusercontent.com/2700-hub/dsh-web-reader/main/dsh-web-reader.user.js';
  // raw 有 CDN 缓存（几分钟）；API 读的是当前 main 的真实内容，用于「立刻」检查
  const UPDATE_API = 'https://api.github.com/repos/2700-hub/dsh-web-reader/contents/dsh-web-reader.user.js?ref=main';

  function compareVersions(a, b) {
    const A = String(a).split('.').map(Number);
    const B = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i += 1) {
      const x = A[i] || 0;
      const y = B[i] || 0;
      if (x !== y) return x - y;
    }
    return 0;
  }

  // 注入标记：Console 里敲 window.__dshProbe 就能确认脚本是否执行到这一行
  window.__dshProbe = 'v' + SCRIPT_VERSION;
  // 构建标记：确认装的是哪一版（版本号没变时靠它区分）
  window.__dshBuild = SCRIPT_VERSION + '+local-fallback';

  // 焦点日志：排查"点进输入框、鼠标一离开就失去焦点"这类问题
  window.__dshFocusLog = [];
  ['focusin', 'focusout'].forEach((type) => {
    document.addEventListener(type, (e) => {
      const t = e.target || {};
      window.__dshFocusLog.push({
        at: new Date().toISOString().slice(11, 19),
        type,
        tag: t.tagName || '',
        cls: String(t.className || '').slice(0, 40),
      });
      if (window.__dshFocusLog.length > 40) window.__dshFocusLog.shift();
    }, true);
  });

  if (window.__dshReader) return;
  window.__dshReader = true;

  const synth = window.speechSynthesis;
  if (!synth) {
    console.warn('[dsh-reader] 当前浏览器不支持 speechSynthesis');
    return;
  }

  const TURN_SEL = '[data-chat-turn]';
  const ANSWER_SEL = '[data-turn-process-answer]';
  const LS_RATE = 'dsh-reader.rate';
  const LS_VOICE = 'dsh-reader.voice';
  const LS_VOL = 'dsh-reader.volume';
  const LS_LOCAL = 'dsh-reader.local';
  const LS_AUTO = 'dsh-reader.auto';
  // 本地语音服务（tools/tts-server 启动后监听这个地址）
  const LOCAL_TTS = 'http://127.0.0.1:5050';
  const CHUNK_CHARS = 300;
  const BLOCK_TAGS = /^(P|LI|H1|H2|H3|H4|H5|H6|BLOCKQUOTE|TD|TH|PRE|DIV|SECTION|ARTICLE)$/;

  const state = {
    sentences: [],
    chunks: [],
    index: 0,
    queued: 0,
    progress: 0,
    local: localStorage.getItem(LS_LOCAL) === '1',
    // 自动朗读：回合没结束也读新增的完整句子（见 readTurnDelta）
    auto: localStorage.getItem(LS_AUTO) === '1',
    autoSeen: new Set(),
    autoBaseline: 0,
    autoHref: '',
    autoInit: false,
    autoTimer: 0,
    autoSession: '',
    resume: null,
    // 每个回合"读到哪了"：开放式回合会边生成边追加，只读新增部分，不重复念
    autoRead: new Map(),
    autoTurn: 0,
    lastSpeakAt: 0,
    localReady: false,
    localAudio: null,
    localToken: 0,
    localTimer: 0,
    localUrls: new Map(),
    localTimings: new Map(),
    timingMaps: new Map(),
    rate: Number(localStorage.getItem(LS_RATE) || 1) || 1,
    voiceName: localStorage.getItem(LS_VOICE) || '',
    volume: Number(localStorage.getItem(LS_VOL) ?? 1),
    playing: false,
    playKind: '',
    paused: false,
    pausedAt: 0,
    warned: false,
    gen: 0,
    current: null,
    boundary: null,
    scopeEl: null,
    hlCache: null,
    hlChunk: null,
    hlSearchPos: 0,
    lastScrollAt: 0,
    lastUserScroll: 0,
    autoScrollAt: 0,
    scrollTimer: 0,
  };
  window.__dshState = state; // 调试用
  window.__dshHighlight = highlightChar; // 调试用

  // 管道登记表：新增/替换朗读路径时必须同步这里。
  //   active = 正式路径
  //   temp   = 探索期临时路径；发版守卫会拒绝（先拍板：转正或删掉）
  //   legacy = 确定保留一阵的旧路径；到 until 版本必须处理
  const PIPELINES = {
    'manual-click': { status: 'active', entry: 'handleAltClick', note: 'Alt+点击正文' },
    'auto-new-turn': { status: 'active', entry: 'readTurnDelta', note: '新回合自动读' },
    'auto-delta': { status: 'active', entry: 'appendAutoSentences', note: '同一回合追加接队尾' },
  };
  window.__dshPipelines = PIPELINES; // 调试/发版守卫用

  // 测试钩子：纯函数在 Node 里用 vm 加载本文件时可见（浏览器里只是多挂一个对象，无副作用）
  window.__dshTest = {
    splitSentences,
    sentenceStarts,
    completeDeltaLength,
    buildChunksFrom,
    textFromBlocks,
    compareVersions,
    estimateFor,
    uniqueTurnIds,
    shouldAutoRead,
  };

  /* ---------------- 文本处理 ---------------- */

  function splitSentences(raw) {
    let text = String(raw || '')
      .replace(/\r/g, '')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!text) return [];

    // 朗读单位按标点切（念起来自然）；"按行"只用于点击定位
    const rough = text.split(/(?<=[。！？!?；;…])|(?<=\n)/);
    const out = [];
    for (let piece of rough) {
      piece = piece.trim();
      if (!piece) continue;
      while (piece.length > 220) {
        let cut = piece.lastIndexOf('，', 200);
        if (cut < 80) cut = piece.lastIndexOf('、', 200);
        if (cut < 80) cut = 200;
        out.push(piece.slice(0, cut + 1).trim());
        piece = piece.slice(cut + 1).trim();
      }
      if (!piece) continue;
      const last = out[out.length - 1];
      const endsSentence = /[。！？!?；;…]$/.test(piece);
      // 只把"没有句末标点的超短碎片"并进上一句；完整短句保留独立，方便按行定位
      if (last && !endsSentence && piece.length < 6 && last.length < 260) {
        out[out.length - 1] = last + piece;
      } else {
        out.push(piece);
      }
    }
    return out;
  }

  // 把句子按原文位置对回去。splitSentences 会 trim、合并空白，句子长度之和
  // 并不等于原文偏移；以前拿"长度累加"去比 offset，越往后差得越多，
  // Alt+点某一行会落在下面好几句（长回合里尤其明显）。
  function sentenceStarts(text, sentences) {
    const src = String(text || '');
    const starts = [];
    let cursor = 0;
    for (let i = 0; i < sentences.length; i += 1) {
      const s = sentences[i];
      let at = src.indexOf(s, cursor);
      let end = at >= 0 ? at + s.length : cursor;
      if (at < 0) {
        // 句子里的空白被压过：按"忽略空白"再对一次
        let ti = cursor;
        let si = 0;
        let startAt = -1;
        while (ti < src.length && si < s.length) {
          if (/\s/.test(src[ti])) { ti += 1; continue; }
          if (src[ti] === s[si]) {
            if (startAt < 0) startAt = ti;
            ti += 1;
            si += 1;
            continue;
          }
          break;
        }
        at = si === s.length && startAt >= 0 ? startAt : cursor;
        end = si === s.length ? ti : cursor;
      }
      starts.push(at);
      cursor = end;
    }
    return starts;
  }

  // 边生成边读时，只把"已经成句"的部分交出去，别把半句话念一半。
  // 直接找最后一个句末标点/换行，不套 splitSentences（它会把短碎片并进上一句，
  // 那样"你好。世界"会整段变成一句，反而读不出来）。
  function completeDeltaLength(delta) {
    const d = String(delta || '');
    if (!d) return 0;
    const re = /[。！？!?；;…\n]/g;
    let last = -1;
    let m;
    while ((m = re.exec(d))) last = m.index;
    if (last < 0) return 0;
    if (/^\s*$/.test(d.slice(last + 1))) return d.length;
    return last + 1;
  }

  function buildChunksFrom(start, maxChars) {
    const limit = maxChars || CHUNK_CHARS;
    const chunks = [];
    let buf = '';
    let from = start;
    for (let i = start; i < state.sentences.length; i += 1) {
      const s = state.sentences[i];
      if (buf && buf.length + s.length > limit) {
        chunks.push({ text: buf, from, to: i });
        buf = s;
        from = i;
      } else {
        // 上一句没有句末标点时用换行隔开，避免两句黏在一起听不清
        buf += (buf && !/[。！？!?；;…]$/.test(buf) ? '\n' : '') + s;
      }
    }
    if (buf) chunks.push({ text: buf, from, to: state.sentences.length });
    return chunks;
  }

  function pickTurn(el) {
    if (!el) return null;
    return el.closest ? el.closest(TURN_SEL) : null;
  }

  const BLOCK_SEL = 'p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, td, th';

  // 插件（例如 GenUI）会把原始源码留在看不见的块里：display:none 的 md-code-block
  // 里放着完整的 ```dsh-ui JSON，hidden / aria-hidden 的节点也可能是旧内容。
  // 看不见的不读，也不进高亮缓存——否则会把用户看不到的代码念出来，
  // 高亮还会锚到没有矩形的位置（表现就是光标卡住不跟）。
  function isRendered(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest && el.closest('[hidden], [aria-hidden="true"]')) return false;
    if (typeof el.checkVisibility === 'function') {
      try { return el.checkVisibility({ checkVisibilityCSS: true }); } catch (err) { /* 老浏览器没有 */ }
    }
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    if (!view) return false;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const cs = view.getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      if (n === el.ownerDocument.body) break;
    }
    return true;
  }

  function scopeOfTurn(turn) {
    if (!turn) return null;
    return turn.querySelector(ANSWER_SEL) || turn;
  }

  // 不在块标签里的可见文字也要收：GenUI 常把段落渲染进 div/span，
  // 只要同一条回答里还有一个 <p>，以前这些碎片就会被整段跳过。
  const ORPHAN_SKIP = 'button, [role="button"], input, textarea, select, svg, [contenteditable="true"]';

  // 按"块"取文本：段落 / 列表项 / 标题各算一块，块之间用换行分隔。
  // 同时记下每块在全文里的起始位置——点哪块就从哪块读，不再有行数偏差。
  function collectBlocks(scope) {
    if (!scope) return [];
    const all = Array.prototype.slice.call(scope.querySelectorAll(BLOCK_SEL));
    const leaf = all.filter((el) => !all.some((o) => o !== el && el.contains(o)) && isRendered(el));
    const units = [];
    leaf.forEach((el) => {
      let t = (el.innerText || '').trim();
      if (!t) t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t) return;
      if (el.tagName === 'PRE') {
        // 代码块逐行念会一顿一顿的：压成一行，当一句话读完
        t = t.replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
        if (t.length > 400) t = t.slice(0, 400);
      }
      units.push({ el, text: t });
    });
    // 没有块祖先的可见文字：按直接父元素聚成块
    const extras = new Map();
    const walker = scope.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const p = node.parentElement;
      if (!p || !isRendered(p)) continue;
      if (p.closest(ORPHAN_SKIP)) continue;
      const inside = p.closest(BLOCK_SEL);
      if (inside && scope.contains(inside)) continue;
      if (!/\S/.test(node.nodeValue || '')) continue;
      extras.set(p, (extras.get(p) || '') + node.nodeValue);
    }
    extras.forEach((text, el) => {
      const t = text.replace(/\s+/g, ' ').trim();
      if (t) units.push({ el, text: t });
    });
    // 块和碎片按 DOM 顺序合并，偏移才对得上点击位置
    units.sort((a, b) => (a.el === b.el ? 0 : (a.el.compareDocumentPosition(b.el) & 4 ? -1 : 1)));
    const blocks = [];
    let start = 0;
    units.forEach((u) => {
      blocks.push({ el: u.el, text: u.text, start });
      start += u.text.length + 1;
    });
    if (!blocks.length) {
      const t = (scope.innerText || '').trim();
      if (t) blocks.push({ el: scope, text: t, start: 0 });
    }
    return blocks;
  }

  function textFromBlocks(blocks) {
    return blocks.map((b) => b.text).join('\n');
  }

  // 多元素版：一条回答可能被拆成多个行（assistant-step 夹着 tool-call），
  // 这里把它们的块按 DOM 顺序拼起来，start 是相对整段文本的全局偏移。
  function collectBlocksMulti(els) {
    const out = [];
    let base = 0;
    for (const el of els) {
      const blocks = collectBlocks(el);
      if (blocks.length) {
        for (const b of blocks) out.push({ el: b.el, text: b.text, start: base + b.start });
        const last = blocks[blocks.length - 1];
        base += last.start + last.text.length + 1;
      } else {
        const t = (el.innerText || '').trim();
        if (t) out.push({ el, text: t, start: base });
        base += t.length + 1;
      }
    }
    return out;
  }

  /* ---------------- 自动朗读：判定逻辑（纯函数，单测覆盖） ---------------- */

  // 把 data-chat-turn 的值去重、排序、丢掉非法值
  function uniqueTurnIds(values) {
    const seen = new Set();
    const out = [];
    for (const v of values || []) {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0 || seen.has(n)) continue;
      seen.add(n);
      out.push(n);
    }
    return out.sort((a, b) => a - b);
  }

  // 值不值得自动读：至少两个字，且含字母/数字/汉字（纯标点、纯空白不读）
  function shouldAutoRead(text) {
    const t = String(text || '').replace(/\s+/g, '');
    return t.length >= 2 && /[\p{L}\p{N}]/u.test(t);
  }

  // 整段的可见文本：跳过看不见的节点（克隆节点没有布局，innerText 会把隐藏内容吐出来）
  function visibleTextOf(scope) {
    if (!scope) return '';
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let out = '';
    let node;
    while ((node = walker.nextNode())) {
      if (!node.parentElement || !isRendered(node.parentElement)) continue;
      const t = node.textContent || '';
      if (t) out += t;
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  function textOfTurn(turn) {
    const scope = scopeOfTurn(turn);
    if (!scope) return '';
    const blocks = collectBlocks(scope);
    if (blocks.length) return textFromBlocks(blocks);
    return visibleTextOf(scope);
  }

  /* ---------------- 自动朗读：只认 dsh 的 data 属性，不猜类名 ---------------- */

  // 一轮 = 同一个 data-chat-turn 下的若干行；回答行自己有 data-turn-process-answer
  // （过程被折起时）或 data-chat-flow-kind="assistant"。
  function autoRows(turn) {
    return Array.prototype.slice.call(document.querySelectorAll('[data-chat-turn="' + turn + '"]'));
  }

  // 新版（dsh 0.2.2）把一条回答拆成多个 assistant-step 行，中间夹着 tool-call，
  // 且删掉了 data-turn-process-answer。所以"回答"是一组元素，不是单个容器。
  //
  // 关键：过程（思考 / 工具调用）被包在一个没有 flow-kind 的回合行里，
  // 里面的 assistant-step 是"思考"摘要。只取最外层的回答行，别把英文推理念出来。
  function isNestedTurnRow(el) {
    return !!(el.parentElement && el.parentElement.closest && el.parentElement.closest('[data-chat-turn]'));
  }

  // dsh 给每个回答行标了组内角色：response = 最终回答，reasoning = 思考。
  // 思考行在"边生成边读"的时候可能还挂在最外层（折叠容器还没生成），
  // 所以不能只靠"嵌套"判断，必须按这个标记排掉。
  function isReasoningRow(el) {
    return !!el && el.getAttribute && el.getAttribute('data-chat-group-part') === 'reasoning';
  }

  function answerElsOf(turn) {
    // 允许传回合号，也允许传回合元素
    const id = turn && turn.getAttribute ? turn.getAttribute('data-chat-turn') : turn;
    const rows = autoRows(id);
    const all = [];
    const top = [];
    for (const r of rows) {
      const k = r.getAttribute('data-chat-flow-kind');
      if (k !== 'assistant' && k !== 'assistant-step') continue;
      if (isReasoningRow(r)) continue;
      all.push(r);
      if (!isNestedTurnRow(r)) top.push(r);
    }
    // 万一某个版本把回答也放进了过程容器，至少别丢内容
    return top.length ? top : all;
  }

  // 一条回答的"可读流"：最外层回答行 + 问题卡片（dt 里的题干，dd 是用户答案，不念）。
  // 按 DOM 顺序拼起来，start 是相对整段文本的偏移——点哪儿读哪儿和高亮用的是同一份文本。
  // 不做"老版本嵌套兜底"：只认最外层；取不到就不读（2026-12-06 拍板，见 SPEC §6）。
  function collectTurnStream(turn) {
    const id = turn && turn.getAttribute ? turn.getAttribute('data-chat-turn') : turn;
    const rows = autoRows(id);
    const els = [];
    const blocks = [];
    let base = 0;
    const pushBlock = (el, text) => {
      if (!text) return;
      blocks.push({ el, text, start: base });
      base += text.length + 1;
    };
    for (const r of rows) {
      const k = r.getAttribute('data-chat-flow-kind');
      if (k === 'question-reply') {
        const dt = r.querySelector('dt') || r;
        const text = (dt.innerText || '').trim();
        if (!text) continue;
        els.push(r);
        pushBlock(dt, text);
        continue;
      }
      if (k !== 'assistant' && k !== 'assistant-step') continue;
      if (isReasoningRow(r)) continue; // 思考，不念
      if (isNestedTurnRow(r)) continue; // 只读最外层，过程容器里的东西一律不读
      const bs = collectBlocks(r);
      if (!bs.length) {
        const t = (r.innerText || '').trim();
        if (!t) continue;
        els.push(r);
        pushBlock(r, t);
        continue;
      }
      els.push(r);
      for (const b of bs) {
        blocks.push({ el: b.el, text: b.text, start: base + b.start });
      }
      const last = bs[bs.length - 1];
      base += last.start + last.text.length + 1;
    }
    return { els, blocks, text: textFromBlocks(blocks) };
  }

  // 便宜的变更指纹：长度变了才重新拼文本（innerText 会触发布局，别每 250ms 都跑）
  // 只统计会被念的行，思考行变长不算变化，否则会为了思考反复重算并误读。
  function streamSignature(turn) {
    const rows = autoRows(turn);
    let sig = rows.length;
    for (const r of rows) {
      const k = r.getAttribute('data-chat-flow-kind');
      if (k !== 'assistant' && k !== 'assistant-step' && k !== 'question-reply') continue;
      if (isReasoningRow(r)) continue;
      const t = r.textContent || '';
      sig = (sig * 31 + t.length) % 2147483647;
    }
    return sig;
  }

  // 只要一个锚点时用这个（续读、保存位置）
  function answerElOf(turn) {
    const els = answerElsOf(turn);
    return els.length ? els[0] : null;
  }

  // dsh 只在一轮结束时渲染 [data-turn-tail]，且只有结束时才带 data-actions-reveal
  // （生成中那个分支不带）。两个一起查，避免"尾标先挂、正文还在补"。
  function turnClosed(turn) {
    return !!document.querySelector('[data-turn-tail="' + turn + '"][data-actions-reveal]');
  }

  // 正在读这一条时，新内容直接接在队尾，不打断、不重念
  function appendAutoSentences(sents, turn) {
    if (!sents.length) return;
    const start = state.sentences.length;
    for (const s of sents) state.sentences.push(s);
    const extra = localBuildChunks(start);
    for (const c of extra) state.chunks.push(c);
    // 本地语音和系统语音互斥：本地模式下不要往系统语音队列里塞东西
    if (!state.local) fillQueue(state.gen);
    // 刚好在追加上来之前读完最后一段：从新内容开头接着念
    if (!state.playing) {
      if (state.local && state.localReady) {
        stop();
        state.chunks = localBuildChunks(start);
        state.queued = 0;
        localPlay(0);
      } else {
        startFrom(start);
      }
    }
    autoLog('append', { turn, start, sentences: sents.length, chunks: extra.length });
  }

  // 边生成边读：回合没结束也读，只读新增的、已经成句的那一段。
  function readTurnDelta(turn) {
    const prev = state.autoRead.get(turn);
    if (prev && prev.done) return;
    const sig = streamSignature(turn);
    const closed = turnClosed(turn);
    // 文本没变、而且已经读到当前末尾：跳过（别每 250ms 重拼一次 innerText）
    if (prev && prev.sig === sig && prev.read >= prev.lastLen) {
      if (closed && !prev.done) {
        prev.done = true;
        state.autoSeen.add(turn);
      }
      return;
    }
    const stream = collectTurnStream(turn);
    if (!stream.text) return;
    const len = stream.text.length;
    let rec = prev;
    if (!rec) {
      rec = { read: 0, lastLen: 0, lastAt: 0 };
      state.autoRead.set(turn, rec);
    }
    rec.sig = sig;
    if (!prev) autoLog('ready', { turn, textLen: len, closed, segs: stream.els.length });
    // 文本长度变了就重新计时，等一小会儿攒成句
    if (len !== rec.lastLen) {
      rec.lastLen = len;
      rec.lastAt = Date.now();
    }
    if (rec.read >= len) {
      if (closed) { state.autoSeen.add(turn); rec.done = true; }
      return;
    }
    if (!closed) {
      if (Date.now() - rec.lastAt < 250) {
        // 还在蹦字：攒一下再读。DOM 变异不会再触发扫描，自己约一次
        state.autoTimer = setTimeout(scanAuto, 300);
        return;
      }
      const done = completeDeltaLength(stream.text.slice(rec.read));
      if (done <= 0) return;
      const cut = rec.read + done;
      readStream(turn, stream, rec, cut, false);
      return;
    }
    readStream(turn, stream, rec, len, true);
  }

  function readStream(turn, stream, rec, cut, closed) {
    const add = stream.text.slice(rec.read, cut);
    if (!shouldAutoRead(add)) {
      rec.read = cut;
      state.autoRead.set(turn, rec);
      return;
    }
    const sameTurn = state.playing && state.playKind === 'auto' && state.autoTurn === turn;
    if (sameTurn) {
      appendAutoSentences(splitSentences(add), turn);
    } else {
      autoLog('play', { turn, from: rec.read, to: cut, closed, len: stream.text.length });
      state.scopeEl = stream.els;
      state.hlCache = null;
      state.hlNormChunk = null;
      state.playKind = 'auto';
      playTextFrom(stream.text.slice(0, cut), rec.read, '自动朗读');
      state.autoTurn = turn;
    }
    rec.read = cut;
    state.autoRead.set(turn, rec);
    if (closed && rec.read >= stream.text.length) {
      state.autoSeen.add(turn);
      rec.done = true;
    }
  }

  // 决策日志：控制台 __dshAutoLog 看最近 50 条，用来回答"它为什么没读"
  window.__dshAutoLog = [];
  function autoLog(event, data) {
    const entry = Object.assign({ at: new Date().toISOString().slice(11, 19), event }, data || {});
    window.__dshAutoLog.push(entry);
    if (window.__dshAutoLog.length > 50) window.__dshAutoLog.shift();
  }

  // 状态说在播、引擎却说没在播 → 认为已经结束，把卡住的队列放出来。
  // 2 秒保护期，避免 speak 刚调用、speaking 还没置位的窗口误判。
  function autoWatchdog() {
    if (!state.auto || !state.playing || state.paused || state.local) return;
    if (Date.now() - (state.lastSpeakAt || 0) < 4000) return;
    if (synth.speaking || synth.pending) return;
    autoLog('stuck-finish');
    finish();
  }

  // F5：切走前记住"读到哪"，回到同一会话时提供续读
  function saveResume() {
    if (!state.playing) return;
    const scope = state.scopeEl;
    const first = Array.isArray(scope) ? scope[0] : scope;
    const turnEl = first && first.closest ? first.closest('[data-chat-turn]') : null;
    const turnId = turnEl ? Number(turnEl.getAttribute('data-chat-turn')) : 0;
    if (!turnId || !state.sentences.length) return;
    state.resume = {
      session: state.autoSession || '',
      turn: turnId,
      index: Math.max(0, Math.min(state.sentences.length - 1, Math.floor(state.progress || 0))),
      sentences: state.sentences.slice(),
    };
  }

  function updateResumeUI() {
    if (!root) return;
    const btn = root.querySelector('.dshr-resume');
    if (!btn) return;
    const r = state.resume;
    if (r && r.session && r.session === state.autoSession) {
      btn.style.display = '';
      btn.textContent = '继续上次朗读（第 ' + (r.index + 1) + ' 句）';
    } else {
      btn.style.display = 'none';
    }
  }

  function resumeLast() {
    const r = state.resume;
    if (!r) { toast('没有可续读的内容'); return; }
    const els = answerElsOf(r.turn);
    if (!els.length) {
      toast('找不到上次的内容，可能已被清理');
      state.resume = null;
      updateResumeUI();
      return;
    }
    state.scopeEl = els;
    state.hlCache = null;
    state.hlNormChunk = null;
    state.sentences = r.sentences.slice();
    const idx = Math.max(0, Math.min(r.index, r.sentences.length - 1));
    if (state.local && state.localReady) {
      stop();
      state.chunks = localBuildChunks(idx);
      state.queued = 0;
      localPlay(0);
    } else {
      startFrom(idx);
    }
    state.resume = null;
    updateResumeUI();
    toast('从第 ' + (idx + 1) + ' 句继续');
  }

  // 切会话：一律停掉朗读——内容已经不在当前会话里了，继续读只会对着空白念。
  // 以前对手动朗读放行，结果暂停状态跨会话存活、高亮卡在已删除节点上（B1）。
  function resetForNewSession() {
    const wasActive = state.playing || synth.speaking || synth.pending;
    if (wasActive) {
      autoLog('session-reset', { kind: state.playKind });
      stop();
      toast('会话已切换，朗读已停止');
    }
    state.scopeEl = null;
    clearPlayHighlight();
    markAutoBaseline();
    updateResumeUI();
  }

  // 唯一的换会话入口：先用【旧】会话号保存续读位置，再切到新会话。
  // 顺序反了的话，续读会被记到新会话名下，切回来就对不上了。
  function onSessionChange(newId) {
    saveResume();
    state.autoSession = newId;
    resetForNewSession();
  }

  function scanAuto() {
    if (!state.auto) return;
    autoWatchdog();
    const rows = document.querySelectorAll('[data-chat-turn]');
    const ids = Array.prototype.map.call(rows, (r) => r.getAttribute('data-chat-turn'));
    const list = uniqueTurnIds(ids);
    const sessionEl = document.querySelector('[data-conversation-session]');
    const sessionId = sessionEl ? (sessionEl.getAttribute('data-conversation-session') || '') : '';
    // 首次扫描：页面上已有的回合都算基线，只读之后的新回复
    if (!state.autoInit) {
      if (!list.length) return;
      state.autoInit = true;
      state.autoSession = sessionId;
      markAutoBaseline();
      return;
    }
    // 换会话：dsh 把 sessionId 写在 [data-conversation-session] 上，直接比它
    if (sessionId && state.autoSession && sessionId !== state.autoSession) {
      autoLog('new-session', { to: sessionId.slice(0, 8) });
      onSessionChange(sessionId);
      return;
    }
    if (sessionId && !state.autoSession) state.autoSession = sessionId;
    // 兜底：URL 变了，或回合号整体回退
    if (location.href !== state.autoHref || (list.length && list[list.length - 1] < state.autoBaseline)) {
      resetForNewSession();
      return;
    }
    // 基线之后的新回合：包括"还没结束、还在边生成边追加"的回合。
    // 只看最后两个，别每 250ms 把整页回合都重新拼一遍。
    const tail = list.length ? list.slice(-2) : [];
    for (const turn of tail) {
      if (turn <= state.autoBaseline) continue;
      if (state.autoSeen.has(turn) && !state.autoRead.has(turn)) continue;
      readTurnDelta(turn);
    }
  }

  function markAutoBaseline() {
    const rows = document.querySelectorAll('[data-chat-turn]');
    const ids = uniqueTurnIds(Array.prototype.map.call(rows, (r) => r.getAttribute('data-chat-turn')));
    state.autoBaseline = ids.length ? ids[ids.length - 1] : 0;
    state.autoHref = location.href;
    state.autoSeen.clear();
    state.autoRead.clear();
    state.autoTurn = 0;
  }

  // 会话监听：每 800ms 比对一次 session id。独立于自动朗读——
  // "切会话要停朗读"（B1）和"记住读到哪"（F5）在自动关着时也要成立。
  let sessionWatchTimer = 0;
  function startSessionWatch() {
    if (sessionWatchTimer) return;
    sessionWatchTimer = setInterval(() => {
      const sEl = document.querySelector('[data-conversation-session]');
      const id = sEl ? (sEl.getAttribute('data-conversation-session') || '') : '';
      if (!id) return;
      if (!state.autoSession) { state.autoSession = id; return; }
      if (id !== state.autoSession) {
        onSessionChange(id);
      }
    }, 800);
  }

  let autoObserver = null;
  function startAutoWatch() {    if (autoObserver) return;
    const tick = () => {
      clearTimeout(state.autoTimer);
      state.autoTimer = setTimeout(scanAuto, 250);
    };
    autoObserver = new MutationObserver(tick);
    autoObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-chat-turn', 'data-turn-process-answer', 'data-turn-tail'],
    });
    setInterval(scanAuto, 1500); // 兜底：MutationObserver 漏掉时也能补上
  }

  // 控制台自检：__dshAutoProbe() 看当前 DOM 能不能被正确识别。
  // 先跑它确认契约，再信自动朗读。
  window.__dshAutoProbe = function () {
    const ids = uniqueTurnIds(Array.prototype.map.call(
      document.querySelectorAll('[data-chat-turn]'),
      (r) => r.getAttribute('data-chat-turn'),
    ));
    return ids.map((id) => {
      const answer = answerElOf(id);
      return {
        turn: id,
        closed: turnClosed(id),
        answer: answer
          ? (answer.hasAttribute('data-turn-process-answer')
            ? 'data-turn-process-answer'
            : 'flow-kind=' + answer.getAttribute('data-chat-flow-kind'))
          : null,
        kinds: autoRows(id).map((r) => r.getAttribute('data-chat-flow-kind')),
        seen: state.autoSeen.has(id),
      };
    });
  };
  window.__dshAutoScan = scanAuto;

  // 排查"到底会被念成什么"：返回完整可读流文本（不截断）
  window.__dshStreamText = function (turnId) {
    const ids = uniqueTurnIds(Array.prototype.map.call(
      document.querySelectorAll('[data-chat-turn]'),
      (r) => r.getAttribute('data-chat-turn'),
    ));
    const id = turnId || ids[ids.length - 1];
    return id ? collectTurnStream(id).text : '';
  };

  // 排查"哪些行会被念"：回答行、问题卡片、被跳过的过程行，一眼看清
  window.__dshStreamProbe = function (turnId) {
    const ids = uniqueTurnIds(Array.prototype.map.call(
      document.querySelectorAll('[data-chat-turn]'),
      (r) => r.getAttribute('data-chat-turn'),
    ));
    const id = turnId || ids[ids.length - 1];
    if (!id) return null;
    const rows = autoRows(id).map((r) => ({
      kind: r.getAttribute('data-chat-flow-kind'),
      group: r.getAttribute('data-chat-group-part'),
      reasoning: isReasoningRow(r),
      nested: isNestedTurnRow(r),
      len: (r.textContent || '').length,
      head: (r.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
    }));
    const stream = collectTurnStream(id);
    const hiddenBlocks = autoRows(id).reduce(
      (n, r) => n + Array.prototype.filter.call(r.querySelectorAll(BLOCK_SEL), (el) => !isRendered(el)).length,
      0,
    );
    return {
      turn: id,
      closed: turnClosed(id),
      rows,
      streamEls: stream.els.length,
      streamLen: stream.text.length,
      streamHead: stream.text.replace(/\s+/g, ' ').slice(0, 120),
      hiddenBlocks,
      rec: state.autoRead.get(id) || null,
    };
  };

  // INV1 的探针：任何时刻 synth 和 local 至多一个为 true
  window.__dshSources = function () {
    return {
      synth: !!(synth.speaking || synth.pending),
      local: !!state.localAudio,
      playing: state.playing,
      paused: state.paused,
      mode: state.playing ? (state.paused ? 'paused' : 'playing') : 'idle',
      kind: state.playKind,
    };
  };

  // B1/B2 的探针（只读）：高亮还连不连着、两个引擎在不在响、读到第几句
  window.__dshHlProbe = function () {
    const sEl = document.querySelector('[data-conversation-session]');
    const boxes = Array.from(document.querySelectorAll('.dshr-play-hl'));
    const scope = state.scopeEl;
    const firstScope = Array.isArray(scope) ? scope[0] : scope;
    return {
      session: sEl ? (sEl.getAttribute('data-conversation-session') || '') : '',
      playing: state.playing,
      paused: state.paused,
      synth: !!(synth.speaking || synth.pending),
      local: !!state.localAudio,
      scopeConnected: !!(firstScope && firstScope.isConnected),
      boxes: boxes.length,
      boxDisplay: boxes.length ? (boxes[0].style.display || '') : '',
      index: state.index,
      sentences: state.sentences.length,
      hlTrace: window.__dshHlTrace,
      cacheNormLen: state.hlCache && state.hlCache.norm ? state.hlCache.norm.length : 0,
      chunkIndex: state.hlChunk ? state.hlChunk.index : -1,
      chunkLen: state.hlChunk && state.hlChunk.text ? state.hlChunk.text.length : 0,
      startCount: state.startCount || 0,
      boundaryCount: state.boundaryCount || 0,
      sinceUserScroll: Date.now() - (state.lastUserScroll || 0),
      scrollTrace: window.__dshScrollTrace.slice(-5),
      hlPerf: { calls: hlPerf.calls, maxMs: hlPerf.maxMs },
    };
  };

  function docOf(node) {
    return (node && node.ownerDocument) || document;
  }

  // 穿透 shadow DOM 取命中元素（画布类插件常把文字放进 shadow root）
  function deepElementFromPoint(x, y, doc) {
    const d = doc || document;
    let el = d.elementFromPoint(x, y);
    let guard = 0;
    while (el && el.shadowRoot && guard < 5) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
      guard += 1;
    }
    return el;
  }

  // 点击位置 → 命中的块 → 该块在全文里的起始偏移
  function offsetOfBlockAtPoint(x, y, blocks, doc) {
    const el = deepElementFromPoint(x, y, doc);
    if (!el) return null;
    for (let i = 0; i < blocks.length; i += 1) {
      if (blocks[i].el === el || blocks[i].el.contains(el)) return blocks[i].start;
    }
    return null;
  }

  // 鼠标所在的那一行：不依赖 caretRangeFromPoint，直接按字形的行矩形找
  function blockOf(el) {
    let b = el;
    while (b && !BLOCK_TAGS.test(b.tagName || '')) b = b.parentElement;
    return b;
  }

  function lineRectAt(x, y, doc, strict) {
    const el = deepElementFromPoint(x, y, doc);
    if (!el) return null;
    const block = blockOf(el);
    if (!block) return null;
    const d = docOf(block);
    const walker = d.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let node;
    const candidates = [];
    while ((node = walker.nextNode())) {
      const len = (node.textContent || '').length;
      if (!len) continue;
      const r = d.createRange();
      r.setStart(node, 0);
      r.setEnd(node, len);
      const rects = Array.prototype.slice.call(r.getClientRects());
      for (let i = 0; i < rects.length; i += 1) {
        const rect = rects[i];
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (y >= rect.top - 2 && y <= rect.bottom + 2 && x >= rect.left - 60 && x <= rect.right + 60) {
          return { node, rect, block };
        }
        candidates.push({ node, rect, block });
      }
    }
    // 悬停时只认命中：不要"最近的一行"，否则鼠标没在文字上也会亮
    if (strict) return null;
    // 点在行与行之间的缝里时，取垂直距离最近的一行（否则会退回从头读）
    let best = null;
    let bestScore = Infinity;
    for (const c of candidates) {
      const cy = (c.rect.top + c.rect.bottom) / 2;
      const farX = x < c.rect.left - 80 || x > c.rect.right + 80;
      const score = Math.abs(cy - y) + (farX ? 40 : 0) + (cy < y ? 0.5 : 0); // 缝隙里优先取下一行
      if (score < bestScore) { bestScore = score; best = c; }
    }
    return bestScore <= 60 ? best : null;
  }

  window.__dshLineAt = (x, y) => {
    const hit = lineRectAt(x, y, document);
    return hit ? { top: hit.rect.top, bottom: hit.rect.bottom, left: hit.rect.left, right: hit.rect.right, block: hit.block.tagName } : null;
  };

  // 鼠标位置对应的文本插入点（比按行矩形猜更准，行距缝隙里也能落到位）
  function caretAt(x, y, doc) {
    const d = doc || document;
    try {
      if (typeof d.caretPositionFromPoint === 'function') {
        const p = d.caretPositionFromPoint(x, y);
        if (p && p.offsetNode) return { node: p.offsetNode, offset: p.offset };
      }
      if (typeof d.caretRangeFromPoint === 'function') {
        const r = d.caretRangeFromPoint(x, y);
        if (r && r.startContainer) return { node: r.startContainer, offset: r.startOffset };
      }
    } catch (err) { /* 忽略 */ }
    return null;
  }

  // 点击位置 → 全文偏移：先问浏览器光标落在哪，再用"鼠标实际压住的那一块"校正。
  // 点在行与行之间的缝里时，caret 会被吸到上一段，导致从上一句开始念。
  function offsetOfLineAtPoint(x, y, blocks, doc) {
    const d = doc || document;
    const caret = caretAt(x, y, d);
    const hitEl = deepElementFromPoint(x, y, d);
    const indexOf = (node) => {
      if (!node) return -1;
      for (let i = 0; i < blocks.length; i += 1) {
        const el = blocks[i].el;
        if (el === node || el.contains(node)) return i;
      }
      return -1;
    };
    const caretIdx = caret && caret.node ? indexOf(caret.node) : -1;
    const hitIdx = indexOf(hitEl);
    if (hitIdx >= 0 && hitIdx !== caretIdx) return blocks[hitIdx].start;
    if (caretIdx < 0) return null;
    const block = blocks[caretIdx];
    try {
      const cr = docOf(block.el).createRange();
      cr.selectNodeContents(block.el);
      cr.setEnd(caret.node, Math.min(caret.offset, (caret.node.textContent || '').length));
      return block.start + cr.toString().length;
    } catch (err) {
      return block.start;
    }
  }

  /* ---------------- 朗读中的当前字高亮 ---------------- */

  // 每个文档一套覆盖框：顶层文档一套，同源 iframe 各一套
  const playHlDocs = new Map();
  function hlListFor(doc) {
    if (!playHlDocs.has(doc)) playHlDocs.set(doc, []);
    return playHlDocs.get(doc);
  }
  function ensurePlayHl(i, doc) {
    const d = doc || document;
    const list = hlListFor(d);
    if (!list[i]) {
      const el = d.createElement('div');
      el.className = 'dshr-play-hl';
      el.style.cssText = 'position:fixed;z-index:2147483645;pointer-events:none;'
        + 'background:rgba(255,214,102,.26);border-radius:2px;display:none;box-sizing:border-box;'
        + 'transition:left .06s linear,top .06s linear,width .06s linear,height .06s linear';
      (d.body || d.documentElement).appendChild(el);
      list[i] = el;
    }
    return list[i];
  }
  function clearPlayHighlight() {
    playHlDocs.forEach((list) => list.forEach((el) => { if (el) el.style.display = 'none'; }));
  }

  function buildHlCache(scopeEl) {
    if (!scopeEl) return null;
    const els = Array.isArray(scopeEl) ? scopeEl : [scopeEl];
    if (!els.length) return null;
    const nodes = [];
    let raw = '';
    for (const el of els) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (!node.parentElement || !isRendered(node.parentElement)) continue;
        const t = node.textContent || '';
        if (!t) continue;
        nodes.push({ node, start: raw.length, len: t.length });
        raw += t;
      }
      raw += '\n'; // 与 textFromBlocks 的段间分隔对齐；norm 会去掉空白
    }
    if (!raw) return null;
    let norm = '';
    const map = [];
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (/\s/.test(ch)) continue;
      norm += ch;
      map.push(i);
    }
    return { nodes, raw, norm, map, scope: scopeEl };
  }

  function locatePos(cache, pos) {
    for (let i = 0; i < cache.nodes.length; i += 1) {
      const n = cache.nodes[i];
      if (pos >= n.start && pos < n.start + n.len) return { node: n.node, offset: pos - n.start };
    }
    const last = cache.nodes[cache.nodes.length - 1];
    return last ? { node: last.node, offset: last.len } : null;
  }

  function ensureCache(scopeEl) {
    if (!state.hlCache || state.hlCache.scope !== scopeEl) {
      state.hlCache = buildHlCache(scopeEl);
    }
    return state.hlCache;
  }

  // 让当前朗读位置始终靠近视口中线：像提词器一样平滑下滚
  // B2 探针：最近几次滚动决策，回答"为什么视野没跟"
  window.__dshScrollTrace = [];
  function scrollTrace(entry) {
    window.__dshScrollTrace.push(Object.assign({ at: Date.now() }, entry));
    if (window.__dshScrollTrace.length > 30) window.__dshScrollTrace.shift();
  }

  // 找最近的可滚动祖先：axis = 'x' 横向（表格 / 卡片），'y' 纵向
  function scrollableAncestor(node, axis) {
    const win = (node && node.ownerDocument && node.ownerDocument.defaultView) || window;
    const rootBody = (node && node.ownerDocument && node.ownerDocument.body) || document.body;
    let p = node && node.parentElement;
    while (p && p !== rootBody) {
      const st = win.getComputedStyle(p);
      if (axis === 'x') {
        if (/(auto|scroll)/.test(st.overflowX) && p.scrollWidth > p.clientWidth + 8) return { el: p, win };
      } else if (/(auto|scroll)/.test(st.overflowY) && p.scrollHeight > p.clientHeight + 8) {
        return { el: p, win };
      }
      p = p.parentElement;
    }
    return { el: null, win };
  }

  function revealRect(rect, node) {
    if (!rect) { scrollTrace({ skip: 'no-rect' }); return; }
    if (state.paused) { scrollTrace({ skip: 'paused' }); return; }
    const now = Date.now();
    // 用户刚手动滚过，先别抢控制权
    if (now - (state.lastUserScroll || 0) < 2000) {
      scrollTrace({ skip: 'user-scroll', age: now - (state.lastUserScroll || 0) });
      return;
    }

    const y = scrollableAncestor(node, 'y');
    const x = scrollableAncestor(node, 'x');
    const win = y.win;
    const vh = win.innerHeight || window.innerHeight;
    const vDelta = rect.top - vh * 0.45;
    // 横向：表格 / 卡片比视口宽时，当前字超出可见范围就横向跟一下
    const xBox = x.el
      ? x.el.getBoundingClientRect()
      : { left: 0, right: win.innerWidth || window.innerWidth };
    const margin = 60;
    // 横向翻页而不是逐字挪：字碰到右边就把整页翻过去，让当前字回到左边，
    // 右边留出一整屏「接下来要读的」——符合"先扫一眼、再逐字看"的阅读习惯。
    const pad = 80;
    let hDelta = 0;
    if (x.el) {
      if (rect.right > xBox.right - margin) hDelta = rect.left - (xBox.left + pad);
      else if (rect.left < xBox.left + 2) hDelta = rect.left - (xBox.left + pad);
    }

    const needV = Math.abs(vDelta) >= 8;
    const needH = Math.abs(hDelta) >= 8;
    if (!needV && !needH) { scrollTrace({ skip: 'in-place', delta: Math.round(vDelta), dx: Math.round(hDelta) }); return; }

    // 横向不节流：卡片宽度有限，字一过边就立刻跟。瞬时滚动没有动画，不会和别的东西打架。
    if (needH) {
      const scroller = x.el;
      const sName = scroller ? String(scroller.className || scroller.tagName).slice(0, 28) : 'window-x';
      const before = scroller ? scroller.scrollLeft : win.scrollX;
      scrollTrace({ scrollX: Math.round(hDelta), left: Math.round(rect.left), right: Math.round(rect.right), scroller: sName, before: Math.round(before) });
      try {
        if (scroller) scroller.scrollLeft = before + hDelta;
        else win.scrollTo(win.scrollX + hDelta, win.scrollY);
      } catch (err) { /* 忽略 */ }
      // 横向滚完内容坐标变了，立刻按新位置重画高亮，不然框会停在旧坐标
      if (state.hlChunk) queueCharHighlight(state.scopeEl, state.hlChunk.text, state.hlChunk.index);
    }

    if (needV) {
      // 我们自己刚滚过，等它稳定，避免和滚动事件互相拉扯
      if (now - (state.autoScrollAt || 0) < 500) { scrollTrace({ skip: 'just-scrolled' }); return; }
      if (now - (state.lastScrollAt || 0) < 250) { scrollTrace({ skip: 'throttled' }); return; }
      state.lastScrollAt = now;
      state.autoScrollAt = now;
      const scroller = y.el;
      const sName = scroller ? String(scroller.className || scroller.tagName).slice(0, 28) : 'window';
      const before = scroller ? scroller.scrollTop : win.scrollY;
      scrollTrace({ scroll: Math.round(vDelta), top: Math.round(rect.top), scroller: sName, before: Math.round(before) });
      try {
        if (scroller) scroller.scrollBy({ top: vDelta, behavior: 'smooth' });
        else win.scrollBy({ top: vDelta, behavior: 'smooth' });
        // 平滑滚动可能被页面的 scroll anchoring 吃掉：450ms 后没动就瞬时补一次
        setTimeout(() => {
          try {
            const after = scroller ? scroller.scrollTop : win.scrollY;
            if (Math.abs(after - before) < 4) {
              scrollTrace({ retry: 'instant', scroller: sName });
              if (scroller) scroller.scrollTop = before + vDelta;
              else win.scrollTo(win.scrollX, win.scrollY + vDelta);
            }
          } catch (err) { /* 忽略 */ }
        }, 450);
        // 滚动动画结束后再定位一次，高亮框才不会被留在旧位置（只定位，不再滚）
        clearTimeout(state.scrollTimer);
        state.scrollTimer = setTimeout(() => {
          if (state.playing && state.hlChunk && state.scopeEl && state.scopeEl.length && !state.paused) {
            highlightChar(state.scopeEl, state.hlChunk.text, state.hlChunk.index, { noScroll: true });
          }
        }, 420);
      } catch (err) { /* 忽略 */ }
    }
  }

  // 逐字高亮：charIndex 是这一段文本里的字符下标
  // B2 探针：记录最近一次高亮尝试的结果，回答"为什么没画出来"
  window.__dshHlTrace = { reason: 'init' };
  function hlTrace(reason, extra) {
    window.__dshHlTrace = Object.assign({ reason, at: Date.now() }, extra || {});
  }
  // 性能计数：调用次数 + 单次最久耗时（毫秒）
  const hlPerf = { calls: 0, maxMs: 0 };

  function highlightChar(scopeEl, chunkText, charIndex, opts) {
    const t0 = performance.now();
    const els = Array.isArray(scopeEl) ? scopeEl : (scopeEl ? [scopeEl] : []);
    if (!els.length || !chunkText) { hlTrace('no-input'); return; }
    const cache = ensureCache(els);
    if (!cache) { hlTrace('no-cache'); return; }
    try {
      let ci = Math.max(0, Math.min(charIndex, chunkText.length - 1));
      let guard = 0;
      while (ci < chunkText.length - 1 && /\s/.test(chunkText[ci]) && guard < 30) { ci += 1; guard += 1; }
      // 段锚定：先找这段开头在 norm 里的位置，之后用"段内偏移"直接算，
      // 不再用窗口搜索——重复词不会再把高亮带到别的代码块（B6 的根因）。
      if (state.hlNormChunk !== chunkText) {
        const head = chunkText.slice(0, 20).replace(/\s+/g, '');
        let s = -1;
        if (head.length >= 2) {
          s = cache.norm.indexOf(head, Math.max(0, state.hlSearchPos || 0));
          if (s < 0) s = cache.norm.indexOf(head);
        }
        state.hlNormStart = s;
        state.hlNormChunk = chunkText;
      }
      let normPos = -1;
      if (state.hlNormStart >= 0) {
        normPos = state.hlNormStart + chunkText.slice(0, ci).replace(/\s+/g, '').length;
      }
      if (normPos < 0) {
        // 段首锚点没找到时的兜底：窗口从 14 递减到 4 再试
        const from = Math.max(0, (state.hlSearchPos || 0) - 80);
        let hit = null;
        for (const win of [14, 8, 4]) {
          const winStart = Math.max(0, Math.min(ci, chunkText.length - win));
          const context = chunkText.slice(winStart, winStart + win).replace(/\s+/g, '');
          if (context.length < 2) continue;
          let idx = cache.norm.indexOf(context, from);
          // 找不到时只往回看一小段，绝不回到全文开头
          if (idx < 0) idx = cache.norm.indexOf(context, Math.max(0, from - 120));
          if (idx < 0) continue;
          const targetOffset = chunkText.slice(winStart, ci).replace(/\s+/g, '').length;
          hit = { idx, context, targetOffset };
          break;
        }
        if (!hit) { hlTrace('not-found', { ci, normLen: cache.norm.length }); return; }
        normPos = hit.idx + Math.min(hit.targetOffset, hit.context.length - 1);
        state.hlSearchPos = hit.idx + hit.context.length;
      } else {
        if (normPos >= cache.norm.length) { hlTrace('anchor-overflow', { normPos, len: cache.norm.length }); return; }
        state.hlSearchPos = normPos + 1;
      }
      state.hlChunk = { text: chunkText, index: charIndex };

      const pos = Math.min(cache.map.length - 1, Math.max(0, normPos));
      const startRaw = cache.map[pos];
      const endRaw = cache.map[pos] + 1;
      const a = locatePos(cache, startRaw);
      const b = locatePos(cache, endRaw);
      if (!a || !b) { hlTrace('locate-fail'); return; }
      const doc = docOf(els[0]);
      const range = doc.createRange();
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
      const rects = Array.prototype.slice.call(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length) { hlTrace('no-rects'); return; }
      clearPlayHighlight();
      const r = rects[0];
      const d = ensurePlayHl(0, doc);
      d.style.left = (r.left - 2) + 'px';
      d.style.top = (r.top - 1) + 'px';
      d.style.width = (r.width + 4) + 'px';
      d.style.height = (r.height + 2) + 'px';
      d.style.display = 'block';
      hlTrace('ok', { ci, normPos, left: Math.round(r.left), top: Math.round(r.top) });
      if (!opts || !opts.noScroll) revealRect(r, a.node);
    } catch (err) {
      hlTrace('exception', { msg: String(err && err.message || err) });
    } finally {
      hlPerf.calls += 1;
      const dt = performance.now() - t0;
      if (dt > hlPerf.maxMs) hlPerf.maxMs = Math.round(dt * 10) / 10;
    }
  }

  // 边界事件很密，用 rAF 合并
  let charTick = null;
  let pendingChar = null;
  function queueCharHighlight(scopeEl, chunkText, charIndex) {
    pendingChar = { scopeEl, chunkText, charIndex };
    if (charTick) return;
    charTick = requestAnimationFrame(() => {
      charTick = null;
      const p = pendingChar;
      pendingChar = null;
      if (p && state.playing) highlightChar(p.scopeEl, p.chunkText, p.charIndex);
    });
  }

  // 通用模式：不在聊天消息里时，向上找一段可读内容（ThoughtDAG、普通网页）
  function genericScopeAt(el) {
    let node = el;
    let best = null;
    while (node && node !== document.body) {
      const txt = (node.innerText || '').trim() || (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt.length >= 20 && txt.length <= 3000) {
        best = node;
        // 找到能装下多个段落的容器就停，避免只读到第一段
        const blocks = node.querySelectorAll('p, li, pre, h1, h2, h3, h4, h5, h6, blockquote');
        if (blocks.length >= 2) return node;
      }
      node = node.parentElement;
    }
    return best;
  }

  /* ---------------- 语音 ---------------- */

  function zhVoices() {
    const all = synth.getVoices() || [];
    const isZh = (v) => /zh[-_]?CN|zh[-_]?HK|zh[-_]?TW|Chinese|中文|普通话|普通話|國語|粤語|粵語/i
      .test(v.lang + ' ' + v.name);
    const zh = all.filter(isZh);
    const pool = zh.length ? zh : all;
    // 本机音色优先（在线音色断网就没声），其次 Microsoft/Windows 的排前面
    return pool.slice().sort((a, b) => {
      const rank = (v) => {
        let r = 0;
        if (v.localService === false) r += 10;
        if (!/Microsoft|Windows/i.test(v.name)) r += 1;
        return r;
      };
      return rank(a) - rank(b);
    });
  }

  const PREFERRED = ['Yunxi', 'Xiaoxiao', '云希', '晓晓', 'Yaoyao', '瑶瑶', 'Yunjian', '云健', 'Kangkang', '康康'];

  function pickVoice() {
    const voices = zhVoices();
    if (!voices.length) return null;
    const saved = voices.find((v) => v.name === state.voiceName);
    if (saved) return saved;

    // 只在本机音色里挑：在线音色（Yunxi/Xiaoxiao 这类 Natural）每次开口都要走网络，
    // 表现就是"点了朗读要卡好几秒"。本机音色没有这个问题。
    const local = voices.filter((v) => v.localService !== false);
    const pool = local.length ? local : voices;
    for (const key of PREFERRED) {
      const hit = pool.find((v) => v.name.toLowerCase().includes(key.toLowerCase()));
      if (hit) return hit;
    }
    return pool[0];
  }

  window.__dshPickVoice = pickVoice; // 调试用：在 Console 里看实际会选哪个音色

  // 当前音色显示：本地模式固定是云健，别让人误以为系统音色就是当前音色
  function voiceBadgeText() {
    if (state.local) return '云健（本地服务）';
    return state.voiceName || '（系统默认）';
  }

  // 语音引擎冷启动是"点了朗读要等一下"的一部分：提前念一个静音串把它叫醒。
  // 浏览器若要求用户手势才能发声，这里会静默失败，不影响正常朗读。
  function warmUpEngine() {
    try {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      u.rate = 2;
      const v = pickVoice();
      if (v) u.voice = v;
      state.lastSpeakAt = Date.now();
      synth.speak(u);
    } catch (err) { /* 忽略 */ }
  }

  /* ---------------- 播放控制 ---------------- */

  // 只提前排 2 段：改语速时后面最多 2 段还按旧速度念，绝不回头重读
  // 提前排 2 段（当前 + 前方 1 段）：既不断句，改语速时等一两段就生效
  const LOOKAHEAD = 2;

  // 唯一的播放状态写入口：idle / playing / paused 三选一。
  // 以前 playing 和 paused 被十几处各自赋值，才出现了"暂停但没在播"这种非法组合。
  // 这里不 render：调用方各自决定状态栏文案。
  function setPlayback(mode) {
    const prev = state.playing ? (state.paused ? 'paused' : 'playing') : 'idle';
    if (prev === mode) return;
    state.playing = mode !== 'idle';
    state.paused = mode === 'paused';
    if (mode === 'paused') state.pausedAt = Date.now();
    else state.pausedAt = 0;
    autoLog('playback', { from: prev, to: mode });
  }

  function stop() {
    // 没在播就别 cancel：cancel() 会把语音引擎打回未初始化状态，
    // 下一次开口要多等几百毫秒——这正是"点了朗读要等一下"的主要来源。
    const wasActive = state.playing || synth.speaking || synth.pending;
    localStop();
    stopBndLoop();
    state.gen += 1;
    setPlayback('idle');
    state.chunks = [];
    state.index = 0;
    state.progress = 0;
    state.queued = 0;
    state.current = null;
    state.hlCache = null;
    state.hlNormChunk = null;
    state.hlChunk = null;
    state.hlSearchPos = 0;
    state.autoTurn = 0;
    clearPlayHighlight();
    if (wasActive) {
      try {
        // 暂停状态下 cancel() 在 Chromium 里可能无效，先 resume 再取消
        if (synth.paused) synth.resume();
        synth.cancel();
      } catch (err) { /* 忽略 */ }
      // 在线音色（如 Edge 的云健）偶尔第一次 cancel 不生效，稍后再补一次
      setTimeout(() => {
        if (!state.playing) {
          try {
            synth.cancel();
            if (synth.paused) synth.resume(); // 别把引擎留在暂停态，否则下次不出声
          } catch (err) { /* 忽略 */ }
        }
      }, 120);
      autoLog('stop', {});
    }
    render('就绪 · Alt+点击任意消息朗读');
  }

  function finish() {
    localStop();
    stopBndLoop();
    setPlayback('idle');
    state.current = null;
    state.index = state.chunks.length;
    state.progress = state.sentences.length;
    state.hlChunk = null;
    state.hlNormChunk = null;
    state.hlSearchPos = 0;
    state.autoTurn = 0;
    clearPlayHighlight();
    clearInterval(state.localTimer);
    render('朗读完成');
    autoLog('finish');
  }

  /* ---------------- 本地语音（tools/tts-server） ---------------- */

  function localStop() {
    state.localToken += 1;
    clearInterval(state.localTimer);
    const a = state.localAudio;
    state.localAudio = null;
    if (a) {
      try { a.pause(); a.src = ''; } catch (err) { /* 忽略 */ }
    }
    state.localUrls.forEach((u) => {
      if (typeof u === 'string') { try { URL.revokeObjectURL(u); } catch (err) { /* 忽略 */ } }
    });
    state.localUrls.clear();
    state.localTimings.clear();
    state.timingMaps.clear();
    setLoading(false);
  }

  // 本地服务不可用时，不要静默停：关掉本地开关，从当前段开始用系统语音接着读。
  // 这样本地服务只是"增强"，坏了也不影响主功能。
  function localFallback(reason) {
    clearInterval(state.localTimer);
    localStop();
    state.local = false;
    state.localReady = false;
    try { localStorage.setItem(LS_LOCAL, '0'); } catch (err) { /* 忽略 */ }
    const cb = document.querySelector('.dshr-local-cb');
    if (cb) cb.checked = false;
    const nameEl = root && root.querySelector('.dshr-voice-name');
    if (nameEl) nameEl.textContent = voiceBadgeText();
    toast(reason || '本地语音不可用，已切回系统语音');
    const cur = state.chunks[state.index];
    state.gen += 1;
    startFrom(cur ? cur.from : 0);
  }

  // 预取：把接下来几段的音频先取下来（blob），播的时候就不用等网络
  function localPrefetch(from) {
    const token = state.localToken;
    for (let k = from; k < Math.min(from + 2, state.chunks.length); k += 1) {
      if (state.localUrls.has(k)) continue;
      const chunk = state.chunks[k];
      if (!chunk) continue;
      const p = fetch(LOCAL_TTS + '/tts?text=' + encodeURIComponent(chunk.text) + '&priority=low')
        .then((r) => {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.blob();
        })
        .then((b) => {
          const u = URL.createObjectURL(b);
          // 预取回来时如果已经换了一批（停止/重排），直接释放，别留在 map 里
          if (token !== state.localToken) {
            try { URL.revokeObjectURL(u); } catch (err) { /* 忽略 */ }
            return null;
          }
          state.localUrls.set(k, u);
          return u;
        })
        .catch(() => {
          // 预取失败不算错：播放时会再实时取一次。不要 rethrow，否则是未处理的 rejection。
          state.localUrls.delete(k);
          return null;
        });
      state.localUrls.set(k, p); // 先占位，避免同一段重复请求
    }
  }

  // 用服务端返回的逐词时间戳定位字符；没有就回退到按比例估算
  function charIndexAt(c, chunk, ms) {
    const list = state.localTimings.get(c);
    if (!list || !list.length) return null;
    let map = state.timingMaps.get(c);
    if (!map) {
      map = [];
      let cursor = 0;
      for (const item of list) {
        const idx = chunk.text.indexOf(item.w, cursor);
        if (idx < 0) continue;
        map.push({ t: item.t, i: idx });
        cursor = idx + item.w.length;
      }
      state.timingMaps.set(c, map);
    }
    if (!map.length) return null;
    let cur = 0;
    for (const m of map) {
      if (ms >= m.t) cur = m.i;
      else break;
    }
    return cur;
  }

  function localAudioFor(c, token) {
    const chunk = state.chunks[c];
    if (!chunk) { finish(); return; }
    const cachedBlob = state.localUrls.get(c);
    const useBlob = typeof cachedBlob === 'string';
    state.loadingCached = useBlob;
    state.loadingCachedResolved = useBlob;
    // 并行查询缓存状态（不阻塞播放），只用于决定是否把这次耗时计入学习样本
    if (!useBlob) {
      fetch(LOCAL_TTS + '/stat?text=' + encodeURIComponent(chunk.text))
        .then((r) => r.json())
        .then((j) => { state.loadingCached = !!j.cached; state.loadingCachedResolved = true; })
        .catch(() => { state.loadingCachedResolved = true; });
    }
    const src = useBlob
      ? cachedBlob
      : (LOCAL_TTS + '/tts?text=' + encodeURIComponent(chunk.text) + '&priority=high');
    const audio = new Audio(src);
    audio.volume = Math.max(0, Math.min(1, Number.isFinite(state.volume) ? state.volume : 1));
    audio.playbackRate = state.rate || 1;
    state.localAudio = audio;
    const paint = () => {
      if (token !== state.localToken) return;
      if (audio.paused) return;
      const dur = audio.duration;
      if (!dur || !isFinite(dur)) return;
      const frac = Math.min(1, audio.currentTime / dur);
      const span = (chunk.to != null ? chunk.to : chunk.from + 1) - chunk.from;
      state.progress = chunk.from + frac * span;
      if (state.scopeEl && state.scopeEl.length) {
        const exact = charIndexAt(c, chunk, audio.currentTime * 1000);
        const ci = exact != null ? exact : Math.floor(frac * chunk.text.length);
        highlightChar(state.scopeEl, chunk.text, Math.min(chunk.text.length - 1, ci));
      }
      render();
    };
    audio.ontimeupdate = paint;
    // timeupdate 只有 4Hz，高亮会一跳一跳；补一个 80ms 的定时器让它跟得紧一些
    clearInterval(state.localTimer);
    state.localTimer = setInterval(paint, 80);
    audio.onended = () => {
      if (token !== state.localToken) return;
      clearInterval(state.localTimer);
      if (c + 1 < state.chunks.length) localPlay(c + 1);
      else finish();
    };
    audio.onerror = () => {
      if (token !== state.localToken) return;
      localFallback('本地语音播放失败，已切回系统语音');
    };
    // 时间戳可能比音频晚一点写入服务端缓存，空结果时重试几次
    const loadTimings = (attempt) => {
      fetch(LOCAL_TTS + '/timings?text=' + encodeURIComponent(chunk.text))
        .then((r) => r.json())
        .then((list) => {
          if (token !== state.localToken) return;
          if (Array.isArray(list) && list.length) { state.localTimings.set(c, list); return; }
          if (attempt < 4) setTimeout(() => loadTimings(attempt + 1), 500);
        })
        .catch(() => { /* 没有时间戳就用估算 */ });
    };
    loadTimings(0);
    audio.addEventListener('playing', () => {
      if (token !== state.localToken) return;
      noteLatency();
      setLoading(false);
      if (!state.localTimings.has(c)) loadTimings(2);
    });
    audio.play().catch(() => {
      if (token !== state.localToken) return;
      localFallback('本地语音播放被拦截，已切回系统语音');
    });
    // 下一段延后预取：先让当前段出声，避免抢走连接
    setTimeout(() => { if (token === state.localToken) localPrefetch(c + 1); }, 600);
  }

  // 本地模式：首段只放第一句，让声音尽快出来；后面再按 150 字合并
  function localBuildChunks(idx) {
    const first = state.sentences[idx];
    if (!first) return [];
    // 首段压到 12–14 字：合成和缓冲都更快，先出声再继续
    const LIMIT = 14;
    let head = first;
    if (first.length > LIMIT) {
      let cut = -1;
      for (let i = 4; i < LIMIT; i += 1) {
        if (/[，,、：:；;]/.test(first[i])) { cut = i; break; }
      }
      if (cut < 0) cut = LIMIT - 1;
      head = first.slice(0, cut + 1);
    }
    const chunks = [{ text: head, from: idx, to: idx + 1 }];
    const tail = first.slice(head.length);
    if (tail) chunks.push({ text: tail, from: idx, to: idx + 1 });
    return chunks.concat(buildChunksFrom(idx + 1, 150));
  }

  // 一段一个音频：当前段播的时候，后两段已经在本地备好
  function localPlay(c) {
    // INV1：开始本地音频前，先确保系统语音不在响（两个引擎互斥）
    if (synth.speaking || synth.pending) {
      state.gen += 1;
      synth.cancel();
    }
    const token = ++state.localToken;
    localStop();
    state.localToken = token;
    const chunk = state.chunks[c];
    if (!chunk) { finish(); return; }
    setPlayback('playing');
    state.index = c;
    state.progress = chunk.from;
    state.current = chunk.text;
    state.hlSearchPos = 0;
    render();
    setLoading(true, chunk.text.length);
    localAudioFor(c, token);
  }

  function localPing() {
    return fetch(LOCAL_TTS + '/health', { cache: 'no-store' })
      .then((r) => r.json())
      .then((j) => {
        state.localReady = !!(j && j.ok);
        if (state.localReady && state.local) render('本地语音已就绪 · ' + (j.voice || ''));
        return state.localReady;
      })
      .catch(() => { state.localReady = false; return false; });
  }

  function queueOne(i, gen) {
    const chunk = state.chunks[i];
    if (!chunk) return;
    const u = new SpeechSynthesisUtterance(chunk.text);
    u.lang = 'zh-CN';
    u.rate = state.rate;
    u.volume = Number.isFinite(state.volume) ? state.volume : 1;
    const voice = pickVoice();
    if (voice) u.voice = voice;

    u.onstart = () => {
      if (gen !== state.gen) return;
      state.startCount = (state.startCount || 0) + 1;
      state.index = i;
      state.progress = chunk.from;
      state.current = chunk.text;
      state.boundary = null;
      state.bnd = { i, char: 0, at: performance.now(), rate: 0, sawBoundary: false };
      state.bndLast = 0;
      state.hlNormChunk = null; // 新段重新锚定
      startBndLoop();
      if (state.scopeEl && state.scopeEl.length) {
        // 不要在这里重置 hlSearchPos：每段都从全文开头找，重复词就会跳回前一段。
        // 位置只在"新开一次朗读 / 跳转 / 重读"时归零（stop、seekTo、replayCurrent）。
        queueCharHighlight(state.scopeEl, chunk.text, 0);
      }
      render();
    };

    // 记录"念到第几个字"，同时把高亮挪到当前字
    u.onboundary = (ev) => {
      if (gen !== state.gen) return;
      state.boundaryCount = (state.boundaryCount || 0) + 1;
      if (typeof ev.charIndex !== 'number') return;
      const now = performance.now();
      const prev = state.bnd;
      // 用相邻两次 boundary 的间隔校准语速（字/秒）
      let rate = 0;
      if (prev && prev.i === i && ev.charIndex > prev.char) {
        const dt = (now - prev.at) / 1000;
        if (dt > 0.05) rate = (ev.charIndex - prev.char) / dt;
      }
      state.bnd = { i, char: ev.charIndex, at: now, rate: rate || (prev && prev.rate) || 0, sawBoundary: true };
      // boundary 可能落后于插值已经画到的位置：只前进不后退
      const target = Math.max(state.bndLast || 0, ev.charIndex);
      state.bndLast = target;
      state.boundary = { i, charIndex: ev.charIndex };
      // 段内也推进进度条，否则一段几百字走完条都不动
      const span = (chunk.to != null ? chunk.to : chunk.from + 1) - chunk.from;
      const frac = chunk.text.length ? Math.min(1, Math.max(0, ev.charIndex / chunk.text.length)) : 0;
      state.progress = chunk.from + frac * span;
      render();
      if (state.scopeEl && state.scopeEl.length) queueCharHighlight(state.scopeEl, chunk.text, target);
    };

    u.onend = () => {
      if (gen !== state.gen || !state.playing) return;
      // 暂停期间收到的 onend 不可信，别让它把播放推进/结束
      if (state.paused) return;
      if (i >= state.chunks.length - 1) { finish(); return; }
      fillQueue(gen);
    };

    u.onerror = (e) => {
      if (gen !== state.gen) return;
      if (state.paused) return;
      if (e.error === 'interrupted' || e.error === 'canceled') return;
      if (!state.warned) {
        state.warned = true;
        if (e.error === 'not-allowed') toast('浏览器拦住了语音：先点一下页面任意处再试');
        else if (e.error === 'audio-busy') toast('音频设备被占用，关掉别的播放器再试');
        else toast('语音合成失败：' + e.error);
      }
      if (i >= state.chunks.length - 1) finish();
      else fillQueue(gen);
    };

    // 引擎可能被"暂停后停止"留在 paused，先恢复再开口
    if (synth.paused) { try { synth.resume(); } catch (err) { /* 忽略 */ } }
    synth.speak(u);
  }

  function fillQueue(gen) {
    const g = gen === undefined ? state.gen : gen;
    while (state.playing
      && state.queued < state.chunks.length
      && state.queued - state.index < LOOKAHEAD) {
      queueOne(state.queued, g);
      state.queued += 1;
    }
  }

  // 从第 sentenceIndex 句开始读
  function startFrom(sentenceIndex) {
    if (!state.sentences.length) {
      toast('先读一条消息');
      return;
    }
    const idx = Math.max(0, Math.min(sentenceIndex, state.sentences.length - 1));
    // INV1：开始系统语音前，先确保本地音频不在响（两个引擎互斥）
    localStop();
    // 只有真的在播时才需要先取消；空闲时 cancel() 反而会让引擎重新初始化，拖慢开口
    const wasActive = state.playing || synth.speaking || synth.pending;
    if (wasActive) synth.cancel();
    state.gen += 1;
    const gen = state.gen;
    state.chunks = localBuildChunks(idx);
    state.index = 0;
    state.progress = idx;
    state.queued = 0;
    setPlayback('playing');
    state.warned = false;
    state.current = null;
    render();
    // cancel 之后紧跟 speak 可能重放旧队列，这时才需要等一小会儿
    const delay = wasActive ? 80 : 0;
    if (delay) setTimeout(() => { if (gen === state.gen) fillQueue(gen); }, delay);
    else fillQueue(gen);
  }

  // 从某个字符偏移处对应的句子开始读
  function playTextFrom(text, offset, label) {
    if (state.playKind === 'manual') autoLog('manual-play', { textLen: String(text || '').length });
    stop();
    state.sentences = splitSentences(text);
    if (!state.sentences.length) {
      render('没有可朗读的文字');
      return;
    }
    let idx = 0;
    // 用原文位置映射，而不是"句子长度累加"：连续空白、段落分隔都不计入长度，
    // 累加会越走越偏，点击的位置越靠后越容易落到下面几句。
    const starts = sentenceStarts(String(text || ''), state.sentences);
    const off = Number(offset) || 0;
    for (let i = 0; i < starts.length; i += 1) {
      if (starts[i] <= off) idx = i;
      else break;
    }
    toast('从第 ' + (idx + 1) + ' / ' + state.sentences.length + ' 句开始');
    if (state.local) {
      if (!state.localReady) {
        toast('本地语音服务未启动');
        state.local = false;
        localStorage.setItem(LS_LOCAL, '0');
        startFrom(idx);
        return;
      }
      state.chunks = localBuildChunks(idx);
      state.queued = 0;
      localPlay(0);
      return;
    }
    startFrom(idx);
  }

  function play(text, label, kind) {
    state.playKind = kind || 'manual';
    playTextFrom(text, 0, label);
  }

  // 从头重读这条消息（F2）。本地/系统两条路径都走，跟 seekTo 同一套分支。
  function replayCurrent() {
    if (!state.sentences.length) { toast('先读一条消息'); return; }
    state.hlSearchPos = 0; // 从头重读，位置归零
    if (state.local && state.localReady) {
      stop();
      state.chunks = localBuildChunks(0);
      state.queued = 0;
      localPlay(0);
      toast('从头重读这条');
      return;
    }
    startFrom(0);
    toast('从头重读这条');
  }

  // 长暂停后 Chrome 的 resume() 经常静默失效：speaking 仍为 true、paused 卡住。
  // 超过 8 秒的暂停不走 resume，直接取消并从当前段重排。
  const LONG_PAUSE_MS = 8000;

  function hardResume(reason) {
    const cur = state.chunks[state.index];
    const from = cur ? cur.from : 0;
    startFrom(from);
    if (reason) toast(reason);
  }

  // B5：暂停时用户滚动，高亮要贴着文字走。
  // 只靠 scroll 事件不够稳（滚动可能发生在内部容器上），
  // 暂停期间用 120ms 定时器重算位置，代价很小；恢复/停止后自动停。
  let pausedHlTimer = 0;
  function startPausedHlLoop() {
    if (pausedHlTimer) return;
    pausedHlTimer = setInterval(() => {
      if (!state.paused || !state.hlChunk || !state.scopeEl || !state.scopeEl.length) {
        clearInterval(pausedHlTimer);
        pausedHlTimer = 0;
        return;
      }
      highlightChar(state.scopeEl, state.hlChunk.text, state.hlChunk.index, { noScroll: true });
    }, 120);
  }

  // 两个 boundary 事件之间按语速插值，让高亮连续走，而不是一格一格跳。
  // 有些音色（尤其在线自然音色）boundary 很稀疏，甚至只在一段开头报一次。
  let bndTimer = 0;
  function stopBndLoop() {
    clearInterval(bndTimer);
    bndTimer = 0;
    state.bnd = null;
  }
  function startBndLoop() {
    if (bndTimer) return;
    bndTimer = setInterval(() => {
      if (!state.playing || state.paused) return;
      const b = state.bnd;
      if (!b) return;
      const chunk = state.chunks[b.i];
      if (!chunk || b.i !== state.index) return;
      if (!state.scopeEl || !state.scopeEl.length) return;
      const rate = Math.min(12, b.rate > 0 ? b.rate : 4 * (state.rate || 1)); // 字/秒
      const elapsed = (performance.now() - b.at) / 1000;
      const est = Math.min(chunk.text.length - 1, Math.floor(b.char + elapsed * rate));
      if (est <= (state.bndLast || 0)) return;
      // 有 boundary 时只小幅领先；事件很稀疏或接近段尾时放宽，保证能跟上
      const nearEnd = chunk.text.length - b.char <= 10;
      const sparse = elapsed > 0.8; // 距离上次事件超过 0.8 秒，说明这个音色报得稀
      // 完全没有 boundary 的音色，1.5 秒后按估算走
      const lead = b.sawBoundary
        ? (nearEnd ? 999 : (sparse ? 10 : 4))
        : (elapsed > 1.5 ? 999 : 8);
      if (est > b.char + lead) return;
      state.bndLast = est;
      queueCharHighlight(state.scopeEl, chunk.text, est);
    }, 120);
  }

  function togglePause() {
    // 本地语音模式：直接控制 Audio 元素
    if (state.local && state.localAudio) {
      if (state.paused) {
        setPlayback('playing');
        state.localAudio.play().catch(() => {});
      } else {
        setPlayback('paused');
        state.localAudio.pause();
        startPausedHlLoop();
      }
      render();
      return;
    }
    if (!state.playing) {
      // 播放状态被意外中断（比如暂停期间收到 onend）时，按钮也能把声音拉回来
      if (state.chunks.length && state.index < state.chunks.length) {
        hardResume('继续播放');
      }
      return;
    }
    if (state.paused) {
      const pausedFor = Date.now() - (state.pausedAt || 0);
      setPlayback('playing');

      if (pausedFor > LONG_PAUSE_MS) {
        hardResume('已从当前段恢复');
        return;
      }

      synth.resume();
      if (state.bnd) state.bnd.at = performance.now(); // 别把暂停时长算进插值
      render();
      // 部分浏览器要连按两次 resume 才动
      setTimeout(() => {
        if (state.playing && !state.paused && synth.paused) synth.resume();
      }, 200);

      const gen = state.gen;
      setTimeout(() => {
        if (gen !== state.gen || !state.playing || state.paused) return;
        if (!synth.speaking || synth.paused) {
          hardResume('已从当前段恢复');
        }
      }, 1000);
    } else {
      synth.pause();
      setPlayback('paused');
      state.autoScrollAt = Date.now();
      clearTimeout(state.scrollTimer);
      startPausedHlLoop();
      render('已暂停');
    }
  }

  /* ---------------- 界面 ---------------- */

  let root, barBox, bar, statusEl, curEl, hintEl, btnPause, voiceSel, rateInput, rateLabel, volInput, volLabel, collapsed = false;

  function injectStyle() {
    const css = `
      #dsh-reader { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
        font: 12px/1.6 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        color: #e8eaed; background: rgba(24,26,31,.96); border: 1px solid rgba(255,255,255,.14);
        border-radius: 12px; box-shadow: 0 8px 28px rgba(0,0,0,.45); padding: 10px 12px;
        width: 280px; backdrop-filter: blur(8px); user-select: none; pointer-events: none; }
      /* 只有控件吃点击：面板压在输入框上时，点空白处也能落到下面的输入框 */
      #dsh-reader button, #dsh-reader input, #dsh-reader select,
      #dsh-reader label, #dsh-reader a, #dsh-reader .dshr-head,
      #dsh-reader .dshr-bar, #dsh-reader .dshr-pop { pointer-events: auto; }
      #dsh-reader[data-collapsed="1"] { width: 200px; padding: 6px 8px; }
      #dsh-reader[data-collapsed="1"] .dshr-label { display: none; }
      #dsh-reader[data-collapsed="1"] .dshr-row { margin-top: 4px; gap: 4px; }
      #dsh-reader[data-collapsed="1"] button { padding: 1px 4px; font-size: 11px; line-height: 16px; }
      #dsh-reader[data-collapsed="1"] .dshr-min,
      #dsh-reader[data-collapsed="1"] .dshr-close { width: 18px; padding: 1px 0; }
      #dsh-reader[data-collapsed="1"] .dshr-bar { height: 6px; margin-top: 4px; }
      #dsh-reader[data-collapsed="1"] .dshr-head button { width: 18px; padding: 1px 0; font-size: 11px; }
      #dsh-reader .dshr-row { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
      #dsh-reader .dshr-row:first-child { margin-top: 0; }
      #dsh-reader button { flex: 1; cursor: pointer; border: 1px solid rgba(255,255,255,.16);
        background: rgba(255,255,255,.07); color: #e8eaed; border-radius: 8px; padding: 5px 6px; font-size: 12px; }
      #dsh-reader button:hover { background: rgba(255,255,255,.15); }
      #dsh-reader button:active { transform: translateY(1px); }
      #dsh-reader .dshr-title { font-weight: 600; font-size: 12px; opacity: .85; flex: 1; }
      #dsh-reader .dshr-head { cursor: move; }
      #dsh-reader .dshr-head button { flex: 0 0 auto; width: 24px; padding: 2px 0; }
      #dsh-reader .dshr-min { flex: 0 0 auto; width: 22px; padding: 2px 0; }
      #dsh-reader .dshr-close { flex: 0 0 auto; width: 22px; padding: 2px 0; }
      #dsh-reader .dshr-bar { position: relative; height: 10px; border-radius: 5px; background: rgba(255,255,255,.14);
        margin-top: 8px; cursor: pointer; touch-action: none; }
      #dsh-reader .dshr-bar:hover { background: rgba(255,255,255,.2); }
      #dsh-reader .dshr-bar i { display: block; height: 100%; width: 0; background: #6b8afd; border-radius: 5px;
        transition: width .2s ease; pointer-events: none; }
      #dsh-reader .dshr-hint { opacity: .5; font-size: 11px; margin-top: 4px; min-height: 14px; }
      #dsh-reader .dshr-status { opacity: .8; margin-top: 6px; min-height: 18px; word-break: break-all; }
      #dsh-reader .dshr-loading { display: none; gap: 6px; align-items: center; margin-top: 4px; color: #a9c0ff; font-size: 11px; }
      #dsh-reader .dshr-ring-track { fill: none; stroke: rgba(255,255,255,.16); stroke-width: 2.5; }
      #dsh-reader .dshr-ring { fill: none; stroke: #6b8afd; stroke-width: 2.5; stroke-linecap: round;
        stroke-dasharray: 50.27; stroke-dashoffset: 50.27; transform: rotate(-90deg); transform-origin: 10px 10px; transition: stroke-dashoffset .1s linear; }
      #dsh-reader .dshr-cur { opacity: .55; margin-top: 2px; max-height: 36px; overflow: hidden; word-break: break-all; }
      #dsh-reader select, #dsh-reader input[type=range] { width: 100%; }
      #dsh-reader select { background: rgba(255,255,255,.07); color: #e8eaed; border: 1px solid rgba(255,255,255,.16);
        border-radius: 8px; padding: 4px; font-size: 12px; }
      #dsh-reader .dshr-voicebadge { margin-top: 8px; font-size: 12px; padding: 4px 8px;
        border-radius: 8px; background: rgba(107,138,253,.16); border: 1px solid rgba(107,138,253,.5); }
      #dsh-reader .dshr-voicebadge b { color: #a9c0ff; }
      #dsh-reader .dshr-update-link { flex: 1; text-align: center; text-decoration: none;
        color: #a9c0ff; border: 1px solid rgba(107,138,253,.6); border-radius: 8px;
        padding: 4px 6px; background: rgba(107,138,253,.12); }
      #dsh-reader .dshr-update-link:hover { background: rgba(107,138,253,.22); }
      #dsh-reader .dshr-local { display: flex; align-items: center; gap: 6px; color: #c9d1e0; font-size: 11px; }
      #dsh-reader .dshr-local input { accent-color: #6b8afd; }
      #dsh-reader .dshr-start-server { flex: 1; cursor: pointer; font: inherit; color: #a9c0ff;
        border: 1px solid rgba(107,138,253,.6); border-radius: 8px; padding: 4px 6px;
        background: rgba(107,138,253,.12); }
      #dsh-reader .dshr-start-server:hover { background: rgba(107,138,253,.24); }
      #dsh-reader .dshr-tools button { flex: 1; font-size: 11px; padding: 4px 4px; }
      #dsh-reader .dshr-resume { flex: 1; cursor: pointer; font: inherit; color: #a9c0ff;
        border: 1px solid rgba(107,138,253,.6); border-radius: 8px; padding: 4px 6px;
        background: rgba(107,138,253,.12); }
      #dsh-reader .dshr-resume:hover { background: rgba(107,138,253,.24); }
      #dsh-reader .dshr-local-help { color: #8fa6d8; font-size: 11px; text-decoration: underline; opacity: .85; }
      #dsh-reader .dshr-kbd { opacity: .55; font-size: 11px; margin-top: 6px; }
      #dsh-reader .dshr-pop { position: absolute; left: 0; right: 0; bottom: calc(100% + 6px);
        background: rgba(24,26,31,.98); border: 1px solid rgba(255,255,255,.16);
        border-radius: 10px; padding: 8px 10px; display: none; align-items: center; gap: 8px;
        box-shadow: 0 6px 20px rgba(0,0,0,.45); }
      #dsh-reader .dshr-pop[data-open="1"] { display: flex; }
      #dsh-reader .dshr-pop-label { opacity: .7; flex: 0 0 auto; }
      #dsh-reader .dshr-pop input[type=range] { flex: 1; width: auto; }
      #dsh-reader .dshr-pop-val { width: 32px; text-align: right; flex: 0 0 auto; }
      #dsh-reader[data-collapsed="1"] .dshr-collapsible { display: none; }
    `;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }

  // 面板默认贴右下角，可能正好压住输入框：启动时如果和输入区重叠，就抬到它上面
  function placePanel() {
    if (!root || root.style.display === 'none') return;
    if (root.style.left) return; // 用户自己拖过，尊重他的位置
    const composer = document.querySelector('[data-conversation-region="composer"]');
    if (!composer) return;
    const pr = root.getBoundingClientRect();
    const cr = composer.getBoundingClientRect();
    if (cr.height > 0 && pr.left < cr.right && pr.right > cr.left && pr.bottom > cr.top) {
      root.style.bottom = Math.max(8, window.innerHeight - cr.top + 8) + 'px';
    }
  }

  function build() {
    root = document.createElement('div');
    root.id = 'dsh-reader';
    root.innerHTML = `
      <div class="dshr-row dshr-head" title="拖动可移动面板，双击复位">
        <span class="dshr-title"><span class="dshr-ico">🔊</span><span class="dshr-label"> 朗读</span></span>
        <button data-act="pause" title="暂停 / 继续">⏸</button>
        <button data-act="replay" title="从头重读这条（Alt+R）">🔁</button>
        <button data-act="stop" title="停止（Alt+X）">⏹</button>
        <button class="dshr-min" title="收起/展开">–</button>
        <button class="dshr-close" title="关闭面板（Alt+P 找回）">×</button>
      </div>
      <div class="dshr-bar" title="拖动或点击，从对应句子开始读"><i></i></div>
      <div class="dshr-row"><button class="dshr-resume" style="display:none">继续上次朗读</button></div>
      <div class="dshr-loading">
        <svg viewBox="0 0 20 20" width="14" height="14"><circle class="dshr-ring-track" cx="10" cy="10" r="8"></circle><circle class="dshr-ring" cx="10" cy="10" r="8"></circle></svg>
        <span class="dshr-loading-text">正在合成…</span>
      </div>
      <div class="dshr-collapsible">
        <div class="dshr-hint">拖动/点击进度条跳句 · Alt+点正文从该句开始</div>
        <div class="dshr-status">就绪 · Alt+点击任意消息朗读</div>
        <div class="dshr-cur"></div>
        <div class="dshr-voicebadge">当前音色：<b class="dshr-voice-name">-</b></div>
        <div class="dshr-row"><label class="dshr-local"><input type="checkbox" class="dshr-local-cb"> 本地语音服务（云健 · 无句间停顿）</label></div>
        <div class="dshr-row"><label class="dshr-auto"><input type="checkbox" class="dshr-auto-cb"> 自动朗读新回复（边生成边读，含问题卡片）</label></div>
        <div class="dshr-row"><button class="dshr-start-server" style="display:none">启动本地服务</button></div>
        <div class="dshr-row"><a class="dshr-local-help" target="_blank" rel="noopener"
          href="https://github.com/2700-hub/dsh-web-reader#本地语音服务可选">本地语音服务怎么用？</a></div>
        <div class="dshr-row"><a class="dshr-update-link" target="_blank" rel="noopener" style="display:none">安装新版</a></div>
        <div class="dshr-row"><select class="dshr-voice"></select></div>
        <div class="dshr-row dshr-tools">
          <button data-act="rate" title="语速">⚡ 语速</button>
          <button data-act="vol" title="音量">🔉 音量</button>
          <button data-act="update" title="检查更新">⟳ 更新</button>
        </div>
        <div class="dshr-kbd">Alt+点击正文从该句读 · Alt+R 重读这条 · Alt+X 停止 · Alt+P 面板</div>
      </div>
      <div class="dshr-pop" data-pop="rate">
        <span class="dshr-pop-label">语速</span>
        <input type="range" class="dshr-rate-input" min="0.6" max="3" step="0.1">
        <span class="dshr-rate dshr-pop-val">1.0</span>
      </div>
      <div class="dshr-pop" data-pop="vol">
        <span class="dshr-pop-label">音量</span>
        <input type="range" class="dshr-vol" min="0" max="1" step="0.05">
        <span class="dshr-vol-label dshr-pop-val">1.0</span>
      </div>
    `;
    document.body.appendChild(root);
    setTimeout(placePanel, 60);

    barBox = root.querySelector('.dshr-bar');
    bar = root.querySelector('.dshr-bar i');
    hintEl = root.querySelector('.dshr-hint');
    statusEl = root.querySelector('.dshr-status');
    curEl = root.querySelector('.dshr-cur');
    btnPause = root.querySelector('[data-act="pause"]');
    voiceSel = root.querySelector('.dshr-voice');
    rateInput = root.querySelector('.dshr-rate-input');
    rateLabel = root.querySelector('.dshr-rate');
    volInput = root.querySelector('.dshr-vol');
    volLabel = root.querySelector('.dshr-vol-label');

    root.querySelector('.dshr-min').addEventListener('click', () => {
      collapsed = !collapsed;
      root.dataset.collapsed = collapsed ? '1' : '0';
      root.querySelector('.dshr-min').textContent = collapsed ? '+' : '–';
    });

    // ---------- 拖动、关闭、位置记忆 ----------
    const POS_KEY = 'dsh-reader.pos';
    const head = root.querySelector('.dshr-head');

    try {
      const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
        root.style.left = saved.x + 'px';
        root.style.top = saved.y + 'px';
        root.style.right = 'auto';
        root.style.bottom = 'auto';
      }
    } catch (err) { /* 忽略 */ }

    let dragState = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = root.getBoundingClientRect();
      dragState = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      try { head.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!dragState) return;
      const w = root.offsetWidth || 280;
      const x = Math.max(0, Math.min(window.innerWidth - w - 4, e.clientX - dragState.dx));
      const y = Math.max(0, Math.min(window.innerHeight - 44, e.clientY - dragState.dy));
      root.style.left = x + 'px';
      root.style.top = y + 'px';
      root.style.right = 'auto';
      root.style.bottom = 'auto';
    });
    head.addEventListener('pointerup', () => {
      if (!dragState) return;
      dragState = null;
      try {
        const r = root.getBoundingClientRect();
        localStorage.setItem(POS_KEY, JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) }));
      } catch (err) { /* 忽略 */ }
    });
    head.addEventListener('dblclick', () => {
      root.style.left = '';
      root.style.top = '';
      root.style.right = '16px';
      root.style.bottom = '16px';
      try { localStorage.removeItem(POS_KEY); } catch (err) { /* 忽略 */ }
      setTimeout(placePanel, 30);
    });

    root.querySelector('.dshr-close').addEventListener('click', () => {
      root.style.display = 'none';
      toast('面板已关闭，Alt+P 可找回');
    });

    // 检查更新：优先 GitHub API（无 CDN 延迟），失败退回 raw
    async function fetchRemoteVersion() {
      try {
        const res = await fetch(UPDATE_API, {
          headers: { Accept: 'application/vnd.github.raw' },
          cache: 'no-store',
        });
        if (res.ok) {
          const text = await res.text();
          const m = /\/\/\s*@version\s+([\d.]+)/.exec(text);
          if (m) return m[1];
        }
      } catch (err) { /* 忽略，走 raw 回退 */ }
      const res = await fetch(UPDATE_URL + '?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      const m = /\/\/\s*@version\s+([\d.]+)/.exec(text);
      if (!m) throw new Error('解析版本号失败');
      return m[1];
    }

    function showUpdateLink(remote) {
      const a = root.querySelector('.dshr-update-link');
      if (!a) return;
      // 不要带 ?t= 之类的查询参数：脚本管理器靠 .user.js 结尾的 URL 拦截安装
      a.href = UPDATE_URL;
      a.textContent = '安装 v' + remote;
      a.style.display = '';
    }

    // 安装完成后回到本页时自动刷新：刷新后页面上跑的才是新版本脚本
    let pendingReloadAt = 0;
    function markReloadPending() { pendingReloadAt = Date.now(); }
    const updateLinkEl = root.querySelector('.dshr-update-link');
    if (updateLinkEl) updateLinkEl.addEventListener('click', markReloadPending);
    window.addEventListener('focus', () => {
      if (!pendingReloadAt) return;
      if (Date.now() - pendingReloadAt > 5 * 60 * 1000) { pendingReloadAt = 0; return; }
      pendingReloadAt = 0;
      toast('刷新页面以加载新版本…');
      setTimeout(() => location.reload(), 800);
    });

    root.querySelector('[data-act="update"]').addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const a = root.querySelector('.dshr-update-link');
      if (a) a.style.display = 'none';
      toast('正在检查更新…');
      try {
        const remote = await fetchRemoteVersion();
        if (compareVersions(remote, SCRIPT_VERSION) > 0) {
          const who = SCRIPT_HANDLER || '脚本管理器';
          toast('发现 v' + remote + '，交给' + who + '打开安装页…');
          markReloadPending();
          // 打开 .user.js：ScriptCat / Tampermonkey 会拦截并弹安装页。
          // 不要用 noopener——那样 window.open 返回 null，代码会误判成"被拦截"。
          window.open(UPDATE_URL, '_blank');
          // 兜底：新标签被拦或没弹安装页时，点面板里的链接
          showUpdateLink(remote);
        } else {
          toast('已是最新版本 v' + SCRIPT_VERSION + '（远程 ' + remote + '）');
        }
      } catch (err) {
        toast('检查更新失败：' + (err && err.message ? err.message : err));
      }
    });

    const startServerBtn = root.querySelector('.dshr-start-server');
    function showStartServer(on) {
      if (startServerBtn) startServerBtn.style.display = on ? '' : 'none';
    }
    if (startServerBtn) {
      startServerBtn.addEventListener('click', () => {
        showStartServer(false);
        toast('正在唤起本地服务…');
        try { window.location.href = 'dsh-tts://start'; } catch (err) { /* 忽略 */ }
        setTimeout(() => {
          localPing().then((ok) => {
            if (ok) {
              state.local = true;
              localStorage.setItem(LS_LOCAL, '1');
              const cb = root.querySelector('.dshr-local-cb');
              if (cb) cb.checked = true;
              toast('本地语音已就绪');
              render();
            } else {
              showStartServer(true);
              toast('没启动成功：先运行 tools/tts-server/install-protocol.cmd');
            }
          });
        }, 2500);
      });
    }

    // 本地语音开关
    const localCb = root.querySelector('.dshr-local-cb');
    if (localCb) {
      localCb.checked = !!state.local;
      localCb.addEventListener('change', () => {
        state.local = localCb.checked;
        localStorage.setItem(LS_LOCAL, state.local ? '1' : '0');
        updateVoiceBadge();
        stop();
        if (!state.local) { toast('已切回系统语音'); render(); return; }
        localPing().then((ok) => {
          if (ok) {
            toast('已切换到本地语音（云健）');
          } else {
            state.local = false;
            localStorage.setItem(LS_LOCAL, '0');
            localCb.checked = false;
            showStartServer(true);
            toast('本地语音服务未启动：先点「本地语音服务怎么用？」');
          }
          updateVoiceBadge();
          render();
        });
      });
    }

    // 自动朗读开关：开启时把当前已有回合记为基线，只对之后的新回复生效
    const autoCb = root.querySelector('.dshr-auto-cb');
    if (autoCb) {
      autoCb.checked = !!state.auto;
      autoCb.addEventListener('change', () => {
        state.auto = autoCb.checked;
        localStorage.setItem(LS_AUTO, state.auto ? '1' : '0');
        if (state.auto) {
          state.autoInit = true;
          markAutoBaseline();
          startAutoWatch();
          toast('已开启：新回复边说边读，不用等整轮结束');
        } else {
          toast('已关闭自动朗读');
        }
      });
    }

    btnPause.addEventListener('click', togglePause);
    const btnReplay = root.querySelector('[data-act="replay"]');
    if (btnReplay) {
      btnReplay.addEventListener('click', () => {
        autoLog('btn-replay', {});
        replayCurrent();
      });
    }
    const btnResume = root.querySelector('.dshr-resume');
    if (btnResume) btnResume.addEventListener('click', resumeLast);
    const btnStop = root.querySelector('[data-act="stop"]');
    if (btnStop) {
      btnStop.addEventListener('click', () => {
        autoLog('btn-stop', {});
        stop();
      });
    }

    // ---------- 进度条：可拖动、可点击 ----------
    let dragging = false;

    function ratioAt(clientX) {
      const r = barBox.getBoundingClientRect();
      if (!r.width) return 0;
      return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    }

    function sentenceAt(clientX) {
      if (!state.sentences.length) return 0;
      return Math.min(state.sentences.length - 1, Math.floor(ratioAt(clientX) * state.sentences.length));
    }

    function showHint(clientX) {
      if (!state.sentences.length) return;
      const i = sentenceAt(clientX);
      const s = state.sentences[i] || '';
      hintEl.textContent = '第 ' + (i + 1) + ' / ' + state.sentences.length + ' 句：' + s.slice(0, 22) + (s.length > 22 ? '…' : '');
      hintEl.style.opacity = '0.8';
      return i;
    }

    function seekTo(clientX) {
      if (!state.sentences.length) { toast('先读一条消息'); return; }
      const i = sentenceAt(clientX);
      state.hlSearchPos = 0; // 跳转是新的起点，允许从头找
      if (state.local) {
        if (!state.localReady) { toast('本地语音服务未启动'); return; }
        stop();
        state.chunks = localBuildChunks(i);
        state.queued = 0;
        localPlay(0);
        toast('从第 ' + (i + 1) + ' / ' + state.sentences.length + ' 句开始');
        return;
      }
      startFrom(i);
      toast('从第 ' + (i + 1) + ' / ' + state.sentences.length + ' 句开始');
    }

    barBox.addEventListener('pointerdown', (e) => {
      if (!state.sentences.length) { toast('先读一条消息'); return; }
      dragging = true;
      try { barBox.setPointerCapture(e.pointerId); } catch (err) {}
      const i = showHint(e.clientX);
      bar.style.width = Math.round(((i + 1) / state.sentences.length) * 100) + '%';
      e.preventDefault();
    });

    barBox.addEventListener('pointermove', (e) => {
      if (!state.sentences.length) return;
      if (dragging) {
        const i = showHint(e.clientX);
        bar.style.width = Math.round(((i + 1) / state.sentences.length) * 100) + '%';
      } else {
        showHint(e.clientX);
      }
    });

    barBox.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      seekTo(e.clientX);
    });

    barBox.addEventListener('pointercancel', () => { dragging = false; });

    barBox.addEventListener('pointerleave', () => {
      if (dragging) return;
      hintEl.textContent = '拖动/点击进度条跳句 · Alt+点正文从该句开始';
      hintEl.style.opacity = '0.5';
    });

    rateInput.value = String(state.rate);
    rateLabel.textContent = state.rate.toFixed(1);

    // 从"当前念到的位置"接着念：改语速 / 音量 / 音色都走这里，最多重复 3 个字
    function resumeAtBoundary(msg) {
      const b = state.boundary;
      const cur = state.chunks[state.index];
      if (!(b && cur && b.i === state.index)) return false;
      const from = Math.max(0, b.charIndex - 3);
      const prefix = cur.text.slice(from);
      synth.cancel();
      state.gen += 1;
      const gen = state.gen;
      const rest = prefix ? [{ text: prefix, from: cur.from }] : [];
      state.chunks = rest.concat(state.chunks.slice(state.index + 1));
      state.index = 0;
      state.queued = 0;
      state.boundary = null;
      setPlayback('playing');
      render();
      setTimeout(() => { if (gen === state.gen) fillQueue(gen); }, 60);
      toast(msg);
      return true;
    }

    function applyRate() {
      const v = Number(rateInput.value);
      rateLabel.textContent = v.toFixed(1);
      if (v === state.rate) return;
      state.rate = v;
      localStorage.setItem(LS_RATE, String(v));
      // 本地模式：直接改音频播放速度（浏览器会保持音调）
      if (state.localAudio) {
        try { state.localAudio.playbackRate = v; } catch (err) { /* 忽略 */ }
        if (state.local) return;
      }
      if (!state.playing) return;
      if (!resumeAtBoundary('语速改为 ' + v.toFixed(1) + '，接着念')) {
        toast('语速改为 ' + v.toFixed(1) + '，下一段生效');
      }
    }

    let rateTimer = 0;
    // 拖动过程中只更新数字；停下 350ms 或松手时才真正应用，避免反复重排
    rateInput.addEventListener('input', () => {
      rateLabel.textContent = Number(rateInput.value).toFixed(1);
      clearTimeout(rateTimer);
      rateTimer = setTimeout(applyRate, 350);
    });
    rateInput.addEventListener('change', () => {
      clearTimeout(rateTimer);
      applyRate();
    });

    // ---------- 音量 ----------
    const fmtVol = (v) => (Math.round(v * 100) / 100).toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    volInput.value = String(state.volume);
    volLabel.textContent = fmtVol(state.volume);

    function applyVolume() {
      const v = Number(volInput.value);
      volLabel.textContent = fmtVol(v);
      if (v === state.volume) return;
      state.volume = v;
      localStorage.setItem(LS_VOL, String(v));
      if (state.localAudio) {
        try { state.localAudio.volume = Math.max(0, Math.min(1, v)); } catch (err) { /* 忽略 */ }
        if (state.local) return;
      }
      if (!state.playing) return;
      if (!resumeAtBoundary('音量改为 ' + fmtVol(v) + '，接着念')) {
        toast('音量改为 ' + fmtVol(v) + '，下一段生效');
      }
    }

    let volTimer = 0;
    volInput.addEventListener('input', () => {
      volLabel.textContent = fmtVol(Number(volInput.value));
      clearTimeout(volTimer);
      volTimer = setTimeout(applyVolume, 250);
    });
    volInput.addEventListener('change', () => {
      clearTimeout(volTimer);
      applyVolume();
    });

    // ---------- 音色：标亮当前选择 + 自动试听 ----------
    function updateVoiceBadge() {
      const nameEl = root.querySelector('.dshr-voice-name');
      if (nameEl) nameEl.textContent = voiceBadgeText();
    }

    function speakSample() {
      const u = new SpeechSynthesisUtterance('你好，我是当前选择的音色。');
      u.lang = 'zh-CN';
      u.rate = state.rate;
      u.volume = state.volume;
      const v = pickVoice();
      if (v) u.voice = v;
      state.lastSpeakAt = Date.now();
      synth.speak(u);
    }

    function previewVoice() {
      // 正在朗读：从当前位置换声接着念，立刻能听到新音色
      if (state.playing) {
        if (!resumeAtBoundary('已切换音色，继续朗读')) toast('已切换音色，下一段生效');
        return;
      }
      stop();
      speakSample();
    }

    voiceSel.addEventListener('change', () => {
      state.voiceName = voiceSel.value;
      localStorage.setItem(LS_VOICE, state.voiceName);
      updateVoiceBadge();
      if (state.local) {
        toast('本地模式固定云健；换音色请先取消勾选本地语音');
        return;
      }
      previewVoice();
    });

    // 语速 / 音量按钮（现在在设置区）：点开对应的弹出条
    root.querySelectorAll('[data-act="rate"], [data-act="vol"]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const name = btn.dataset.act;
        if (name !== 'rate' && name !== 'vol') return;
        const pop = root.querySelector('.dshr-pop[data-pop="' + name + '"]');
        const wasOpen = pop && pop.dataset.open === '1';
        root.querySelectorAll('.dshr-pop').forEach((p) => { p.dataset.open = '0'; });
        if (pop) pop.dataset.open = wasOpen ? '0' : '1';
      });
    });

    document.addEventListener('click', (ev) => {
      if (root && root.contains(ev.target)) return;
      root.querySelectorAll('.dshr-pop').forEach((p) => { p.dataset.open = '0'; });
    }, true);

    fillVoices();
    if (synth.addEventListener) synth.addEventListener('voiceschanged', fillVoices);
  }

  function fillVoices() {
    if (!voiceSel) return;
    const voices = zhVoices();
    const prev = state.voiceName;
    voiceSel.innerHTML = '';
    voices.forEach((v) => {
      const o = document.createElement('option');
      o.value = v.name;
      o.textContent = v.name + ' (' + v.lang + ')' + (v.localService === false ? ' · 在线' : '');
      voiceSel.appendChild(o);
    });
    const chosen = voices.find((v) => v.name === prev) || pickVoice();
    if (chosen) {
      voiceSel.value = chosen.name;
      state.voiceName = chosen.name;
    }
    const nameEl = root && root.querySelector('.dshr-voice-name');
    if (nameEl) nameEl.textContent = voiceBadgeText();
  }

  function render(msg) {
    if (!root) return;
    const total = state.sentences.length || 0;
    const chunkFrom = state.chunks[state.index] ? state.chunks[state.index].from : (state.playing ? 0 : (state.progress || 0));
    // 朗读中用段内进度（逐字推进）；停下时回落到段落起点。
    // 注意别回落成 total：那会把"停止"显示成"朗读完成"、进度条拉满。
    const done = state.playing ? Math.min(total, Math.max(0, state.progress || 0)) : chunkFrom;
    const shown = total ? Math.min(total, Math.floor(done) + 1) : 0;

    if (msg) statusEl.textContent = msg;
    else if (state.playing) {
      statusEl.textContent = (state.paused ? '已暂停' : '朗读中') + ' · 第 ' + shown + ' / ' + total + ' 句';
    } else if (total && done >= total) {
      statusEl.textContent = '朗读完成';
    }

    const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    if (bar) bar.style.width = pct + '%';
    if (curEl) curEl.textContent = state.current && state.playing ? state.current : '';
    if (btnPause) btnPause.textContent = state.paused ? '▶' : '⏸';
  }

  const LS_LAT = 'dsh-reader.ttslatency';
  const LS_SAMPLES = 'dsh-reader.ttsSamplesCold';
  let latencyMs = Number(localStorage.getItem(LS_LAT) || 1200) || 1200;
  let latencyLen = 100;
  let latencySamples = [];
  try { latencySamples = JSON.parse(localStorage.getItem(LS_SAMPLES) || '[]'); } catch (err) { latencySamples = []; }
  if (!Array.isArray(latencySamples)) latencySamples = [];

  function estimateFor(len) {
    const valid = latencySamples.filter((x) => x && x.ms > 0 && x.len > 0);
    if (valid.length >= 2) {
      const ratios = valid.map((x) => x.ms / x.len).sort((a, b) => a - b);
      const p75 = ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * 0.75))];
      return Math.max(1000, Math.min(15000, Math.round(p75 * len + 250)));
    }
    return Math.max(1000, Math.min(15000, Math.round(latencyMs + len * 8)));
  }

  let loadingTimer = 0;
  function setLoading(on, textLen) {
    if (!root) return;
    const el = root.querySelector('.dshr-loading');
    if (!el) return;
    clearInterval(loadingTimer);
    if (!on) {
      const elapsed = Date.now() - (state.loadingT0 || 0);
      const wait = Math.max(0, 400 - elapsed);
      if (wait > 0) { setTimeout(() => { el.style.display = 'none'; }, wait); return; }
      el.style.display = 'none';
      return;
    }
    el.style.display = 'inline-flex';
    const ring = el.querySelector('.dshr-ring');
    const label = el.querySelector('.dshr-loading-text');
    // 用历史耗时估算本次等待，并按字数比例缩放
    const len = Math.max(10, textLen || 100);
    const total = estimateFor(len);
    const t0 = Date.now();
    latencyLen = len;
    state.loadingT0 = t0;
    state.loadingLen = len;
    const paint = () => {
      const elapsed = Date.now() - t0;
      const frac = Math.min(0.95, elapsed / total);
      if (ring) ring.style.strokeDashoffset = String(50.27 * (1 - frac));
      if (!label) return;
      // 只减不增：线性减到 0.1 后停住（"砍一刀"式，永远差一点点）
      const left = Math.max(0.1, (total - elapsed) / 1000);
      window.__dshLoad = { totalMs: Math.round(total), elapsedMs: elapsed, leftMs: Math.round(left * 1000) };
      label.textContent = '预计还需 ' + left.toFixed(1) + ' 秒';
    };
    paint();
    loadingTimer = setInterval(paint, 100);
  }

  window.__dshLatency = () => ({ sampleMs: latencyMs, sampleLen: latencyLen });

  // 实际出声后回填耗时，下次估算更准
  function noteLatency() {
    if (!state.loadingT0) return;
    // 缓存状态还没查清（或已命中缓存）时，不把这次耗时计入学习样本
    if (!state.loadingCachedResolved || state.loadingCached) { state.loadingT0 = 0; return; }
    const sample = Math.max(150, Math.min(15000, Date.now() - state.loadingT0));
    latencyMs = Math.round(latencyMs * 0.7 + sample * 0.3);
    latencySamples.push({ ms: sample, len: Math.max(10, state.loadingLen || 100) });
    if (latencySamples.length > 12) latencySamples = latencySamples.slice(-12);
    try {
      localStorage.setItem(LS_LAT, String(latencyMs));
      localStorage.setItem(LS_SAMPLES, JSON.stringify(latencySamples));
    } catch (err) { /* 忽略 */ }
    state.loadingT0 = 0;
  }

  let toastEl = null;
  let toastTimer = 0;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      Object.assign(toastEl.style, {
        position: 'fixed', right: '16px', bottom: '110px', zIndex: '2147483647',
        background: 'rgba(24,26,31,.96)', color: '#e8eaed', padding: '6px 10px',
        borderRadius: '8px', font: '12px/1.5 "Microsoft YaHei", sans-serif',
        border: '1px solid rgba(255,255,255,.14)', pointerEvents: 'none',
        opacity: '0', transition: 'opacity .2s',
      });
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.style.opacity = '0'; }, 2000);
  }

  // 左下角的探针：脚本有没有跑、初始化有没有报错，直接显示在页面上
  let probeEl = null;
  function probeNote(msg, bad) {
    try {
      if (!document.body) return;
      if (!probeEl) {
        probeEl = document.createElement('div');
        probeEl.id = 'dsh-probe';
        probeEl.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;'
          + 'font:12px/1.5 monospace;background:#2d6cdf;color:#fff;padding:6px 10px;'
          + 'border-radius:8px;max-width:70vw;box-shadow:0 4px 16px rgba(0,0,0,.4)';
        document.body.appendChild(probeEl);
      }
      probeEl.textContent = '🔊 dsh朗读 ' + msg;
      probeEl.style.background = bad ? '#c0392b' : '#2d6cdf';
      probeEl.style.display = '';
    } catch (err) { /* 忽略 */ }
  }
  function probeHide() {
    if (probeEl) probeEl.style.display = 'none';
  }

  // 行高亮：每个文档一个覆盖框（顶层 + 同源 iframe 各一份）
  const hoverHlDocs = new Map();
  function ensureHighlight(doc) {
    const d = doc || document;
    let el = hoverHlDocs.get(d);
    if (el && el.isConnected) return el;
    el = d.createElement('div');
    el.id = 'dsh-line-hl';
    el.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;'
      + 'background:rgba(107,138,253,.20);border:1px solid rgba(107,138,253,.55);'
      + 'border-radius:4px;display:none;box-sizing:border-box;transition:all .05s linear';
    (d.body || d.documentElement).appendChild(el);
    hoverHlDocs.set(d, el);
    return el;
  }
  function hideHighlight(doc) {
    if (doc) {
      const el = hoverHlDocs.get(doc);
      if (el) el.style.display = 'none';
      return;
    }
    hoverHlDocs.forEach((el) => { if (el) el.style.display = 'none'; });
  }

  /* ---------------- 事件 ---------------- */

  function turnAtPoint(x, y, doc) {
    const d = doc || document;
    const turns = d.querySelectorAll(TURN_SEL);
    for (const t of turns) {
      const r = t.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return t;
      }
    }
    return null;
  }

  function handleAltClick(e, doc) {
    const d = doc || document;
    if (!e.altKey) return;
    state.playKind = 'manual';
    state.resume = null; // 手动点了新内容，之前的续读作废
    updateResumeUI();
    const win = d.defaultView || window;
    const sel = String(win.getSelection ? win.getSelection() : '').trim();
    const path = (e.composedPath && e.composedPath()) || [];
    const realTarget = path[0] || e.target;
    const turn = pickTurn(realTarget) || turnAtPoint(e.clientX, e.clientY, d);

    // 通用模式：不在聊天消息里（ThoughtDAG 画布、普通网页）
    if (!turn) {
      e.preventDefault();
      e.stopPropagation();
      if (sel.length > 1) {
        state.scopeEl = null;
        play(sel, '选中内容');
        return;
      }
      const scope = genericScopeAt(realTarget);
      if (!scope) { toast('这里没有可朗读的内容'); return; }
      const blocks = collectBlocks(scope);
      let text = blocks.length ? textFromBlocks(blocks) : (scope.innerText || '').trim();
      if (!text) text = (scope.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) { toast('这里没有可朗读的内容'); return; }
      state.scopeEl = [scope];
      state.hlCache = null;
    state.hlNormChunk = null;
      let offset = offsetOfLineAtPoint(e.clientX, e.clientY, blocks, d);
      if (offset === null || offset === undefined) offset = offsetOfBlockAtPoint(e.clientX, e.clientY, blocks, d);
      if (offset === null || offset === undefined) offset = 0;
      playTextFrom(text, offset, '这段内容');
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    if (sel.length > 1) {
      state.scopeEl = null;
      play(sel, '选中内容');
      return;
    }
    // 点哪读哪：用和自动朗读同一份"可读流"（回答行 + 问题卡片），偏移才对得上
    const stream = collectTurnStream(turn);
    const els = stream.els.length ? stream.els : answerElsOf(turn);
    const scope = els.length ? els : [turn];
    state.scopeEl = scope;
    state.hlCache = null;
    state.hlNormChunk = null;
    const blocks = stream.blocks.length ? stream.blocks : collectBlocksMulti(scope);
    const text = stream.text || textOfTurn(turn);
    let offset = offsetOfLineAtPoint(e.clientX, e.clientY, blocks, d);
    if (offset === null || offset === undefined) offset = offsetOfBlockAtPoint(e.clientX, e.clientY, blocks, d);
    if (offset === null || offset === undefined) offset = 0;
    // 手动点了这条：把已显示的部分记成"已读"，免得自动朗读回头再整段念一遍
    const turnId = Number(turn.getAttribute && turn.getAttribute('data-chat-turn'));
    if (turnId && state.auto) {
      const rec = state.autoRead.get(turnId) || { read: 0, lastLen: 0, lastAt: Date.now() };
      rec.read = Math.max(rec.read, text.length);
      rec.lastLen = text.length;
      state.autoRead.set(turnId, rec);
    }
    playTextFrom(text, offset, '这条消息');
  }

  // 鼠标指到哪一行，哪一行就亮
  let hlTick = null;
  function handleHover(e, doc) {
    if (hlTick) return;
    hlTick = requestAnimationFrame(() => {
      hlTick = null;
      const d = doc || document;
      try {
        const hoverPath = (e.composedPath && e.composedPath()) || [];
        const target = hoverPath[0] || e.target;
        if (!target) { hideHighlight(d); return; }
        if (d === document && root && root.contains(target)) { hideHighlight(d); return; }
        // 朗读过程中不做悬停高亮：页面在自动滚动，鼠标位置对应的行一直在变，会闪
        if (state.playing) { hideHighlight(d); return; }
        const line = lineRectAt(e.clientX, e.clientY, d, true);
        if (!line || !line.rect) { hideHighlight(d); return; }
        if (!pickTurn(target) && (!line.block || line.block === d.body)) { hideHighlight(d); return; }
        const box = ensureHighlight(d);
        box.style.left = (line.rect.left - 2) + 'px';
        box.style.top = (line.rect.top - 1) + 'px';
        box.style.width = (line.rect.width + 4) + 'px';
        box.style.height = (line.rect.height + 2) + 'px';
        box.style.display = 'block';
      } catch (err) { /* 忽略 */ }
    });
  }

  // 所属文档滚动了，重新定位当前字
  let hlScrollTick = null;
  function handlePageScroll(doc) {
    if (!state.playing || !state.hlChunk || !state.scopeEl || !state.scopeEl.length) return;
    const first = state.scopeEl[0];
    if ((first.ownerDocument || document) !== doc) return;
    if (hlScrollTick) return;
    hlScrollTick = requestAnimationFrame(() => {
      hlScrollTick = null;
      if (state.playing && state.hlChunk) {
        highlightChar(state.scopeEl, state.hlChunk.text, state.hlChunk.index, { noScroll: true });
      }
    });
  }

  // 用户自己滚动时：暂停自动跟随 2 秒，并停掉正在进行的平滑滚动
  function handleUserScroll(win) {
    state.lastUserScroll = Date.now();
    state.autoScrollAt = Date.now();
    clearTimeout(state.scrollTimer);
    try {
      const y = win.scrollY;
      win.scrollTo({ top: y, behavior: 'auto' });
    } catch (err) { /* 忽略 */ }
  }

  function handleKey(e) {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.__dshKeyHandled) return; // window 和 document 都挂了监听，别处理两次
    // 用 e.code：Windows 上 Alt+X 的 e.key 不一定是 'x'（可能是特殊字符）
    const code = e.code || '';
    const k = String(e.key || '').toLowerCase();
    const is = (letter) => code === 'Key' + letter.toUpperCase() || k === letter;
    if (is('x')) {
      e.__dshKeyHandled = true;
      e.preventDefault();
      // keydown 和 keyup 都会进来，300ms 内只处理一次
      if (Date.now() - (state.lastKeyStopAt || 0) < 300) return;
      state.lastKeyStopAt = Date.now();
      autoLog('key', { code, key: k, action: 'stop' });
      stop();
    } else if (is('r')) {
      e.__dshKeyHandled = true;
      e.preventDefault();
      autoLog('key', { code, key: k, action: 'replay' });
      replayCurrent();
    } else if (is('p')) {
      e.__dshKeyHandled = true;
      e.preventDefault();
      autoLog('key', { code, key: k, action: 'panel' });
      togglePanel();
    }
  }

  // 把同一套监听挂到顶层文档和各个同源 iframe 上
  const attachedDocs = new WeakSet();
  function attachDoc(doc) {
    if (!doc || !doc.body || attachedDocs.has(doc)) return;
    attachedDocs.add(doc);
    doc.addEventListener('click', (e) => handleAltClick(e, doc), true);
    doc.addEventListener('mousemove', (e) => handleHover(e, doc), { passive: true });
    doc.addEventListener('keydown', handleKey, true);
    doc.addEventListener('mouseleave', () => hideHighlight(doc));
    doc.addEventListener('scroll', () => {
      hideHighlight(doc);
      handlePageScroll(doc);
    }, true);
    const win = doc.defaultView;
    if (win) {
      // 窗口级 capture：抢在页面自己的快捷键/编辑器之前处理 Alt+X
      win.addEventListener('keydown', handleKey, true);
      // 输入法组合期间 keydown 可能被吞，keyup 兜底
      win.addEventListener('keyup', handleKey, true);
      win.addEventListener('blur', () => hideHighlight(doc));
      ['wheel', 'touchstart'].forEach((evt) => {
        win.addEventListener(evt, () => handleUserScroll(win), { passive: true, capture: true });
      });
    }
  }

  function attachFrames() {
    attachDoc(document);
    document.querySelectorAll('iframe').forEach((f) => {
      try {
        const doc = f.contentDocument;
        if (doc && doc.body) attachDoc(doc);
      } catch (err) { /* 跨域忽略 */ }
    });
  }

  function ensureAttached() {
    if (!root || !document.body) return;
    if (!root.isConnected) {
      document.body.appendChild(root);
      autoLog('reattach', {});
    }
    hoverHlDocs.forEach((el, doc) => {
      if (el && !el.isConnected && doc.body) doc.body.appendChild(el);
    });
  }

  function togglePanel() {
    if (!root) return;
    const hidden = root.style.display === 'none';
    root.style.display = hidden ? '' : 'none';
    toast(hidden ? '面板已显示' : '面板已隐藏，Alt+P 可找回');
  }

  let booted = false;
  function boot() {
    if (booted) return;
    if (!document.body) { setTimeout(boot, 50); return; }
    booted = true;
    probeNote('v' + SCRIPT_VERSION + ' 已注入，初始化中…');

    // 单实例保护：页面上已经有面板就不再建第二个（重复安装时最常见的问题）
    const existing = document.getElementById('dsh-reader');
    if (existing) {
      const oldVer = existing.dataset.version || '未知';
      console.warn('[dsh-reader] 已存在面板（' + oldVer + '），本次注入跳过。'
        + '若功能异常或版本不符，请到脚本猫里删除重复的脚本后刷新。');
      window.__dshProbe = 'v' + SCRIPT_VERSION + ' (skipped, running: ' + oldVer + ')';
      return;
    }

    // 清掉上一次残留的覆盖层（面板被关闭/页面切换时可能留下）
    document.querySelectorAll('.dshr-play-hl').forEach((n) => n.remove());
    const lineHl = document.getElementById('dsh-line-hl');
    if (lineHl) lineHl.remove();
    const staleProbe = document.getElementById('dsh-probe');
    if (staleProbe) staleProbe.remove();

    try {
      injectStyle();
      build();
      root.dataset.version = SCRIPT_VERSION;
      render('就绪 · Alt+点击任意消息朗读');
      setTimeout(probeHide, 1800);
      setTimeout(warmUpEngine, 1200);
      if (state.local) localPing();
    } catch (err) {
      console.error('[dsh-reader] 初始化失败：', err);
      probeNote('初始化失败：' + (err && err.message ? err.message : err), true);
      return;
    }
    try {
      new MutationObserver(() => ensureAttached()).observe(document.body, { childList: true });
    } catch (err) { /* 忽略 */ }
    setInterval(ensureAttached, 2000);
    // 顶层监听 + 同源 iframe 监听（ThoughtDAG 画布在 iframe 里）
    attachFrames();
    setInterval(attachFrames, 2000);
    window.addEventListener('resize', () => setTimeout(placePanel, 200));
    // 会话监听独立于自动朗读：自动关着也要能发现切会话（B1）并保留续读位置（F5）
    startSessionWatch();
    // 自动朗读：只观察，不猜；基线等聊天列表出现后再定（见 scanAuto）
    if (state.auto) {
      startAutoWatch();
    }
    console.log('[dsh-reader] v' + SCRIPT_VERSION + ' 已注入:', location.href,
      '| turns =', document.querySelectorAll(TURN_SEL).length,
      '| answers =', document.querySelectorAll(ANSWER_SEL).length,
      '| voices =', (synth.getVoices() || []).length);
  }

  // document-start 注入时 body 可能还不存在，等它出现
  // __DSH_NO_BOOT 只给 Node 测试用：不碰 DOM，只加载纯函数
  if (!window.__DSH_NO_BOOT) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
      setTimeout(boot, 300);
    } else {
      boot();
    }
  }
})();
