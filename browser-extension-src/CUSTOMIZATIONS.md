# MCP SuperAssistant G — 技术定制与内部更新日志

<p align="center">
  <strong>中文</strong> &bull; <a href="CUSTOMIZATIONS.en.md">English</a>
</p>

<p align="center">
  <a href="README.md">返回 README</a> &bull; <a href="CHANGELOG.md">用户版更新记录</a>
</p>

本仓库是基于 MCP SuperAssistant v0.7.3 的公开社区增强版本：

- `main` 分支保留了上游 MCP SuperAssistant 提交 `30bb2045e630d7db3547179f374c15af6f308924` 的源码快照。
- `custom` 分支包含本地整合构建以及全部定制修改。
- 本地标签 `baseline-v0.7.3-local` 保留了重建分支历史前的整合基线；公开仓库展示新的快照提交历史。

本仓库并非 MCP SuperAssistant 官方发布版，上游原版仓库地址为 https://github.com/srbhptl39/MCP-SuperAssistant 。

## 基线中的定制改动

基线包含已验收的本地改动，涵盖 Gemini 自动发送控制、AI Studio 历史轮次隔离门禁、WebCodex RTK 引导指令以及 WebCodex 文件编辑策略提示。相对 `main` 分支的完整源码差异可在 `custom` 分支直接对比查看。

本地联调环境参考 WebCodex 0.5.0 与 RTK 0.49.0。本地 Runner 配置、CrewDispatch 凭据、浏览器配置目录、私有日志及本机启动脚本等敏感或机器相关文件均已排除在仓库之外。

<a id="crewdispatch-opt-in-proxy-configuration"></a>
## CrewDispatch 代理配置开关

原版代理会直接加载 `mcpServers` 下的全部条目，不支持 `enabled` 字段。为在不给代理打补丁的前提下实现 CrewDispatch 按需启用，可在托管配置文件中将既有 `mcpServers` 条目与 `crewdispatch` 开关写在一起，再通过脚本生成真正传给代理的配置文件。

`scripts/crewdispatch-config/mcp-servers.example.json` 默认关闭 CrewDispatch。将其复制为 `scripts/crewdispatch-config/mcp-servers.json`，并填入你现有的 MCP 服务器配置（包括所需的请求头 `headers`）。如需启用，填写本地已安装的 CrewDispatch MCP 入口路径并开启开关：

```json
"crewdispatch": {
  "enabled": true,
  "command": "node",
  "args": ["<已安装的 CrewDispatch MCP 入口绝对路径>"]
}
```

仅当 `enabled` 严格为布尔值 `true` 时，生成脚本才会把 `mcpServers.crewdispatch` 作为 `stdio` 条目写入输出配置；缺省或为 `false` 时会自动省略 CrewDispatch（即使原配置中存在旧的 `crewdispatch` 条目）。其余服务器条目及其 `headers` 会原样复制；托管源文件不会被改写，且不要直接把托管源文件传给代理进程。

生成配置并启动代理：

```bash
node scripts/crewdispatch-config/generate-config.mjs --input scripts/crewdispatch-config/mcp-servers.json --output scripts/crewdispatch-config/mcp-servers.generated.json

npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config scripts/crewdispatch-config/mcp-servers.generated.json --outputTransport sse --port 3006
```

修改开关后，重新执行生成脚本并重启代理即可生效（运行中的代理不会热重载配置）。本地 `mcp-servers.json` 与生成结果文件均已加入 `.gitignore`，请勿将真实路径、请求头与 token 提交到仓库或公开输出中。

## 技术更新日志

以下记录各版本的具体实现细节与故障根因分析。面向用户的简要更新说明见 [README.md](README.md) 与 [CHANGELOG.md](CHANGELOG.md)。

### v0.2.7（2026-12-04）

- **自定义指令扩展级持久化与跨标签同步：** 新增共享契约 `packages/shared/lib/custom-instructions.ts` 与后台串行持有者 `chrome-extension/src/background/custom-instructions.ts`（在 `chrome-extension/src/background/index.ts` 注册 `custom-instructions:mutate` 消息路由），通过单一 `mutationQueue` 串行执行 `migrate` 与 `edit`，防止延迟到达的旧迁移覆盖其他标签页已确认的保存；内容侧 `pages/content/src/stores/customInstructionsStorage.ts` 改为先订阅 `chrome.storage.onChanged` 再发起启动迁移，并用 `localWriteRevision` 与 `remoteApplyRevision` 防止旧回包覆盖新写入；`useUIStore` 保留同步 `localStorage` 适配器以兼容 `SidebarManager.tsx`，但在写入页面 blob 时过滤自定义指令字段（未确认迁移前保留旧字段兜底，确认后只清理这两项）。
- **导入 / 导出与测试覆盖：** `InstructionManager.tsx` 底部新增导入/导出操作栏与中英文文案，导入前通过 `preflightCustomInstructionsImportFile` 在读取文件前拦截超限文件（纯文本 512 KiB、JSON 转义感知上限），导出使用 `createCustomInstructionsExportFile` 校验往返上限并将 Blob URL 释放延时设为 1000 ms；新增 `customInstructionsStorage.test.ts`、`customInstructionsStorePersistence.test.ts` 与基于 `esbuild` 双独立内容上下文的 `customInstructionsCrossContext.test.ts`。

### v0.2.6（2026-12-03）

- **开源合规打包与页内查看：** 新增 `packages/vite-config/lib/bundledModulesPlugin.ts`（在 `writeBundle` 阶段收集实际打入产物的直接/传递 JS 模块与 Tailwind Preflight CSS 资产并写入 `.turbo/bundled-modules/{background,content,options}.json`）与 `scripts/licenses/generate-third-party-notices.mjs`，在 `pnpm build`、`base-build` 及 `pnpm dev` 首轮种子构建（`CEB_DEV_SEED=true` / `IS_DEV_SEED`）的 `turbo build` 之后，将根目录 `LICENSE`、`LICENSE-UPSTREAM-MIT` 与生成的 `THIRD_PARTY_NOTICES.txt` 直接输出到 `dist/`（覆盖全部 22 个打包依赖，含 `tailwindcss@3.4.19` 完整 MIT 原文、`scripts/licenses/upstream-licenses/cfworker__json-schema@4.1.6.LICENSE` 原文及 `webextension-polyfill@0.12.0` 的 MPL-2.0 §3.2 源码链接）；选项页新增「关于与开源声明」卡片并支持页内展开 `<pre>` 阅读，避免无后缀许可证文件触发下载。
- **上游痕迹与遥测收敛：** 删除 `chrome-extension/public/Cover1.jpg`、`Cover2.png`、`Cover3.jpg`、`Cover4.jpg`、`Cover5.jpg`；移除 `UNINSTALL_URL` 与 `setUninstallUrl()`，改为在 service worker 启动及 `chrome.runtime.onInstalled`（install / update）调用 `chrome.runtime.setUninstallURL('')` 清除旧版本持久化的回访地址；`manifest.ts` 仅在 `CEB_GA_MEASUREMENT_ID` 与 `CEB_GA_API_SECRET` 同时存在时申请 `*://*.google-analytics.com/*`，选项页统计卡片也只在配置 PostHog 或 GA 时渲染；Chrome 构建不再写入 `browser_specific_settings` 与上游 `admin@mcpsuperassistant.ai`，Firefox 构建保留自有 `gecko.id`（`mcp-superassistant-g@andrewngcanton-gif.github.io`）与数据采集声明。
- **CI 校验：** `build-zip.yml` 在构建后检查 `dist/` 三个许可证文件非空、包含 `Saurabh Patel`、`MPL-2.0`、MPL 源码链接与完整许可证正文，并拒绝 `Cover*` 图片；`release-zip.yml` 在所有运行中直接检查最终 `.zip`（含 `node_modules/tailwindcss/LICENSE` 完整正文与防截断校验），打 tag 时额外校验包内 `manifest.json` 的 `version` / `version_name` 与源码标签链接。

### v0.2.5（2026-12-02）

- **Gemini 按轮次身份追踪与逻辑调用认领：**
  - `pages/content/src/render_prescript/src/provenance/geminiTurnGate.ts`、`pages/content/src/render_prescript/src/renderer/functionBlock.ts`、`components.ts`、`functionHistory.ts` 与 `pages/content/src/render_prescript/src/observer/mutationObserver.ts`：为当前确认回复分配稳定 `turnId` 并按「会话 + 轮次 + `call_id`」占位认领，不再让跨轮 `localStorage` 历史阻断新一轮复用相同命令与 `call_id: 1`（同时保留「上次运行 / 再次运行」面板）。
  - 针对复杂 DOM 变化补充防护：借助 `activeTurnSawStopClear` 防止 `Stop` 持续可见期间同回复重绘造成重复执行；在 `resolveTurnContainer()` / `collectTurnIds()` 向上收集外层稳定轮次容器 ID，并按单条调用 `[functionName, callId, 排序后参数]`（`blockSnapshotKeys()` / `matchesDisconnectedHistoricalSnapshot()`）精准区分旧卡分段重挂与连续相同提问（如「继续」）；建立 `pendingGeminiDeferredCards` 待唤醒队列在晚到的 `<user-query>` 或回复 ID 就绪后恢复调度；对显式 **Redo** 复用原 `<pre>` 节点通过 `mcp:gemini-reused-pre-mutated` 事件解绑旧卡并重新解析。
- **AI Studio Playground 晚到用户正文延后唤醒与手动 Run 抢占：**
  - `pages/content/src/render_prescript/src/provenance/aistudioTurnGate.ts`、`pages/content/src/render_prescript/src/renderer/functionBlock.ts`、`components.ts` 与 `functionHistory.ts`：为 `bindObserver` 开启 `characterData: true` 并借助 `touchesUserTurn` 过滤模型侧流式更新，在用户气泡文本后补齐时通过 `publishBindingSignal()` 唤醒 `pendingAistudioCards`（保持 fail-closed 边界）。当卡片尚未完成轮次绑定时若用户先点击 **Run** / **Run again**，经 `registerAistudioInvocation(..., card)` 占住 `autoClaims` 防止重绘或正文补齐后触发第二次执行，且不授予自动回传权限。
- **Gemini 结果气泡去重与流中断告警恢复清理：**
  - `pages/content/src/render_prescript/src/renderer/functionResult.ts`：新增 `readGeminiResultText()` 与 `isExplicitlyHidden()`，识别并过滤 Gemini 在 `.query-text > .screen-reader-user-query-label` 与显式隐藏镜像节点中重复包含的消息副本（兼容可见段落尚未渲染全的前缀态），同时完整保留正文中真实存在的多条相同 `<function_result>`。
  - `pages/content/src/render_prescript/src/observer/stalledStreamHandler.ts`、`streamObserver.ts` 与 `pages/content/src/render_prescript/src/renderer/functionBlock.ts`：当流式调用恢复输出并闭合时，通过 `mcp:function-call-completed` 文档事件精准清理对应卡片的 `.stalled-indicator` 横幅与 `function-stalled` 状态（保留仍在流式的兄弟分段警告），拦截已闭合卡片上迟到的 `stream-abruptly-ended` 事件，并在 `monitorNode` 收到新内容时恢复分段停滞检测定时器。
- **测试体系与指南纳入版本控制：**
  - `.gitignore`（放行 `docs/testing.md`）、`docs/testing.md`、`pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts`、`scripts/dom-tests/{gemini,aistudio,aistudio-apps}.test.ts` 与 `scripts/dom-tests/run.mjs`（单套件超时调整为 `240000` ms）：补齐 Full 指令流水线、Apps 前缀元工具与同名服务端工具隔离、60 秒合批边界及上述全部修复与反向对照回归（单元测试 `68/68`、无头 Chrome DOM 回归 `110/110`）。

### v0.2.4（2026-12-01）

- **按宿主容器实际背景亮度同步深/浅卡片主题：**
  - `pages/content/src/render_prescript/src/utils/themeDetector.ts`、`pages/content/src/render_prescript/src/renderer/functionBlock.ts` 与 `functionResult.ts`：重构 `applyThemeClass(element, hostReference)`，结合渲染目标宿主及祖先节点的实际背景色亮度判断深/浅表面，在工具调用卡片、工具结果卡片及 `system-message-container` 插入宿主前同步 `theme-dark` / `theme-light`，解决深色容器内低对比度问题。
- **带前缀元工具归一化、手动运行抢占与 Disable All 门控对齐：**
  - `pages/content/src/render_prescript/src/utils/metaToolNames.ts`、`pages/content/src/core/metaTools.ts`、`pages/content/src/core/mcp-client.ts`、`pages/content/src/services/automation.service.ts`、`pages/content/src/render_prescript/src/provenance/aistudioTurnGate.ts` 与 `aistudioAppsTurnGate.ts`：新增 `resolveMetaToolName()` / `isLocalMetaTool()`，在客户端识别 `webcodex.tool_lookup` 等误加前缀的元工具调用同时避免劫持服务器实际声明的同名工具；暴露 `__mcpAvailableToolNames`，在 `enabledTools.size === 0`（Disable All）时同时阻断元工具的自动执行与自动回传，并允许开启 `autoExecute` 时无需额外开启 `autoDiscovery` 即可自动执行元工具。
  - `pages/content/src/render_prescript/src/renderer/components.ts`、`functionBlock.ts` 与 `aistudioTurnGate.ts`：手动点击执行按钮时标记 `data-mcp-manual-executed="1"`、派发 `mcp:cancel-auto-execute` 取消已排队的 `scheduledAutoExecTimers` 定时器，并在 AI Studio 通过 `registerAistudioInvocation(..., 'manual')` 接管 `autoClaims`，防止手动运行后又被排队自动执行或 DOM 重挂载触发第二次调用。
- **WebCodex / RTK 提示词硬化（含复核修复）与回归测试：**
  - `pages/content/src/components/sidebar/Instructions/webcodexInstructions.ts`、`instructionGeneratorCompact.ts`、`rtkInstructions.ts` 与 `website_specific_instruction/gemini.ts`：在 Full、Compact 与 Reminder 三处统一引导「较长或含嵌套引号的读取/解析/编辑脚本优先用已启用的 `run_script`」；调用 `run_shell` 使用 `<<'EOF'` 时要求同次调用显式传 `shell: "bash"`，默认 PowerShell 终端省略 `shell` 并使用多行 here-string 管道传给 `python -`（移除按原样会报语法错误的单行示例）；恢复编辑后同次调用回读验证要求；`rtkInstructions.ts` 明确禁止用 `rtk` / `rtk err` 包裹 `pnpm build` 等耗时多包构建。
  - `pages/content/src/core/metaTools.test.ts`、`instructionGeneratorCompact.test.ts`、`scripts/dom-tests/gemini.test.ts` 与 `scripts/dom-tests/aistudio.test.ts`：补充前缀元工具、提示词组合与深色容器、手动 Run 抢占、Disable All 门控的单元测试与无头 Chrome DOM 回归测试。

### v0.2.3（2026-11-30）

- **多工具合批等待、防抢跑串行提交与多结果折叠展示：**
  - `pages/content/src/render_prescript/src/observer/mutationObserver.ts`：在 `renderFunctionCall()` 返回 `true` 后回读 `element.getAttribute('data-block-id')` 传入 `monitorNode()`，确保同代码块后续 `-s1`/`-s2` 分段卡片共享同一 `baseId` 的流式监听状态。
  - `pages/content/src/render_prescript/src/renderer/functionBlock.ts`：通过 `scheduledAutoExecBlocks` 与 `window.__mcpAutoExecScheduled` 覆盖 `autoExecuteDelay + 500` ms 的定时器空窗期，并在 `cleanupBlock()`、`clearBlockCache()` 与 `performanceCleanup` 时清理。
  - `pages/content/src/services/automation.service.ts` 与 `pages/content/src/plugins/adapters/gemini.adapter.ts`：新增 `submitBatchGeneration` 世代抢占、`activeSubmitPromise` 串行提交锁、`isGenerating()` 延迟与 `activeToolWork`（`running || pending || scheduled || inserting`）不受 60 秒被动 UI 超时旁路的硬门控；`GeminiAdapter.submitForm()` 在等待循环每次迭代校验 `canProceed()` 避免双双退出。
  - `pages/content/src/render_prescript/src/renderer/functionResult.ts`：对单条消息内多个 `<function_result>` 标签按回传顺序分段渲染并附带 `.call-id` 标签，展开卡片可完整查看全部工具输出。
- **全链路草稿保护：**
  - `pages/content/src/plugins/plugin-types.ts`、`pages/content/src/plugins/adapters/gemini.adapter.ts` 与 `pages/content/src/services/automation.service.ts`：新增 `ComposerSnapshot`、`captureComposerSnapshot()`、`getComposerChange()` 与一次性 `onFlushSnapshot`，在结果到达时捕获 `submitBatchComposerSnapshot`（且仅在 `autoSubmit` 开启时捕获并在 `finally` 清理孤立快照），并在 Stop 等待期、芯片 `flushBeforeSubmit` 的 300ms 稳定窗口及首轮 ID 迁移期间持续校验；检测到用户编辑后通过 `abortedEditedComposer` 锁定当前输入框，直至用户手动发送或清空草稿。
- **跨会话隔离、SPA 导航归因与首轮正式 ID 迁移：**
  - `pages/content/src/render_prescript/src/provenance/spaNavigation.ts` 与 `conversationRoute.ts`：跟踪 `history.pushState`/`replaceState`、`currententrychange`、Navigation API `traverse` 及 `onClickCapture` 宏观任务兜底，精准区分真实用户会话切换（含 `event.stopPropagation()`、可信点击微任务检查点、`A → B → A` `pushState` 往返、标题含 `Options`/`Settings` 的行内主按钮）与非导航操作（侧栏展开/收起开关、行内 `More options`/`Options`/`Actions menu` 菜单、被取消的链接、`target="_blank"` 链接与平台首轮正式 ID 分配）。
  - `pages/content/src/render_prescript/src/provenance/geminiTurnGate.ts`、`aistudioTurnGate.ts`、`aistudioAppsTurnGate.ts`、`chatgptTurnGate.ts` 及 `aistudio-apps.ts`、`chatgpt.adapter.ts`、`components.ts`、`functionHistory.ts`、`input-chips.ts`：在调用 `mcpClient.callTool()` 前即刻锁定 `executionOriginHref` 与 `executionSessionId`（`sessionGeneration`），跨会话/跨模式切换（含 Gemini、AI Studio Playground ↔ Apps、ChatGPT）时跳过自动交付、不写错历史记录并清理过期 `tool-result` 芯片；`aistudioAppsTurnGate.ts` 通过完整规范化提示变体匹配（支持 `<br>` 换行、字面 `<system>` 与折叠提醒卡片）保留本轮提示气泡并拒绝双向长度前缀误匹配。
- **单测与无头 Chrome DOM 回归覆盖：**
  - `package.json`、`pages/content/src/render_prescript/src/provenance/spaNavigation.test.ts`、`scripts/dom-tests/*`：新增 `spaNavigation.test.ts`（总单测 50 → 63）、新增 `gemini-navigation.test.ts`（2 项）与 `chatgpt.test.ts`（10 项）、扩展 `gemini.test.ts`（至 30 项）、`aistudio-apps.test.ts`（至 15 项）、`aistudio.test.ts`（至 12 项）与 `run.mjs`（代理 `history.pushState`/`replaceState` 与 `120000ms` 单套件超时），DOM 回归总计 69/69 通过。

### v0.2.2（2026-11-28）

- **未知/幻觉工具名本地快速拦截与错误原文保留：**
  - `pages/content/src/core/metaTools.ts` 与 `pages/content/src/core/mcp-client.ts`：新增 `buildUnknownToolError()` 并在 `McpClient.callTool()` 进入代理调用前做本地预检；命中不在当前已加载列表中的工具名（跳过元工具、`browser_*` 虚拟工具及空目录）时立即抛出自愈提示，列出同前缀可用工具（超 12 个时提示 `tool_lookup`），并在识别到编辑类工具名时结合 `resolveWebCodexFileTools()` 指向可用的 `run_shell` / `edit_project_files`，同时明确禁止模型停下要求用户刷新 `tools/list`。
  - `pages/content/src/render_prescript/src/renderer/components.ts` 与 `functionHistory.ts`：将 `Unknown tool` 纳入 `isStructuredToolError` 正则，保留本地拦截原文，避免被改写为断连或超时提示。
  - `pages/content/src/core/metaTools.test.ts` 与 `scripts/dom-tests/gemini.test.ts`：新增 3 组 `buildUnknownToolError` 单测与 Gemini 卡片 `Unknown tool` 原文保留 DOM 回归断言。
- **WebCodex 首轮引导扩展为 `WEBCODEX RULES`：**
  - `pages/content/src/components/sidebar/Instructions/webcodexInstructions.ts` 与 `instructionGeneratorCompact.ts`：`resolveWebCodexFileTools()` 扩展解析 `search_project_texts` 与 `read_files`（按实际暴露工具按需拼装，不提及未启用工具）；`buildWebCodexFileEditGuidance()` 标题升级为 `WEBCODEX RULES`，补入 `search_project_texts`（`path` 放进 `queries[]` 内、省略多余 `context_before`/`context_after`）与 `read_files`（合并区间、`start_line`+`limit` 而非 `end_line`、避免重复读取）规则；`generateInstructionReminder()` 改为按 `wcFiles?.editProjectFiles` 判空。
  - `pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts`：更新断言并新增局部禁用工具（无 `edit_project_files` / 仅 `search_project_texts` / 仅 `read_files` / 非 WebCodex 服务隔离）单测（总单测 46 -> 50）。
- **跨平台 WebCodex 启动脚本与双语指南精简：**
  - 新增 `scripts/webcodex/start-mcp-webcodex.mjs`，统一封装 Windows / macOS 的 `webcodex-server` / `webcodex-runner` 探测、配置生成、Proxy 启动及无界面开机自启（Windows 计划任务 / macOS `launchd`）；同步精简 [WEBCODEX_WINDOWS.md](WEBCODEX_WINDOWS.md)、[WEBCODEX_MACOS.md](WEBCODEX_MACOS.md) 及对应英文版与 [README.md](README.md) 入口说明。

### v0.2.1（2026-11-28）

- **WebCodex `v0.5.1` 与跨平台 RTK `run_shell` 规则增强：**
  - `pages/content/src/components/sidebar/Instructions/rtkInstructions.ts`：`resolveWebCodexRtkTools` 支持以 `run_shell` 与（无前缀时）`list_projects + edit_project_files` 识别 WebCodex 服务端；`buildRtkInstructions` 改为优先为 `run_shell` 生成 `rtk` 规则，仅在禁用 `run_shell` 时回退到 `run_process`；明确列出 `rtk git`、`rtk rg`、`rtk find "*" <dir>`、`rtk tsc`/`pytest`/`cargo`/`docker`，自定义 `pnpm`/`npm` 脚本改用 `rtk test <cmd>` / `rtk err <cmd>` 避免走 `rtk fallback`；规避 Windows `rtk tree`/`ls`/`grep` 兼容性问题，同时保留 macOS/Linux 的 `rtk ls` 并严禁包裹写文件、`python -c`、重定向或管道；取消 `run_shell` 下强制前置 `work_on_project` 的提示，减少首轮多余调用。
  - `pages/content/src/components/sidebar/Instructions/webcodexInstructions.ts` 与 `instructionGeneratorCompact.ts`：`resolveWebCodexFileTools` 与 `isWebCodexGroup` 兼容无 `work_on_project` 的 `v0.5.1` `cli` 无前缀服务；`generateInstructionReminder` 同步优先使用 `run_shell` 的 `rtk` 提示；`DISCOVERY` 收紧为禁止对已直出核心工具重复调用 `get_tool_schema`（除非调用失败）。
  - `packages/shared/lib/i18n/locales/zh-CN.ts`：更新 `instructions.useRtkDesc`，说明支持 `run_shell` 或 `run_process`。
  - `pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts`：新增 4 组单测（42 -> 46），覆盖 `v0.5.1` `cli` 9 工具面、`v0.5.0` 回退、无前缀识别与非 WebCodex `run_shell` 隔离。
- **安装、Windows `v0.5.1` 与 RTK 文档完善：**
  - 拆分 [BUILD_FROM_SOURCE.md](BUILD_FROM_SOURCE.md) / [BUILD_FROM_SOURCE.en.md](BUILD_FROM_SOURCE.en.md) 与 [RTK_GUIDE.md](RTK_GUIDE.md) / [RTK_GUIDE.en.md](RTK_GUIDE.en.md)，在 [README.md](README.md) / [README.en.md](README.en.md) 主推 Release `.zip` 预构建包（说明解压根目录即含 `manifest.json`、无 `dist/` 目录）并补充三自动选项 `> [!TIP]` 提示。
  - 更新 [WEBCODEX_WINDOWS.md](WEBCODEX_WINDOWS.md) / [WEBCODEX_WINDOWS.en.md](WEBCODEX_WINDOWS.en.md)（PowerShell 脚本自动从 `desktop-state.json` 读取 `runtime.server_url`）与 [WEBCODEX_MACOS.md](WEBCODEX_MACOS.md) / [WEBCODEX_MACOS.en.md](WEBCODEX_MACOS.en.md)（补充 GUI 启动时的 `~/.zshenv` `PATH` 导出说明）。

### v0.2.0（2026-11-27）

- **macOS `Cmd+Enter` 键盘路径与轮次归属门控兼容：**
  - `pages/content/src/services/input-chips.ts`：`isChipSubmitEnter` 与 `onKeydown` 新增 `metaKey`（`Cmd+Enter`）支持，同时保持 Windows 下的 `Ctrl+Enter` 与普通 `Enter` 路径不变。
  - `pages/content/src/render_prescript/src/provenance/aistudioTurnGate.ts`：`onKeyDown` 接受单修饰键 `ctrlKey || metaKey`（并排除双修饰键同时按下）。
  - `pages/content/src/render_prescript/src/provenance/aistudioAppsTurnGate.ts`：`onWindowKeydown` 校验单修饰键 `hasPrimaryModifier = (e.ctrlKey && !e.metaKey) || (e.metaKey && !e.ctrlKey)`。
  - `pages/content/src/plugins/adapters/aistudio-apps.ts`：超时回退的合成键盘事件改为按 `isMac` 分发（`ctrlKey: !isMac, metaKey: isMac`）。
  - `scripts/dom-tests/aistudio.test.ts` 与 `scripts/dom-tests/aistudio-apps.test.ts`：补充 `Cmd+Enter` 轮次门控与超时回退派发用例。
- **macOS CI 与自动化构建发布：**
  - 新增 `.github/workflows/release-zip.yml`，在 `macos-latest` 上按 `pnpm build` -> `pnpm type-check` -> `pnpm test:unit` -> `pnpm test:dom` 顺序验证（保证干净检出时先生成 `@extension/i18n/lib/i18n.js`），并在推送 `v*` tag 时自动创建 Release 并上传 `mcp-superassistant-g-${LABEL}-chrome.zip`。
  - `.nvmrc` 设为 `22` 并将根 `package.json` `engines.node` 提升至 `>=22.13.0`（适配 `eslint-visitor-keys@5.0.1`）。
- **WebCodex 双语 OS 独立指南拆分：**
  - 新增 `WEBCODEX_MACOS.md`（内置顶部一键 `~/start-mcp-webcodex.sh` 启动脚本）与 `WEBCODEX_WINDOWS.md`，并在 `README.md` 保留通用说明与文档链接（Windows 保持 `v0.5.0`，macOS 保持 `v0.5.1`）。

### v0.1.9（2026-11-27）

- **修复 `Remind` 合并提示词误判为空白“工具结果”与 `<hr>` 分割失效（`functionResult.ts`、`functionResultObserver.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 根因：`generateInstructionReminder()` 正文包含说明文字 `then STOP for <function_result>`，但既不带 `<system>` 也不带闭合标签 `</function_result>`。`renderFunctionResult()` 此前先以松散的 `content.includes('<function_result')` 命中并截取出空串，吞掉用户提问且渲染出无法展开的空白“工具结果”卡片；此外宿主 Markdown 渲染器会把 `\n\n---\n` 转成 `<hr>`，导致 `textContent` 中不存在 `---` 而无法分离用户正文。
  - 修复：在 `functionResult.ts` 与 `functionResultObserver.ts` 中显式识别 `[MCP SuperAssistant reminder]`，复用现有国际化键 `chips.mcpReminder` 渲染为可展开的 **MCP提醒 / MCP Reminder** 卡片；当 `textContent` 无 `---` 时直接按指令/提醒起始标记（`splitIdx = sep >= 0 ? sep : sysIdx`）切分以保留用户提问；同时要求 `<function_result\b[^>]*>([\s\S]*?)<\/function_result>` 成对出现才按工具结果折叠，并在 `scripts/dom-tests/gemini.test.ts` 新增覆盖 `---`、`<hr>` 与未闭合提及场景的回归用例。
- **修复 AI Studio Build / Apps 首页 MCP 按钮位置与工作区气泡折叠（`aistudio-apps.ts`、`aistudio.adapter.ts`、`config.ts`、`scripts/dom-tests/aistudio-apps.test.ts`）。**
  - 修复：在 `aistudio-apps.ts` 新增仅于 `isAistudioAppsRoute()` 生效的 `findAistudioAppsButtonInsertionPoint()`，定位 `ms-applet-generator-form .actions-container` 并插在 `:scope > ms-add-media-menu` 之后、`span.spacer` 之前且垂直居中对齐，避免回退到外层纵向 `.prompt-input-wrapper`；在 `config.ts` 为 `aistudio` 的 `function_result_selector` 追加 `'ms-code-assistant-chat .bubble.user'`；并在 `scripts/dom-tests/aistudio-apps.test.ts` 补充对应回归用例。
- **在 Gemini `Remind` 中补充 `python -c` 引导（`instructionGeneratorCompact.ts`、`instructionGeneratorCompact.test.ts`）。**
  - 改进：`generateInstructionReminder()` 在检测到 Gemini 宿主时将编辑后备引导细化为 `short python -c script`，保持 `< 750` 字符预算并更新单元测试覆盖非 Gemini 与 Gemini 两种输出。

### v0.1.8（2026-11-27）

- **修复多调用 JSONL 代码块中后续卡片卡死在 `.function-loading`（`functionBlock.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 根因：`renderFunctionCall()` 的早退跳过条件仅检查第 0 张卡（`.function-block[data-block-id="${blockId}"]`）是否带有 `.function-complete` 以及整体 `functionInfo.isComplete`。在多调用 JSONL 块中，第 1 个调用先闭合时第 0 张卡即获得 `.function-complete`；随后第 2 个调用分段渲染为 `${blockId}-s1` 且初始处于 `.function-loading`，当第 2 个调用最终参数与 `function_call_end` 到达、`functionInfo.isComplete` 变为 `true` 时，早退分支误判整块已完成并 `return false`，导致第 2 张卡永久冻结在加载态、没有运行按钮且无法自动执行，同时拖住 `automationService` 自动提交最长 60 秒并漏传该卡结果。
  - 修复：在 `renderFunctionCall()` 早退前增加同 block 加载卡与分段数量检查（`!hasLoadingCard && renderedCardCount >= expectedCardCount`，基于 `${blockId}` 与 `${blockId}-s*` 以及 `splitJSONFunctionSegments()`），确保仍有子卡片加载中或尚未渲染全部分段时绝不跳过收尾渲染，并在 `scripts/dom-tests/gemini.test.ts` 新增回归用例。
- **保留结构化 MCP 400 / JSON-RPC 错误原文与输入 Schema（`components.ts`、`functionHistory.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 根因：`components.ts` 与 `functionHistory.ts` 的异常捕获分支此前仅用宽松的 `.includes('timeout')` / `.includes('connection')` 匹配错误字符串，会把服务端返回中带有 `timeout_secs`（如 `search_project_texts` 的 `Expected input_schema`）或 `connection` 字段说明的 `MCP error 400` / JSON-RPC `-32602` 错误改写成 `Request timed out. Please try again.`，掩盖真实参数要求。
  - 修复：新增 `isStructuredToolError` 判断（匹配 `/MCP error \d{3}|"jsonrpc"|Expected input_schema|invalid arguments/i`），对结构化工具报错直接保留原始错误消息与 Schema，仅对普通超时/断连错误走友好提示映射，并在 `scripts/dom-tests/gemini.test.ts` 补充 DOM 回归测试。
- **Compact 签名透出对象/对象数组内部必填键，并引导 Gemini 使用 `python -c`（`instructionGeneratorCompact.ts`、`website_specific_instruction/gemini.ts`、`instructionGeneratorCompact.test.ts`）。**
  - 改进：在 `formatCompactTypeHint()` 中新增 `formatObjectRequiredHint()`，对 `object` 及 `items.type === 'object'` 的数组读取内部 `required` 键名（剔除 `_wc`，最多展示 3 个并用 `…` 截断），输出诸如 `queries: {pattern}[]`、`items: {path}[]` 与 `{path, content}` 的紧致提示；同时在 `geminiCompactInstructions` 中补充“复杂脚本优先用 `python -c`，减少 `$` 与管道繁杂的 PowerShell 单行命令”引导，并将 `instructionGeneratorCompact.ts` 的其余自然语言进一步收紧，确保 Gemini 下 17 个 WebCodex 工具精简提示仍低于 2,400 字符预算（已在 `instructionGeneratorCompact.test.ts` 覆盖）。

### v0.1.7（2026-11-27）

- **修复 Gemini 多结果芯片导致输入区错位/光标消失，以及芯片栏单行横向滚动（`gemini.adapter.ts`、`input-chips.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 根因：`GeminiAdapter.getChipAnchors()` 此前直接返回 `resolveComposerRoot(input)`，实际匹配到 Gemini 的内部 CSS Grid / 横向 Flex 容器 `.text-input-field`。把 `#mcp-input-chips-host` 直接 `prepend` 到 `.text-input-field` 内部后，芯片栏占用了与 `.ql-editor` 同行的横向轨道，导致前 2 个芯片将光标右推，第 3 个起将 `.ql-editor` 挤压至 0 宽。
  - 修复：在 `gemini.adapter.ts` 中新增 `resolveChipContainer(input)`（保留 `resolveComposerRoot()` 继续用于发送/停止控件判定），跳过 `.text-input-field`、网格容器与横向 Flex 行，在主聊天区域边界内向上解析到最近的纵向容器（`block` / `flow-root` / `flex-direction: column`）挂载 `#mcp-input-chips-host`；同时在 `input-chips.ts` 的 `CHIP_STYLES` 中改为单行横向滚动（`flex-wrap: nowrap; overflow-x: auto; overflow-y: hidden;`，`.chip { flex-shrink: 0; max-width: 210px; }`），并在 `:host` 补充 `grid-column: 1 / -1;` 防护。
  - 回归测试：在 `scripts/dom-tests/gemini.test.ts` 新增无头 Chrome DOM 用例，复现 `.input-area-container` → `.input-area (flex column)` → `.text-input-field (grid: auto 1fr auto)` → `.ql-editor` 结构，断言挂载目标为 `.input-area` 且连续插入 3 个 `tool-result` 后编辑器的 `left`/`width`/`height` 均保持不变。
- **在精简指令（Compact）中补充条件必选参数签名（`instructionGeneratorCompact.ts`、`instructionGeneratorCompact.test.ts`）。**
  - 根因：`formatCompactParamSignature()` 此前只读取顶层 `required` 数组，导致输出 `work_on_project(instruction)`，模型漏传运行期必填的 `project` / `client_id+path` / `session_id` 来源参数并触发 HTTP 400（`-32602`）。
  - 修复：新增 `extractConditionalSelector()`，在精简签名中展示 `oneOf`/`anyOf` 条件必选分支以及 WebCodex 互斥的 `project | client_id+path | session_id` 选择器，并在 `instructionGeneratorCompact.test.ts` 补充单元测试。

### v0.1.6（2026-11-27）

- **共享、零 Suspense 的界面 i18n 引擎（`packages/shared/lib/i18n/*`、`packages/shared/index.mts`、`packages/shared/tests/i18n.test.ts`）。**
  - 新增编译期键值校验的独立 i18n 模块（`types.ts`、`locales/en.ts`、`locales/zh-CN.ts`、`core.ts`、`react.ts`、`dom.ts`），通过 `chrome.storage.local`（`mcp-ui-language`）与受保护的 `chrome.storage.onChanged` 实现跨上下文同步，支持按 BCP-47 优先级解析 `'auto'` 语言、React 19 `useSyncExternalStore` hook（`useI18n()`）以及面向原生 DOM 工具卡片的实时属性同步（`setI18nText`、`setI18nAttr`、`bindI18nDomSync`）。
  - 在 `packages/shared/tests/i18n.test.ts` 新增单元测试（已接入 `package.json` `test:unit`），校验 `en`/`zh-CN` 键名与占位符一致、中英文混排无多余空格、语言解析以及快照引用稳定性。
- **全量界面本地化与中文排版优化（`Settings.tsx`、`Sidebar.tsx`、`ServerStatus.tsx`、`SetupHelp.tsx`、`AvailableTools.tsx`、`InstructionManager.tsx`、`ConsentBanner.tsx`、`mcpPopover.tsx`、`TabPicker.tsx`、`TabPickerPanel.tsx`、`components.ts`、`functionBlock.ts`、`functionResult.ts`、`functionHistory.ts`、`input-chips.ts`、`sidebar.css`、`pages/options/src/*`）。**
  - 完成侧栏、悬浮菜单、标签页选择器、原生工具卡片、输入芯片以及选项页/授权页的全部界面文案接入，同时保持发给大模型的工具指令生成器、聊天注入文本、宿主页按钮匹配规则和 DOM 测试选择器不变。
  - 在 `sidebar.css` 为 `select`/`option`/`label`/`textarea` 补充中文无衬线字体回退栈，在 `InstructionManager.tsx` 优化 RTK 开关卡片标题与说明的堆叠排版，并同步展开菜单的 Insert/Attach 悬停提示。

### v0.1.5（2026-11-27）

- **Google AI Studio Build / Apps 适配与独立轮次门禁（`aistudio-apps.ts`、`aistudioAppsTurnGate.ts`、`aistudio.adapter.ts`、`aistudioTurnGate.ts`、`plugin-types.ts`、`input-chips.ts`、`index.ts`、`functionBlock.ts`、`components.ts`）。**
  - 新增路由隔离的辅助模块 `aistudio-apps.ts`，同时支持 `/app/apps` 初始生成页输入框（`ms-applet-generator-form` `contenteditable="plaintext-only"`）与 `/apps/<id>` 左侧对话栏（`ms-code-assistant-chat` `<textarea class="cdk-textarea-autosize">`），准确排除右侧竞争的 Monaco 代码编辑器（`.monaco-editor textarea.inputarea`），在提交前等待停止按钮消失，并兼容 `Ctrl+Enter` 与禁用按钮等待状态。
  - 新增 `aistudioAppsTurnGate.ts`，将 `/app/apps` 与 `/apps/*` 与 Playground（`aistudioTurnGate.ts`）彻底隔离：在 `Ctrl+Enter`（忽略 IME 组字）、发送点击和扩展自动发送时武装门禁，支持 `/app/apps` → `/apps/<id>` 首次发送跳转与查询参数变化保持武装状态，刷新或切换应用时阻止历史重放，遵守 `window.__mcpToolEnablement`，并通过 `claimAistudioAppsAutoExecution()` 按轮次去重自动执行。
- **无头 Chrome DOM 回归测试集（`scripts/dom-tests/aistudio-apps.test.ts`、`scripts/dom-tests/run.mjs`）。**
  - 新增 10 条集成测试用例，覆盖落地页与双栏工作区 DOM（含竞争 Monaco `<textarea>`）、历史重放拦截、手动 Run `skipAutoDelivery`、生成中等待停止、草稿编辑或跳转取消、多轮连续执行、跨应用重复调用工具以及 `Disable All` / 单工具禁用规则。

### v0.1.4（2026-11-26）

- **保留 `run_shell` 调用中的正则与换行转义（`jsonFunctionParser.ts`、`webcodexInstructions.ts`）。**
  - 根因：当 `parameter` JSONL 行因包含非 JSON 正则转义（如 `\s`、`\d`）导致 `JSON.parse()` 失败并回退到 `extractJSONParameters()` 正则提取时，链式替换先于 `\\\\` 处理了 `\\n`，把字面量 `\r?\n` 破坏为 `\` 加真换行；同时模型在内联正则脚本中也常因 shell/JSON 三重转义失败。
  - 修复：新增单遍解析的 `unescapePartialJsonString()`，保留非 JSON 正则转义（`\s`、`\d` 等）并仅将 `\\n` 严格还原为 `\n`；同时更新 `buildWebCodexFileEditGuidance()`，引导模型在 `run_shell` 中改用单引号 heredoc（`<<'EOF'` / `@'...'@`）和字面量 `replace`/`split`/`join`。
- **防止 Gemini 历史工具调用重放并持久化失败调用记录（`geminiTurnGate.ts`、`functionBlock.ts`、`index.ts`、`gemini.adapter.ts`、`components.ts`）。**
  - 根因：与 AI Studio（`aistudioTurnGate.ts`）不同，Gemini 仅依赖按 URL 分桶的 `localStorage` 历史记录，且 `components.ts` 仅在成功时调用 `storeExecutedFunction()`。重新加载历史 Gemini 会话时，先前失败/超时或被逐出缓存的卡片可能被误自动执行并把结果发回对话；此外，扩展重载后尚未刷新的旧标签页中的孤立脚本仍可能跑本地元工具并向对话返回 `ERROR: Extension context is invalid`，不带停止按钮的 Angular hydration 也容易被误判为流式输出。
  - 修复：新增 `geminiTurnGate.ts`（`initializeGeminiTurnGate`、`notifyGeminiSubmission`、`observeGeminiBlock`、`canGeminiAutoExecute`），要求 `armed || hasVisibleGeminiStopControl()` 才将未闭合块视为实时流式输出，确保既有/延迟水合/历史轮次卡片保持手动 **Run**，而武装发送（含 `/app` → `/app/<id>` 首轮跳转）及实时重生成正常自动执行；在 `functionBlock.ts` 新增 `isExtensionContextAlive()`、在 `components.ts` 增加 `skipAutoDelivery` 与 `isExtensionContextInvalidError()` 防护；并在 `storeExecutedFunction()` 中记录失败的 `mcpClient.callTool()` 调用（跳过前置 `!isReady()` 与 context-invalid 退出）。
- **单测与 DOM 回归覆盖（`jsonFunctionParser.test.ts`、`instructionGeneratorCompact.test.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 新增 `unescapePartialJsonString()` 与回退提取单元测试，校验加入 heredoc 提示后精简指令仍控制在 `< 2,400` 字符以内，并在 Gemini DOM 测试集中覆盖历史重放拦截与失败记录持久化。
- **在精简指令（Compact）中直出核心工具必填参数签名（`instructionGeneratorCompact.ts`）。**
  - 新增 `formatCompactParamSignature()`，为核心工具拼接简洁的必填参数签名（如 `()` 或 `(project, command)`，自动剥离内部 `_wc` 键并标注 `object[]`、`int`、`bool` 等非字符串类型），并更新 `DISCOVERY` 引导模型首轮直接调用核心工具，省去不必要的 `get_tool_schema` 往返。

### v0.1.3（2026-11-26）

- **分层精简 MCP 指令、移除 Gemini 冲突示例与长对话 `Remind`（`instructionGeneratorCompact.ts`、`instructionPipeline.ts`、`website_specific_instruction/gemini.ts`、`webcodexInstructions.ts`、`rtkInstructions.ts`）。**
  - 新增 `partitionToolsForCompactIndex()`，内联 5 个高频 WebCodex 核心工具（`list_projects`、`work_on_project`、`search_project_texts`、`read_files`、`run_shell`），将低频工具折叠为按前缀分组的清单供 `tool_lookup` / `get_tool_schema` 按需查询；收紧 `oneLiner()`（58 字符按词边界截断）和协议措辞，使 Gemini 下 17 个 WebCodex 工具的提示控制在 2,400 字符以内。
  - 在 Compact 模式下使用极简 `geminiCompactInstructions`（单行禁用 Python/`tool_code` 提示），避开旧版 5 条列表与 `json` 代码块示例冲突，同时完整保留 Full 模式兼容性。
  - 新增低于 750 字符的 `generateInstructionReminder()` 用于对话中段轻量级规则提醒。
- **按需元工具精简响应与禁用工具过滤（`metaTools.ts`）。**
  - 新增 `compactInputSchema()` 剥离内部传输键（如 `_wc`）、截断冗长参数说明并将 `get_tool_schema` 序列化为单行 JSON。
  - 更新 `runMetaTool()` 以结合 `enabledTools` 过滤结果，不再把已禁用工具暴露给 `tool_lookup` 或 `get_tool_schema`，并在 `tool_lookup` 中支持空串、`*`、`all` 及多词检索。
- **悬浮菜单精简为 5 个按钮并加入 `Remind`（`mcpPopover.tsx`）。**
  - 将较少使用的 `Tabs` 按钮替换为 `Remind`（通过 `generateInstructionReminder()` 插入 `MCP Reminder` 芯片），保留 `Hide Sidebar` / `Show Sidebar` 及其状态同步（`Insert` / `Remind` / `Attach` / `Hide Sidebar` / `Configure`）。
- **单测与 DOM 回归覆盖（`instructionGeneratorCompact.test.ts`、`metaTools.test.ts`、`scripts/dom-tests/gemini.test.ts`、`pnpm test:unit`）。**
  - 新增精简分组、Gemini 字符预算、`Remind` 输出与元工具 schema 过滤压缩单测，以及 Gemini DOM 下 `MCP Reminder` 芯片插入与发送用例。

### v0.1.2（2026-11-26）

- **修复 Gemini 工具结果展开到输入框后，在模型收尾或 Quill 重排空白时偶发卡住不自动发送（`gemini.adapter.ts`）。**
  - 根因 1：`GeminiAdapter.submitForm()` 先将芯片刷新进 `.ql-editor`，随后若检测到 `findVisibleStopControl(root)` 仍可见（例如第 1 个调用已完成但模型仍在流式输出后续段落或调用）便直接 `abortSubmit`，等待完成后不会重新发送。
  - 根因 2：`getComposerChange()` 使用严格的 `readDraft(snapshot.input) !== snapshot.draft` 对比，Quill 在 `insertText` 后自动规范化段落空白容易被误判为 `draft text changed` 并中止发送。
  - 修复：刷新芯片前若可见 Stop 按钮则有界轮询等待其清除（`STOP_CLEAR_TIMEOUT_MS = 15000`，每 `120ms` 校验 `canProceed()`、URL、编辑器连接与规范化草稿）；刷新后循环在截止时间内容忍瞬时 Stop 状态；在 `getComposerChange()` 中对草稿做空白归一化，并在 `SEND_HINT_RE` 中补充 `发送提示` / `提交`。
- **修复截断或异常的流式工具卡片一直转圈（`streamObserver.ts`、`stalledStreamHandler.ts`）。**
  - 根因 1：`createStalledIndicator()` 移除了 `function-loading` 类但未移除 `.spinner` DOM 节点，导致卡片切换为 `function-stalled` 后仍在转圈。
  - 根因 2：`monitorNode()` 的断流检测仅查询 `.function-block[data-block-id="${blockId}"]`，当多工具调用第 0 段已完成而后续分段 `${blockId}-s1` / `-s2` 中断时会漏检。
  - 修复：断流时匹配 `${blockId}` 及 `${blockId}-s*` 所有仍在加载中的卡片并逐一派发 `stream-abruptly-ended`；在 `createStalledIndicator()` 内清理 `.spinner` 节点。
- **无头 Chrome DOM 回归测试集（`scripts/dom-tests/`、`pnpm test:dom`）。**
  - 新增基于真实扩展模块打包运行的浏览器 DOM 集成测试，覆盖 AI Studio、Gemini 与断流场景（`aistudio.test.ts`、`gemini.test.ts`）。

### v0.1.1（2026-11-25）

- **AI Studio `Ctrl+Enter` 与 `Run` 按钮合并发送指令芯片（`input-chips.ts`、`aistudio.adapter.ts`、`aistudioTurnGate.ts`）。**
  - 通过 `window` 捕获阶段在 `isChipSubmitEnter(e, { allowCtrl: isAistudio })` 中拦截 `Ctrl+Enter`，确保芯片负载先于 AI Studio 自身发送处理器完成合并。
  - 遵守 AI Studio 默认的 `button.ctrl-enter-submits` 模式以保留普通 `Enter` 换行，并在 `insertTextToChatInput` 中避免合并芯片时出现四连换行（`\n\n\n\n`）；发送期间保持监听器挂载以吸收重复按键/点击。
- **修复 AI Studio 首轮工具卡片被共享 `/prompts/new_chat` 执行历史误拦截（`storage.ts`、`functionBlock.ts`、`aistudioTurnGate.ts`）。**
  - AI Studio 在首条模型回复完成后数秒才把 URL 从 `/prompts/new_chat` 跳转到具体会话地址；把首轮调用记录写入 `localStorage['mcp_url_based_function_history']` 会导致之后每次开新对话提问相同内容都被判为 `alreadyExec: true`。
  - 新增 `isAistudioNewChatUrl()` 在共享新对话路由跳过读写 URL 历史，并在 AI Studio 上改用轮次作用域的 `aistudioTurnGate` 溯源与 `claimAistudioAutomaticInvocation()`。
- **AI Studio 及时轮次绑定、鲁棒草稿校验与首轮自动发送 URL 迁移兼容（`aistudioTurnGate.ts`、`functionResult.ts`、`automation.service.ts`）。**
  - 新增即时 `MutationObserver`（`bindObserver`）与微任务/轮询刷新钩子，避免模型长思考超过 `BIND_TIMEOUT_MS` 导致漏绑。
  - 放宽 `draftMatchesTurn()` 对 Angular `#comment` 注释节点、空白折叠及 `<hr>` 的匹配容错，同时对历史与无关轮次保持严格拒绝。
  - 新增 `isSameAistudioConversation()` 并接入 `AutomationService`（`isComposerStillInserted`、`queueDeferredSubmit`、`isDeferredScopeValid`），使 `autoInsert` 与 `autoSubmit` 之间发生 `/prompts/new_chat` → `/prompts/<id>` 跳转时仍可正确发送结果一次。
- **AI Studio 发送按钮作用域收敛与 Angular 表单同步（`aistudio.adapter.ts`、`aistudioTurnGate.ts`、`automation.service.ts`）。**
  - 将 `submitChatInput()` 与 `isAistudioSendControlReady()` 收敛至对应输入容器内的 `findAistudioSendButton(chatInput)`，在 `Stop` 或 `aria-disabled="true"` 时平稳延后；通过原生 `HTMLTextAreaElement.prototype.value` setter 与 `InputEvent('input')` / `change` 确保 Angular 正确更新表单可提交状态。

## 许可证

**MCP SuperAssistant G**（完整衍生作品及 `custom` 分支上的全部新增与修改内容）采用 GNU 通用公共许可证 v3.0 或更高版本（`GPL-3.0-or-later`，完整文本见 [LICENSE](LICENSE)）发布，版权归 `andrewngcanton-gif` 所有（Copyright (c) 2026）。

上游基线（`main` 分支，提交 `30bb204`）衍生自 MIT 许可的 MCP SuperAssistant，原始许可证与版权声明完整保留在 [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT) 中。项目新增源码文件均标注 `Copyright (c) 2026 andrewngcanton-gif` 与 `SPDX-License-Identifier: GPL-3.0-or-later`。

## 仓库分支说明

默认分支为 `custom`。为保持仓库专注在 `main` 与 `custom` 两个分支，`custom` 移除了上游的 Dependabot 定时配置；`main` 分支保留了上游原始配置。两分支共享上游 v0.7.3 源码快照（原始上游提交号记录在快照提交信息中）。
