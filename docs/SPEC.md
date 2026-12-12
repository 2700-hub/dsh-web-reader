# 规格（dsh web 朗读）

> 这里只写「必须成立什么」和「为什么」。能机器检查的规则，必须同时出现在测试或探针里；
> 只写在这里、没有测试接住的规则，视为未生效（见 §7）。

## 1. 范围

- 读 dsh web 里的回复：已完成的、**还在生成的**都读。
- 可选自动朗读；手动 `Alt` + 点击从所点句子读。
- 通用页面 / 同源 iframe（ThoughtDAG 画布）也能读。

**不承诺**

- 平台 DOM 改版后仍能识别：识别不到就静默不读，不报错。
- 跨会话连续阅读（只有「继续上次朗读」按钮）。
- 多标签页协同（每个页面一个实例，互不知道）。

## 2. DOM 契约（DSH 0.2.2，2026-12-06 实测）

| 属性 / 结构 | 取值 | 含义 |
|---|---|---|
| `[data-chat-turn]` | 正整数 | 回合号；同一回合内多条行共用 |
| `data-chat-flow-kind` | `user` / `turn-process` / `context` / `assistant-step` / `tool-call` / `question-reply` / `turn-tail` / 缺失 | 行类型；缺失 = 过程容器 |
| `data-chat-group-part` | `response` / `reasoning` | 回答 / 思考（挂在 `assistant-step` 行上） |
| `[data-turn-tail="<id>"][data-actions-reveal]` | — | 整轮结束（才表示不会再有新内容） |
| `question-reply` 行 | `dt` / `dd` | `dt` = 题干，`dd` = 用户选中的答案 |
| 嵌套 | 过程容器内可嵌行 | 最外层回答行不在任何 `[data-chat-turn]` 行内部 |

**读什么**

- 最外层 `assistant-step` 且 `group-part="response"` 的行。
- `question-reply` 行的 `dt`（题干）。
- 流式早期只有 `reasoning` 时：**不出声**，等回答出现。

**不读什么**

- `group-part="reasoning"`、`tool-call`、`context`、`user`、`turn-process`、`turn-tail`。
- 问题卡片的 `dd`（用户答案）。

**老版本 / 无 `group-part`**

- 没有 `group-part` 的版本：仍按「最外层 + 非嵌套」读，和当前版本同一套规则。
- **不做嵌套兜底**：回答如果被包在过程容器里（更老的布局），读不到就不读。
  不允许为了「别漏读」放宽到读思考或读过程容器（2026-12-06 拍板）。

## 3. 可读流（点击 / 朗读 / 高亮共用）

- 行按 DOM 顺序拼接；块 = 叶子 `p/li/h1-h6/pre/blockquote/td/th`。
- 不在这些标签里的可见文字（GenUI 常把段落渲染进 `div/span`）按直接父元素聚成块，
  和上面的块一起按 DOM 顺序排；按钮 / 输入框 / `svg` 里的文字不收。
- 每块记录全文起点 `start`；块之间用 `\n` 连接。
- `PRE` 压成一行（换行变空格），超过 400 字截断。
- 点击偏移 = 块起点 + 块内 range 长度；光标落在的行和鼠标压住的行不一致时，以鼠标压住的块为准。
- 偏移 → 句子用 `sentenceStarts()` 按**原文位置**映射，不用句子长度累加。
- 高亮用 `scopeEl` 内文本缓存 + 段锚定（段首 20 字定位），逐字推进，搜索位置单调。
- 朗读跟随：纵向把当前字滚到视口中线附近；横向在可滚动的表格 / 卡片里跟到当前字
  （瞬时滚动、不节流；用户手动滚动后 2 秒内不抢控制权）。
- **只认可见块**：`display:none` / `visibility:hidden` / `[hidden]` / `aria-hidden="true"`
  的块不进朗读流，也不进高亮缓存。GenUI 这类插件会把原始 ```dsh-ui 源码留在隐藏块里，
  读它等于念出用户看不见的代码；高亮也会锚到没有矩形的位置（光标卡住）。

## 4. 状态机

- 播放：`idle` / `playing` / `paused`，只由 `setPlayback()` 写。
- 自动朗读按回合记 `{read, lastLen, lastAt, sig, done}`：
  - 新回合（`turn > baseline`）→ 读；
  - 同一回合同一播放过程中追加 → 接队尾（`append`），不打断、不重头；
  - 是否可读只看「最后一句是否完整」：以 `。！？!?；;…` 或换行结尾才读，半句等标点；
  - 回合闭合（`turn-tail` + `data-actions-reveal`）→ 把剩余部分读完一次，然后标记 `done`。
- 新回合抢占旧回合：`stop()` → 从新回合开头读。
- 手动点击会把手动读了的部分记为已读，自动朗读不再回头重念。

## 5. 不变量

| # | 不变量 | 怎么验证 |
|---|---|---|
| INV1 | 同一时刻只有一个音源（系统语音 / 本地音频） | `__dshSources()`；`e2e:stop` |
| INV2 | 同一段内容不会被自动读第二遍 | `__dshAutoLog` 无重复 `play/append`；`e2e:stream` |
| INV3 | 朗读流里没有思考 / 工具 / 上下文 / 用户消息 | `__dshStreamProbe()`、`e2e:stream` 的思考用例 |
| INV4 | 停止后不再出现新的播放 | `e2e`（Alt+X）、`e2e:stop` |
| INV5 | 切会话不读旧消息 | `e2e` 真实页面契约 + 手动 N8 |
| INV6 | `Alt` + 点击从所点句开始（长回合、表格、代码块、问题卡片） | 真实页面点击验证（见 §7） |
| INV7 | 开放式回合边生成边读：半句不读，闭合不重读 | `e2e:stream` |
| INV8 | 不可见块（隐藏的 GenUI 源码等）不进朗读流和高亮缓存 | `e2e:stream` 的 GenUI 用例；`__dshStreamProbe().hiddenBlocks` |

## 5.1 管道登记表

脚本里的 `PIPELINES` 常量是唯一真源（`window.__dshPipelines` 可查）。每条管道登记：

- `status`：`active` 正式 / `temp` 探索期临时 / `legacy` 保留到 `until`
- `entry`：实现这条管道的入口函数
- `note`：一句话说明；`temp` 必须有 `decide`（拍板时要定什么）

规则：

- 新增或替换朗读路径时，**同一次提交**里更新登记表。
- `temp` 存在时 `scripts/release.mjs` 拒绝发版：要么转正（写进决策记录 + 补测试），要么删掉。
- `legacy` 到 `until` 版本后同样拒绝发版。
- 旧路径被替换后：删掉，或在登记表里标 `legacy` 并写清删除条件。

## 6. 决策记录

**已拍板**

- **2026-12-06 · 按 `group-part` 判断，不按嵌套判断。**
  嵌套在回合完成后成立，流式早期不成立；思考行可能还没被折进过程容器。
- **2026-12-04 · 边生成边读。**
  learnharness 这类交互式回合整轮不闭合，等 `turn-tail` 等于永远不读。
- **2026-12-06 · 问题卡片只读题干。**
  `dd` 是用户自己的答案，读回来没有信息量。
- **2026-12-06 · 删掉老版本嵌套兜底（用户拍板 A）。**
  只读最外层；回答被包在过程容器里的老布局读不到就不读。
  理由：兜底是条没测试的旧路径，也是 1.21.11 读错思考的直接入口；宁可不读，不能读错。

**待拍板**

（无）

## 7. 验证矩阵

| 规则 | 自动 | 手动 |
|---|---|---|
| 切句 / 偏移 / 分段 | `npm test` | — |
| 面板、多段回答、Alt+点击起点、Alt+X | `npm run e2e` | REGRESSION A |
| 开放式回合、追加、半句、问题卡片、思考 | `npm run e2e:stream` | REGRESSION N |
| 代码块逐字高亮 | `npm run e2e:code` | REGRESSION G |
| 高亮跟随 / 回跳 | `npm run e2e:hl` | REGRESSION G |
| 真实引擎停止 / 重启 | `npm run e2e:stop` | REGRESSION D |
| 真实页面契约 | `__dshAutoProbe()` / `__dshStreamProbe()` | 真实会话点击 |

改动「读什么 / 从哪开始读」时，必须同时跑 `npm test` + `npm run e2e` + `npm run e2e:stream`，
并在真实页面用 `__dshStreamProbe()` 确认思考行 `reasoning=true`、朗读流里没有它们。

## 8. 失败模式

| 哪一步 | 表现 | 能恢复吗 | 用户看到 |
|---|---|---|---|
| 本地语音服务没起 | `fetch` 失败 | 回退系统语音 | toast「已切回系统语音」 |
| 语音被浏览器拦 | `play()` reject | 回退 | 同上 |
| 识别不到回答行 | 静默跳过 | 下次扫描 | 什么都不发生 |
| DSH 改版 / 契约变化 | 静默不读 | 要改代码 | 什么都不发生（最危险） |
| 长回复 | 读很久 | 新回合抢占 / 手动停 | 一直念 |

## 9. 未知 / 待验证

- 多标签页同时播放（没有跨页协调）。
- 重新生成复用 turn 号时会不会漏读。
- 更老的 DSH 把回答包在过程容器里时读不到（已拍板接受，见 §6）。
- DSH 改版后契约变化——只能靠探针发现，识别不到时静默不读。
