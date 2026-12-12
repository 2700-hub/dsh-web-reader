# AGENTS.md

## 这个项目

`dsh-web-reader.user.js`：DSH Web GUI 的朗读插件（单文件 userscript，无构建）。
手改这一个文件，改完用测试和真实页面验证。

## 硬约束

- **单文件分发**：不要拆分 userscript，不要引入运行时依赖。
- **版本号只能递增**：用 `node scripts/release.mjs X.Y.Z "摘要"`，别手改 `@version`。
- **读什么 / 从哪读** 由 [docs/SPEC.md](docs/SPEC.md) 定义；改这块必须同步更新 SPEC。

## 测试

```powershell
npm test            # 纯函数 + 死代码检查（顶层函数 / state 字段零引用就红）
npm run e2e         # 面板、多段回答、Alt+X、Alt+点击起点
npm run e2e:stream  # 开放式回合边生成边读、思考、问题卡片、闭合
npm run e2e:hscroll # 朗读宽表格 / 长卡片时横向滚动跟随
npm run e2e:code    # 代码块逐字高亮（有头）
npm run e2e:hl      # 高亮跟随采样（有头）
npm run e2e:stop    # 真实引擎停止/重启（有头）
```

死代码检查的约定（`tests/dead-code.test.mjs`）：

- `__dshTest` 里的引用**不算**运行时使用；只给测试用的函数要显式加进 `ALLOW_TEST_ONLY`
- 测试报死函数/死状态，当场删；不要加空调用骗过测试
- 它只扫文本，注释里提到名字会算“使用”——这是已知局限

改了「读什么 / 从哪开始读」：`npm test` + `e2e` + `e2e:stream` 必须全绿，
并在真实页面跑 `__dshStreamProbe()` 确认思考行 `reasoning=true`、朗读流里没有它们。

## 文档地图

| 文件 | 作用 |
|---|---|
| [docs/SPEC.md](docs/SPEC.md) | 契约、可读流、状态机、不变量、决策记录 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 代码怎么组织、哪些约束不能破 |
| [docs/REGRESSION.md](docs/REGRESSION.md) | 手动回归清单 |
| [docs/BACKLOG.md](docs/BACKLOG.md) | 待办池 |
| [docs/WORKFLOW.md](docs/WORKFLOW.md) | 通用工作流（草稿）：证据、决策、清理 |

规则只写一处：能机器检查的写进测试，SPEC 只写「必须成立什么 + 为什么」。

## 交差

- 只认证据：`npm test` 的输出、真机截图。用户看得见的改动必须真机看过。
- 没验证到的部分写明「没验证到 + 为什么」，不省略。
- 新增的检查反向试一次：把错放回去必须红，改回来必须绿。
- 完整流程见 [docs/WORKFLOW.md](docs/WORKFLOW.md)。

| 规则 | 由什么拦住 |
|---|---|
| 交差前跑测试 | GitHub Actions `test.yml` |
| 文档不引用已删函数/文件 | `tests/docs.test.mjs` |
| 不留临时朗读路径 | `PIPELINES` + `release.mjs --check` |

## 探索

- 探索笔记、临时脚本、失败方案放 `scratch/`（不进版本库）。
- 拍板时：结论写进 `docs/SPEC.md` 决策记录，再删掉对应笔记。

## 改代码时

- 换逻辑的三步：改调用点 → 搜旧函数名 → 删定义、状态和对应测试。
- 新增/替换朗读路径：**同一次提交**更新脚本里的 `PIPELINES` 登记表。
  临时路径标 `temp`（`release.mjs` 会拒绝发版），旧路径删掉或标 `legacy` + `until`。
- 不要为了「别漏读」放宽数据来源；宁可静默不读，也不能读错源。
- 兜底和启发式必须有自己的状态测试，否则不许留。
- 发布：先 `node scripts/release.mjs --check` 过管道检查 → `node scripts/release.mjs` → 补 CHANGELOG → commit → tag → push。
