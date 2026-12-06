# 扩展测试指南

## 构建与加载

从干净检出开始时，先安装锁定依赖并构建工作区包，再运行类型检查和测试。Windows 上请用 Git Bash，或先将 Git Bash 加入 `PATH`。

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm type-check
pnpm test:unit
pnpm test:dom
```

在 Windows 11 的 Chrome 开发者模式加载或重新加载本次构建的 `dist`，再刷新测试标签页。用测试会话和测试项目验证。确认侧栏已连接、所需工具已启用，并在测试页面分别打开 **Auto Execute**、**Auto Insert** 和 **Auto Submit**。设置和加载步骤见 [安装指南](../README.md#在-chrome-中安装)。

## AI Studio 回归用例

| 场景 | 操作 | 通过标准 |
| --- | --- | --- |
| 历史对话 | 打开已有工具卡片的历史会话，滚动使卡片重新渲染。 | 历史卡片自动执行、自动插入、自动发送均为 0 次。卡片仍可展开，**Run** 仍可手动使用。 |
| 连续两轮工具调用 | 在测试会话发送 MCP Instructions，让模型先用 `list_projects` 列出项目，再用结果中的项目 ID 调用 `work_on_project`。 | 两张工具卡各执行一次，每次结果各回传一次。第一条结果发回后，第二张卡能自行执行。 |
| 回传消息渲染顺序 | 在 DOM 集成测试里分别让第一条结果在轮次校验前和轮次校验后折叠成 **Tool result** 卡片，再处理下一轮模型工具卡。 | 两种顺序下，第二次调用均执行并回传一次。 |
| 取消待发送 | 让结果已插入但还在等待发送，分别编辑草稿、折叠/展开网页左侧导航栏、切换会话（含 `A → B → A` 往返或跨页进入 Apps）或关闭自动化。 | 编辑草稿、切会话或关闭自动化时原待发送结果停止，不会发到另一个会话或留下芯片；仅折叠/展开网页左侧导航栏且留在原会话时，仍正常回传 1 次。 |
| `Run` 与 `Ctrl+Enter` 合并发送 | 在 AI Studio 点 **Insert** 放入 MCP Instructions 并输入任务，分别用鼠标点击 **Run** 和按 `Ctrl+Enter` 发送；在默认 `ctrl-enter-submits` 模式下按普通 `Enter`。 | **Run** 和 `Ctrl+Enter` 都会合并待发指令与草稿并发送一次；默认模式下普通 `Enter` 保持换行，不误触发发送。 |
| 新对话共享路由与首轮迁移 | 在 `/prompts/new_chat` 保留旧 `get_tool_schema` 历史记录再开新对话提问；触发首轮模型思考超过 15 秒，以及在 `autoInsert` 与 `autoSubmit` 之间发生 `/prompts/new_chat` → `/prompts/<id>` 迁移。 | 首轮 `get_tool_schema` 不被旧 `new_chat` 历史拦截；长思考不超时；URL 迁移后结果仍自动发送一次，切到无关会话则立即取消。 |
| Build / Apps 首轮迁移与本轮气泡识别 | 在 `/app/apps` 发起带工具的提问并迁移至 `/apps/<id>`，工作区渲染本轮提示气泡（含 `<br>` 换行或字面 `<system>`）；分别对照历史提示气泡（含互为前缀文本）与切到另一 App / Playground。 | 本轮气泡不阻塞首轮回传（1 次）；历史工作区与跨模式/跨 App 切换发送 0 次且不污染历史或芯片。 |

集成测试从工具完成事件和适配器发送路径驱动流程，使用实际结果渲染器与轮次校验。可用固定结果替代工具后端。记录执行、插入、发送次数，确认实际写入了哪条消息。新增回归用例时，先在修复前的代码上确认它能捕获对应故障。

## Gemini 回归与冒烟测试

改动共享自动化代码或 Gemini 适配器时，在 Gemini 执行以下回归检查：

| 场景 | 操作 | 通过标准 |
| --- | --- | --- |
| 基础冒烟与原生合并发送 | 用一条只读工具请求验证卡片自动执行、结果自动插入并发送一次；再用 **Insert** 放入 MCP Instructions、输入草稿并用原生发送按钮或 `Enter` 发送。 | 工具执行并回传一次；手动发送时指令随草稿合并发出。 |
| 生成中延迟发送与空白规范化 | 让工具结果在模型仍显示 **Stop**（停止生成）时完成；分别等待其结束、在等待期间编辑草稿或切换会话，以及让 Quill 编辑器重排空行/空白（并验证中文发送按钮 `发送提示` / `提交`）。 | Stop 期间不提前展开丢弃结果，待 Stop 消失后自动发出一次；编辑或切会话立即取消；Quill 空白规范化不误中止。 |
| 流式中断卡片清理 | 让单调用卡片或多调用后续分段（`-s1`）在未闭合前中断流式输出；随后让同一调用继续输出并闭合，另跑一次真正截断作对照。 | 流停滞后卡片移除 `.spinner` 停止转圈，切换为中断提示态；恢复闭合后该卡告警与中断样式消失且不再重现，未闭合的兄弟分段保留告警，真正截断时告警保持。清理不改变执行/回传次数（按设置 1 次或 0 次）。 |
| Compact 分层指令与按需元工具 | 在 Compact 模式下点击 **Insert** 发送首轮指令，再触发 `tool_lookup` 与 `get_tool_schema`；临时禁用某个工具后再次查询。 | 首轮 17 个 WebCodex 工具总长 < 3,020 字符、仅直出 5 个核心工具且无旧版 `json` 冲突块；`get_tool_schema` 返回单行无 `_wc` JSON；已禁用工具不会被元工具返回。 |
| 悬浮菜单与 `Remind` 轻量重插 | 悬停 MCP 按钮检查菜单项，在已有对话中点击 **Remind** 并输入草稿发送；点击 **Hide Sidebar** / **Show Sidebar** 切换侧栏。 | 菜单包含 5 项（`Insert` / `Remind` / `Attach` / `Hide Sidebar` / `Configure`，无 `Tabs`）；**Remind** 插入 < 760 字符（开启 RTK 时 < 850）的 `MCP Reminder` 芯片且可随草稿合并发出；侧栏显隐切换正常。 |
| 历史对话刷新与失败调用防重放 | 刷新已包含历史或之前失败工具卡的 Gemini 对话；随后发起新提问（含 `/app` 首轮跳转到 `/app/<id>`）并测试流式重新生成。 | 刷新或切回旧对话时历史/失败卡片均不自动执行（仍可手动 **Run**），失败调用写入执行记录，只有当前轮次和实时流式生成的新卡片自动执行。 |
| `run_shell` 换行与正则转义保持 | 用 `pnpm test:unit` 验证 `jsonFunctionParser.test.ts` 与 Compact 指令长度预算，并在实机观察带 `<<'EOF'` / `\r?\n` 脚本调用。 | 兜底反转义不吃掉 `\r?\n`、`\\s` 等转义，WebCodex 引导切换至单引号 heredoc/字面量替换且 Compact 首轮总长仍 `< 3,020`。 |
| 同条消息多调用 JSONL 并发收尾（短/长参数） | 在 Gemini 与 AI Studio 新会话同一 `jsonl` 内并发发起 2 个调用（如 `search_project_texts` + 多文件长参数 `read_files`），让其中一个较晚完成。观察第 2 张卡闭合与结果合批回传，再展开用户消息中的 **工具结果**。 | 第 1 张卡先完成后第 2 张卡不卡转圈，完整展示参数并生成 **运行** 按钮。两张卡各自动执行一次，慢调用完成后只发送一条结果消息（不触发 60 秒阻塞）。展开后，两份输出按回传顺序各出现一次，并能对应各自的调用。 |
| 结构化 MCP 400 错误原文保留 | 对含 `timeout_secs` 等字段的 WebCodex 工具（如 `search_project_texts` / `read_files`）触发参数校验 400，同时对比普通超时请求（DOM 单测/实机）。 | `MCP error 400` / JSON-RPC `-32602` 与 `Expected input_schema` 原文保留给模型自纠，不被误改写为 `Request timed out. Please try again.`；普通超时仍显示超时提示。 |
| 精简签名对象数组必填键与脚本入口选择 | 在 Compact 模式下点 **Insert** 后直调 `search_project_texts`，并让 Gemini 通过脚本工具执行只读统计。 | 首轮签名透出 `queries: {pattern}[]` 减少猜参 400；较长或含嵌套引号的脚本优先用已启用的 `run_script`，或 `run_shell` 显式 `shell:"bash"` + `<<'EOF'`（默认 PowerShell 用多行 here-string 管道给 `python -`）；不使用长/带引号的 `python -c`，无 `\vert{}` 或 `\_` 转义损坏。 |
| Build / Apps 首页按钮位置与工作区结果折叠 | 打开 `/app/apps` 观察 `+` 号旁 MCP 按钮对齐；进入 `/apps/<id>` 触发工具回传或发送 `Remind`。 | `/app/apps` MCP 按钮位于 `+` 号右侧同一行；`/apps/<id>` 左侧用户气泡内 `<function_result>` 与提醒自动折叠并可展开。 |
| `Remind` + 用户提问折叠与展开 | 在 Gemini、AI Studio Playground 与 Build / Apps 点击 **Remind**，输入简短提问并发送，再点击折叠条展开查看。 | 用户提问完整保留在折叠条上方，折叠条标题为 **MCP提醒** / **MCP Reminder**（非 `工具结果`），点击可展开提醒正文；正文单独提及 `<function_result>` 不被误折叠。 |
| 首轮 ID 分配、侧栏开关/行内菜单与跨会话隔离 | 在 Gemini `/app` 触发首轮 `pushState` / `replaceState` 迁移（含途中展开侧栏、打开行内 `Options` 菜单、点击被取消或 `target="_blank"` 的历史链接）；对比点击历史会话（含 `stopPropagation()`、标题为 `Options`/`More options`、站内 `A → B → A`）与在 Stop/芯片展开 300ms 窗口编辑草稿、超过 60s 仍在执行的慢调用。 | 首轮迁移及侧栏开关/行内菜单保留唯一回传（1 次）；切到其他会话或编辑草稿立即取消且清理残留芯片（0 次）；超过 60s 仍执行中的同批工具等齐后再合批发 1 次。 |

## v0.2.2 之后的变更与测试索引

表内列出用例名称中的可搜索片段。版本指行为首次引入或修复的版本；后续补写的测试也列在相应行为下。

| 版本与行为 | 预期结果 | 回归用例 |
| --- | --- | --- |
| v0.2.3 多卡流式渲染与合批 | 同一代码块的后续调用继续受监控。较慢的卡完成后只发一条消息，按顺序展示所有结果。 | [Gemini DOM] 中的 `mutationObserver and monitorNode`、`Multi-call JSONL renders final chunk`、`Multi-call batch (3 calls)`；[Playground DOM] 中的 `both Tool result render orders` |
| v0.2.3 60 秒等待上限 | 超过 60 秒后，只要有工具在运行、排队、等待自动执行或插入结果，仍须等待。工具全部完成后只发一次。 | [Gemini DOM] 中的 `60s hard cap does not bypass`、`60s hard cap still waits`、`Past 60s cap, only` |
| v0.2.3 发送竞争与草稿保护 | 等 Stop 消失、Send 延迟出现或芯片展开后发生编辑时，保留用户草稿；新结果抢占时最终只提交一个完整批次。 | [Gemini DOM] 中的 `Delayed Send button during preemption`、`User draft edit or navigation`、`User edit during 300ms`、`Tool results while automation is disabled` |
| v0.2.3 首轮 ID、侧栏和跨会话保护 | 平台分配正式 ID 时保留结果；单纯开关侧栏仍可回传；打开历史会话、会话往返或切换 Apps/Playground 时不带入旧结果。 | [导航单测]、[Gemini 导航 DOM]、[Gemini DOM] 中的 `Cancelled result in conversation A`、[Playground DOM]、[Apps DOM] 中的 `cross-mode navigation`；[ChatGPT DOM] 另测首轮 ID、编辑器替换与导航 |
| v0.2.4 深浅色卡片 | 浅色页面中的深色代码块使用深色卡片主题；工具卡、结果和提醒随宿主背景或主题切换保持可读。 | [Gemini DOM] 中的 `Light page with dark code-block`、`Dynamic theme toggles`、`color(srgb) and color-mix` |
| v0.2.4 前缀发现工具、禁用和手动运行 | 本地发现工具免远端调用；真实同后缀工具服从启用状态；Disable All 阻止自动执行和回传；倒计时时手动 Run 只执行一次。 | [元工具单测] 中的 `resolveMetaToolName`；[Playground DOM] 中的 `Prefixed local meta-tools`；[Apps DOM] 中的 `prefixed meta-tools execute locally`；[Gemini DOM] 中的 `Gemini Disable All`、`manual Run during autoExecuteDelay` |
| v0.2.4 WebCodex 发现、搜索与脚本提示 | 未展示参数按需查 schema；搜索使用声明的字段；启用的脚本工具、Bash 和 PowerShell 各有对应写法；慢构建直跑。Full、Compact、Reminder 走各自的实际输出路径。 | [提示词单测] 中的 `generateInstructionsForMode(full)`、`Full prompt`、`WebCodex search/read/edit rules`、`generateInstructionReminder`；[JSONL 解析单测] 验证转义 |
| v0.2.5 · Gemini 多轮自动执行 | 三轮 A/B/A 可复用同一 `call_id`；连续两次“继续”都执行；Redo 允许一次新执行；刷新历史、旧卡重新挂载或同一回复重绘均不额外执行。工具卡先于用户气泡到达时也能继续。 | [Gemini DOM] 中的 `Steps 10 -> 10b -> 14`、`executes second turn when prompt text repeats`、`regenerated response gets fresh turn identity`、`ignores remounted previous reply`、`wakes deferred early card` |
| v0.2.5 · Playground 卡片先于用户正文出现 | 后补正文后本轮工具执行并回传一次；旧卡、跨会话卡、已手动运行的卡和等待时已关闭自动执行的卡都不会被再次触发。 | [Playground DOM] 中的 `Late user-turn text`、`Deferred AI Studio cards with two call_ids`、`A manual Run before user text arrives`、`Deferred adoption fails closed`、`Late user-turn card stays unexecuted` |
| v0.2.5 · 流式工具卡恢复后的告警 | 同一调用恢复闭合时撤下告警、显示「运行」。全自动模式下执行一次，回传一条含一个结果块的消息。两张卡各自按闭合时机恢复，后出现的调用也能独立提示中断。 | [Gemini DOM] 中的 `Live single-call stream warns once while paused`、`Truly truncated single-call stream keeps its warning`、`Multi-call late segment clears only its own warning`、`Two paused calls recover independently`（两种出现顺序）、`XML function call clears the abrupt warning` |
| v0.2.5 · Gemini 历史气泡展开重复 | 读屏标题和可见段落各含同一条消息时只展示一份。正文真的有两条时，即使 ID 与输出相同也保留两条，顺序和换行不变。 | [Gemini DOM] 中的 `Gemini screen-reader heading and visible query lines`、`Gemini keeps other result nodes`、`Gemini auto execution and submit then expanding` |
| v0.2.6 · 开源合规、权限门控与清除卸载链接 | 产物包含 GPL/MIT/第三方声明（覆盖直接/传递 JS 依赖与 Tailwind 3.4.19 原文）且无 `Cover*`；GA 权限与统计卡片按密钥门控；Chrome 省略 `gecko`、Firefox 保留自有 ID；启动与更新主动清除旧卸载链接。 | [许可证单测]、[Manifest 单测]、[遥测单测] 中的 `clearUninstallUrl` |
| v0.2.7 · 自定义指令持久化与导入导出 | 自定义指令改由后台串行写入 chrome.storage.local，旧 localStorage 一次性迁移并清理页面副本，跨标签实时同步；导入/导出支持 JSON/纯文本及大小/格式校验，禁用态也可一键导入。 | [自定义指令存储单测]、[自定义指令持久化单测]、[自定义指令跨上下文单测] |

[Gemini DOM]: ../scripts/dom-tests/gemini.test.ts
[Playground DOM]: ../scripts/dom-tests/aistudio.test.ts
[Apps DOM]: ../scripts/dom-tests/aistudio-apps.test.ts
[ChatGPT DOM]: ../scripts/dom-tests/chatgpt.test.ts
[Gemini 导航 DOM]: ../scripts/dom-tests/gemini-navigation.test.ts
[导航单测]: ../pages/content/src/render_prescript/src/provenance/spaNavigation.test.ts
[提示词单测]: ../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts
[元工具单测]: ../pages/content/src/core/metaTools.test.ts
[JSONL 解析单测]: ../pages/content/src/render_prescript/src/parser/jsonFunctionParser.test.ts
[许可证单测]: ../scripts/licenses/generate-third-party-notices.test.ts
[Manifest 单测]: ../chrome-extension/manifest.test.ts
[遥测单测]: ../chrome-extension/utils/telemetry-core.test.ts
[自定义指令存储单测]: ../pages/content/src/stores/customInstructionsStorage.test.ts
[自定义指令持久化单测]: ../pages/content/src/stores/customInstructionsStorePersistence.test.ts
[自定义指令跨上下文单测]: ../pages/content/src/stores/customInstructionsCrossContext.test.ts

## 验收记录

记录提交或构建版本、Chrome 与系统版本、实际使用的工具和运行次数。分别记录构建、DOM 集成测试和实际网页的结果。尚未运行的项目标记为未验证。

### v0.2.7（2026-12-04）

- 变更与验证记录：
  - 构建：`pnpm build` 通过（`dist/manifest.json` 版本 `0.2.7` / `v0.2.7`，`dist/THIRD_PARTY_NOTICES.txt` 包含 `.../tree/v0.2.7`）；`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 122/122 通过（包含 `customInstructionsStorage.test.ts`、`customInstructionsStorePersistence.test.ts`、`customInstructionsCrossContext.test.ts`、`i18n.test.ts`、`manifest.test.ts`、`generate-third-party-notices.test.ts`）；代码提交 `54f3d89` 上 `pnpm test:dom` 110/110 通过（本发布提交仅含版本号与文档更新，未改动运行时代码）。
- 用户实机 Chrome 验证（Windows 11 Chrome）：
  - 验证 Gemini 与 AI Studio 跨站点/跨标签实时同步、网页刷新与原地重载扩展后持久保留、JSON/纯文本导入导出（含未勾选启用状态导入与错误格式提示），以及 `Insert` 指令生成生效。
- 尚未实测范围：macOS Chrome 本版人工手测（由 GitHub Actions `macos-latest` CI 覆盖构建、单测与 DOM 测试）、Linux 与 Firefox（暂不支持）及非 WebCodex MCP server。

### v0.2.6（2026-12-03）

- 变更与验证记录：
  - 构建：`pnpm build` 通过（`dist/manifest.json` 版本 `0.2.6` / `v0.2.6`，与 `dist-zip/extension-20261203-033700.zip` 全部 22 个文件逐字节一致，`dist/THIRD_PARTY_NOTICES.txt` 收录全部 22 个打包依赖，含 `tailwindcss@3.4.19` 完整 MIT 原文）；`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 79/79 通过；`pnpm test:dom` 110/110 通过（`aistudio.test.ts` 19/19、`aistudio-apps.test.ts` 16/16、`gemini.test.ts` 63/63、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10）；`pnpm dev` 已在隔离副本验证种子构建与 HMR 热更新通过。
- 用户实机 Chrome 验证（Windows 11 Chrome）：
  - 同扩展 ID 从 `v0.2.5` 原地升级到 `v0.2.6` 后移除扩展，确认不再跳转 `mcpsuperassistant.ai/uninstalled`。
  - 加载最新 `dist/` 后确认选项页 **关于与开源声明** 三个按钮页内展开阅读正常且未配置遥测时统计卡片隐藏；Gemini 页面重新加载后确认侧栏设置已移除高思考开关且页面冒烟正常。
- 尚未实测范围：macOS Chrome 本版人工手测（由 GitHub Actions `macos-latest` CI 覆盖构建、单测、DOM 测试与 ZIP 门禁）、Linux 与 Firefox（暂不支持）及非 WebCodex MCP server。

### v0.2.5（2026-12-02）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13 通过（产物 `dist/manifest.json` 版本 `0.2.5` / `v0.2.5`）、`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 68/68 通过；`pnpm test:dom` 110/110 通过（`aistudio.test.ts` 19/19、`aistudio-apps.test.ts` 16/16、`gemini.test.ts` 63/63、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10）。
- 本地无头 Chrome 关键回归与正负对照：
  - Playground `Late user-turn card stays unexecuted ...`：同一 DOM 保持 Auto Execute 开启时 1 次调用 / 1 条结果消息；仅关闭 Auto Execute（Auto Insert、Auto Submit 仍开）后为 0 次调用、0 条结果消息、0 个结果芯片、无残留草稿；正文补齐前手动点 Run 时仅执行 1 次且不因重绘重跑。
  - Apps `/apps/<id> prefixed meta-tools ...`：前缀 `webcodex.get_tool_schema` 在 autoDiscovery 开、autoExecute 关时 1 次本地执行 / 1 条结果 / 0 次远端；已公布但禁用的 `srv.get_tool_schema` 0/0 且不降级为本地；开启 autoExecute 后 1 次远端调用 / 1 条结果；Disable All 下 0/0。
  - `instructionGeneratorCompact.test.ts` 新增 4 项：Full 独有结构与逐工具参数（compact 不含这些标记）、`run_script` 启用/禁用、RTK 开关与 `run_process` only、非 WebCodex 服务不串入规则。
  - Gemini `Past 60s cap, only __mcpAutoExecScheduled or only __mcpExecPending ...`：两个子例各只置一个标记，第二结果就绪前后均 0 次发送；清除该标记后仅 1 条消息且含 2 个结果块，无第二次发送。
  - Gemini 流式工具卡恢复闭合后的告警清理：单调用暂停显示 1 条告警，恢复闭合后告警消失且 2.5 秒后不重现（自动模式下执行 1 次、发送 1 条含 1 个结果块的消息）；持续缺少结束标记时保持告警且不显示「运行」；多调用代码块 3 种闭合顺序各自恢复「运行」并保留未闭合分段告警（另有 XML 闭合用例）。
- 用户实机 Chrome 验证（Windows 11 + WebCodex `run_shell`）：
  - **AI Studio Playground**（`~p1`）：PG_1 / PG_2 / PG_1 连续 3 轮，各执行 1 次并回传 1 次；F5 刷新后历史不自动执行，手动 **Run** 正常。
  - **Gemini Web**：同一 `call_id=1` 的 CMD_A / CMD_B / CMD_A 连续 3 轮、两次“继续”的 CONT_1 / CONT_2 均各执行并回传 1 次；Redo、刷新历史与手动 **Run** 正常；修复并重载扩展后展开历史工具结果气泡仅显示 1 条结果；并在加载包含流式告警清理的 `dist/` 后跑通真实字幕任务。
- 尚未实测范围：流式工具卡中断>3秒后恢复闭合的线上刻意复现（真实字幕任务已正常跑通，断流恢复时序已由 Gemini DOM 5 项新增用例完整覆盖）、AI Studio Build / Apps 与 ChatGPT 本版线上页面复测（已由无头 DOM 测试覆盖）、macOS Chrome 实机手测（由 GitHub Actions `macos-latest` CI 覆盖）、Firefox 与非 WebCodex MCP server。

### v0.2.4（2026-12-01）

- 变更范围：按宿主实际背景亮度同步深/浅卡片主题；带前缀元工具归一化、手动运行抢占与 Disable All 门控对齐；Full / Compact / Reminder 三处 WebCodex 与 RTK 提示词硬化。
- `v0.2.4` 标签内可查的用例基线为单测 64 项、DOM 77 项（Playground 13、Apps 15、Gemini 37、Gemini 导航 2、ChatGPT 10）。此处记录标签内用例数；上方 `v0.2.5` 记录包含完整回归与实机结果。
- 本指南未保留 v0.2.4 发布时的独立实机手测记录；不得据此推断线上已验证。其行为由 `v0.2.5` 新增回归与实际运行结果覆盖。

### v0.2.3（2026-11-30）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13 通过（产物 `dist/manifest.json` 版本 `0.2.3` / `v0.2.3`）、`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 63/63 通过（含 `spaNavigation.test.ts` 13 组单测）；`pnpm test:dom` 69/69 通过（`aistudio.test.ts` 12/12、`aistudio-apps.test.ts` 15/15、`gemini.test.ts` 30/30、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10）。
  - Chrome 实测：
    - Windows 11 Chrome + WebCodex `run_shell`（**Google AI Studio Playground** `/prompts/<id>`）：加载本次构建 `dist/` 后完成 3 组实测：
      - 测试 1（关闭 `Auto Execute` 手动点击卡片 `Run` 与开启 `Auto Execute` 连续两轮调用）：两轮各执行 1 次并各自动回传 1 次，第二轮不重跑首张卡片；
      - 测试 2（同条回复并发快/慢两个 `run_shell` 调用）：快结果先返回时继续等待，慢结果完成后合并为单条结果消息自动回传，展开含两份输出且输入框无残留；
      - 测试 3（8 秒 `Auto Submit` 延迟下编辑草稿、仅折叠/展开网页左侧导航栏、切换到历史会话 B）：编辑草稿中止自动发送、仅开关左侧导航栏仍正常回传 1 次、切到 B 后 B 收到 0 条旧结果且无残留芯片（并单独对照验证普通聊天消息保存与 `A → B → A` 切换正常）。
    - Windows 11 Chrome + WebCodex（**Gemini Web** `gemini.google.com/app` 与 `/app/<id>`）：加载本次构建 `dist/` 后完成实测：在已有历史对话中接续多轮工具调用正常（不重放历史卡片，多轮自动执行、插入与发送正常）；从 `/app` 发起新对话并点击 `MCP → Insert` 触发工具调用，页面分配正式 `/app/<id>` 后首轮工具结果正常自动回传。
    - Windows 11 Chrome + WebCodex（**Google AI Studio Build / Apps** `/app/apps`）：加载本次构建 `dist/` 后完成新对话冒烟实测，流程正常未发现问题。
  - 尚未实测范围：AI Studio Build / Apps 跨应用切换等其余深层边界线上复测（新对话冒烟已实测，其余已由 `aistudio-apps.test.ts` 15/15 覆盖）、ChatGPT 线上页面（已由 `chatgpt.test.ts` 10/10 覆盖）、macOS Chrome 本版实机复测、Firefox 与非 WebCodex MCP server。

### v0.2.2（2026-11-28）

- 变更与验证记录：
  - 构建：`pnpm build`、`pnpm type-check` 全部通过。
  - 测试：`pnpm test:unit` 50/50（含 `buildUnknownToolError` 3 组单测与 `WEBCODEX RULES` 局部暴露面单测），`pnpm test:dom` 33/33（含 Gemini `Unknown tool` 原文保留回归断言）。
  - Chrome 实测：
    - Windows 11 Chrome（Gemini Web + WebCodex）：用户实测重新加载最新 `dist/` 后，`MCP → Insert` 引导生效，`search_project_texts` 将 `path` 正确放入 `queries[]` 各项、`read_files` 首次即使用 `start_line` + `limit`，无 400 报错且数秒返回结果。
  - 尚未实测范围：AI Studio 本次构建实机复测、macOS Chrome 实机复测、Firefox 与非 WebCodex MCP server。

### v0.2.1（2026-11-28）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13，`pnpm type-check` 11/11。
  - 测试：`pnpm test:unit` 46/46（含 4 组 `WebCodex v0.5.1` / `run_shell` RTK / 无前缀服务用例与 `i18n.test.ts`），`pnpm test:dom` 33/33。
  - Chrome 实测：
    - Windows 11 Chrome + WebCodex `v0.5.0`：用户实测 Gemini 与 AI Studio 端到端对话通过，直用 `~p1` 无首轮冗余 `get_tool_schema`，本地 `rtk history.db` 实测 `rtk find` 省 77.7%（1,634 -> 364 tokens）、`rtk err pnpm type-check` 省 83.1%（1,054 -> 178 tokens）、`rtk test pnpm test:unit` 省 97.4%（1,087 -> 28 tokens），且需精确数量时能按规则回退原命令核验。
  - 尚未实测范围：macOS Chrome 对本版 `rtk test`/`rtk err` 规则的实时对话复测、Windows WebCodex `v0.5.1` 实时对话验证、Intel macOS、Firefox 与非 WebCodex MCP server。

### v0.2.0（2026-11-27）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13，`pnpm type-check` 11/11（Windows 本地 + GitHub Actions `macos-latest`）。
  - 测试：`pnpm test:unit` 42/42，`pnpm test:dom` 33/33（含 AI Studio & AI Studio Apps `Cmd+Enter` 用例）。
  - Chrome 实测：
    - macOS M1 (`arm64`) Chrome：用户实测 WebCodex `v0.5.1`（9 工具 `cli` 暴露面）、一键启动脚本与 Gemini / AI Studio 自动化链路通过。
    - Windows 11 Chrome：已于 `v0.1.9` 完成 WebCodex `v0.5.0` 实测；`v0.2.0` 的 macOS `Cmd+Enter` 改动保持 Windows `Ctrl+Enter` / 回车逻辑不变。
  - 尚未实测范围：Intel macOS、Firefox 与非 WebCodex MCP server。

### v0.1.9（2026-11-27）

- **环境与自动化校验（Windows 11）**：`pnpm type-check`（11/11 包通过）、`pnpm test:unit`（42/42 通过，含 Gemini `Remind` `python -c` 与 `< 750` 字符断言）、`pnpm test:dom`（33/33 通过：`aistudio.test.ts` 10/10、`aistudio-apps.test.ts` 11/11、`gemini.test.ts` 12/12）、`pnpm build`（13/13 通过，生成 `dist/`）。
- **Chrome 实机已验证（WebCodex MCP 工具）**：
  - **AI Studio Build / Apps（`/app/apps` 与 `/apps/<id>`）**：`MCP` 按钮已对齐在 `+` 号同一行；首页首轮迁移及工作区双卡并发正常执行并总结；工作区工具结果折叠及 `Remind` 合并发送折叠展开已验证通过。
  - **Gemini Web & AI Studio Playground**：`Remind` + 用户提问折叠为 **MCP提醒**（保留提问正文且可点击展开全文）已验证通过。
- **本版尚未在真实 Chrome 复测范围**：Gemini `Remind` 新增 `python -c` 10 字符词缀后的实机提示文本与长对话跟随效果（已由 `instructionGeneratorCompact.test.ts` 单元测试覆盖）、Firefox 与非 WebCodex MCP 服务。

### v0.1.8（2026-11-27）

- **环境与自动化校验（Windows 11）**：`pnpm type-check`（11/11 包通过）、`pnpm test:unit`（42/42 通过，含 `instructionGeneratorCompact.test.ts` 与 `{pattern}[]` / Gemini 2,400 字符预算断言）、`pnpm test:dom`（31/31 通过：`aistudio.test.ts` 10/10、`aistudio-apps.test.ts` 10/10、`gemini.test.ts` 11/11 含多卡并发第 2 卡收尾与结构化 400 原文保留用例）、`pnpm build`（13/13 通过，生成 `dist/`）。
- **Chrome 实机已验证（WebCodex MCP 工具）**：
  - **Gemini Web**：同一 `jsonl` 并发双调用（短参数与 4 文件长 `items` 参数）两卡均正常收尾并合并回传；首轮不先查 schema 直调 `search_project_texts`（`queries: {pattern}[]`）一次成功；`read_files` 误传 `end_line` 触发 20ms 400 时原文保留 schema 并自动纠偏重试；`run_shell` 只读统计优先生成 `python -c` 脚本且执行正常。
  - **Google AI Studio**：打开历史对话滚动重渲染不自动回放；新会话连续两轮与同轮双卡并发（`search_project_texts` 105ms + `read_files` 28ms 结构化 400 原文保留）均正常收尾、执行并单次合并自动回传。
- **本版尚未在真实 Chrome 实测范围**：AI Studio Build / Apps（`/app/apps`、`/apps/<id>`）实机页面（本轮以 `aistudio-apps.test.ts` 10/10 无头 DOM 测试回归通过为主）、Firefox 与非 WebCodex MCP 服务。
