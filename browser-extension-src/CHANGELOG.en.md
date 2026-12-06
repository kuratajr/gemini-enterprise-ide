# Changelog

<p align="center">
  <a href="CHANGELOG.md">中文</a> &bull; <strong>English</strong>
</p>

<p align="center">
  <a href="README.en.md">Back to README</a> &bull; <a href="CUSTOMIZATIONS.en.md">Technical customizations &amp; changelog</a>
</p>

User-facing release history for **MCP SuperAssistant G**.

### v0.2.7 (2026-12-04)

- **Custom Instructions now persist in extension local storage across sites and reloads.** `customInstructions` and its enabled flag are now serialized through the background service worker into `chrome.storage.local` (`mcp_custom_instructions`), automatically migrating legacy page `localStorage` entries once on startup, cleaning up old page copies, and syncing live across open tabs (such as Gemini and AI Studio).
- **Added Custom Instructions Import / Export.** The sidebar **Instructions** card now includes **Import** and **Export** buttons to save a versioned JSON backup and import `.json`, `.txt`, or `.md` files even while Custom Instructions are disabled, with upfront file-size/format validation that preserves existing content on error.

### v0.2.6 (2026-12-03)

- **Open-source compliance and upstream cleanup.** The package now bundles the GPL-3.0 license, the upstream MIT notice, and the copyright and full license texts of every bundled runtime dependency, with a new **About & Open-Source Notices** card on the Options page. Upstream cover images were removed, the uninstall page URL is actively cleared, and the Google Analytics host permission is requested only when GA keys are configured at build time.

### v0.2.5 (2026-12-02)

- **Gemini repeated calls across turns and identical follow-ups no longer stall at "Run".** Reusing the same command and `call_id` across turns, sending repeated prompts (such as "Continue"), clicking **Redo**, or mounting a tool card before its user bubble all auto-execute and return the new round's result once while continuing to block historical replays and remounted old cards.
- **AI Studio Playground tool cards no longer occasionally stall at "Run".** When a tool card renders before its user-turn text finishes mounting, the extension resumes and executes it once after turn confirmation, and avoids running twice if you clicked **Run** manually while waiting.
- **Fixed duplicated Gemini expanded results and lingering abrupt-stream banners.** Expanding a Gemini history or newly sent **Tool result** card no longer shows the same output twice, and the orange `Stream ended abruptly` banner automatically clears once a paused long-command stream recovers and closes.

### v0.2.4 (2026-12-01)

- **Clearer cards on dark backgrounds.** Function-call, result, and system-prompt cards now follow the actual background lightness of their container instead of guessing from page-wide classes, fixing low-contrast text on dark surfaces such as Gemini custom themes.
- **More reliable meta-tool handling, manual Run, and Disable All.** Prefixed meta-tool calls (such as `webcodex.tool_lookup`) now work reliably; clicking **Run** manually while auto-execute is queued cancels the pending timer so it never runs twice; disabling all tools also blocks meta-tool auto-execution and auto-delivery.
- **Safer WebCodex and RTK prompts.** Both initial instructions and mid-chat reminders now prefer `run_script` for longer or quote-heavy scripts, distinguish Bash vs. Windows default PowerShell multiline syntax for `run_shell`, keep same-call edit verification, and avoid wrapping slow builds like `pnpm build` in RTK.

### v0.2.3 (2026-11-30)

- **Reliable multi-tool batching without premature auto-submit.** Fixed multi-call turns submitting after the first result and stranding slower sibling results in the composer; auto-submit now waits across model generation, auto-execute scheduling delays, chip expansion, and long-running (>60s) active tools before sending a single combined reply whose **Tool result** card expands to show every output in order.
- **Accurate session-switch cancellation vs. first-turn ID assignment.** Switching to another chat (including in-page `A → B → A` round trips and AI Studio Playground ↔ Apps transitions) while a tool is running or queued immediately cancels delivery and prunes stale result chips so results never leak across conversations, while preserving normal delivery when a new chat receives its formal ID or when you merely toggle the sidebar or open a row menu.
- **End-to-end draft protection while results are pending.** Editing a draft in the composer—whether while waiting for `Stop` to clear, during the 300ms chip-flush settle window, or across first-turn formal ID assignment—immediately aborts automatic submission and holds the composer for manual send.

### v0.2.2 (2026-11-28)

- **Added local pre-flight guard and self-correction for unknown tool names.** When a model hallucinates or calls a tool name missing from the live catalog, the extension immediately returns the available tool list and steers it to a valid tool locally—preserving the error verbatim instead of showing connection-lost or timeout messages, and keeping multi-turn automation running without asking to refresh the tool list.
- **Expanded initial WebCodex guidance for code search and file reading.** Added usage rules for `search_project_texts` argument placement and batched `read_files` range reads (generated only for tools actually enabled), reducing first-turn validation errors, redundant reads, and token usage.
- **Added a unified cross-platform WebCodex launcher and streamlined OS guides.** Introduced a shared Node launcher for Windows and macOS covering config discovery, local proxy startup, and optional headless auto-start at login, while simplifying both [WEBCODEX_WINDOWS.en.md](WEBCODEX_WINDOWS.en.md) and [WEBCODEX_MACOS.en.md](WEBCODEX_MACOS.en.md).

### v0.2.1 (2026-11-28)

- **Full WebCodex `v0.5.1` compatibility and upgraded cross-platform RTK compression rules.** Both Windows and macOS now work seamlessly with WebCodex `v0.5.0` and `v0.5.1`; the RTK toggle prefers `run_shell` (falling back to `run_process` only when `run_shell` is disabled), steers models toward cross-platform `rtk find`, `rtk rg`, and `rtk test`/`rtk err` wrappers for custom scripts while avoiding Windows `rtk tree`/`ls`/`grep` pitfalls and strictly forbidding wrapping file edits or scripts.
- **Reduced redundant Turn-1 tool calls.** Removed the forced `work_on_project` detour before `run_shell` and tightened Compact `DISCOVERY` guidance so cautious models use inline core signatures directly instead of calling `get_tool_schema`.
- **Expanded prebuilt install, Windows `v0.5.1`, and RTK documentation.** Made GitHub Releases prebuilt `.zip` the primary install path (clarifying there is no `dist/` subfolder) with a dedicated [BUILD_FROM_SOURCE.en.md](BUILD_FROM_SOURCE.en.md) guide, added [RTK_GUIDE.en.md](RTK_GUIDE.en.md), updated the Windows setup script to auto-read `desktop-state.json`, and added the three-auto-toggles tip plus macOS Homebrew `~/.zshenv` `PATH` guidance.

### v0.2.0 (2026-11-27)

- **Added macOS `Cmd+Enter` submit and turn-gate support.** Updated chip input, AI Studio turn provenance gates, and AI Studio Build / Apps auto-submit key dispatch to accept `Cmd+Enter` on macOS while keeping Windows `Ctrl+Enter` and plain `Enter` behavior unchanged; verified live on macOS M1 Chrome with WebCodex `v0.5.1`.
- **Added macOS CI verification and automated GitHub Release zip packaging.** Upgraded CI baseline to Node 22 LTS (`>=22.13.0`) with a `macos-latest` workflow running clean build, type-check, unit tests, and DOM integration tests, automatically publishing the Chrome extension `.zip` to GitHub Releases on version tags.
- **Split WebCodex setup into dedicated OS-specific guides.** Kept the shared overview in the main README and moved setup details to [WEBCODEX_MACOS.en.md](WEBCODEX_MACOS.en.md) (`v0.5.1`, including a top-level one-click launcher script) and [WEBCODEX_WINDOWS.en.md](WEBCODEX_WINDOWS.en.md) (`v0.5.0`).

### v0.1.9 (2026-11-27)

- **Fixed `Remind` messages merged with a user prompt collapsing as an unexpandable empty "Tool result" on Gemini and AI Studio.** Your own prompt now stays visible above the fold while the collapsible card displays as **MCP Reminder** and expands cleanly; tool-result detection now requires a full paired `<function_result>...</function_result>` block so prose mentioning the tag is not collapsed.
- **Fixed AI Studio Build / Apps landing MCP button placement and workspace result collapsing.** Placed the MCP button inline next to the `+` menu inside `.actions-container` on `/app/apps`, and added collapsing support for user tool-result and reminder bubbles in `/apps/<id>`.
- **Reinforced `python -c` guidance in Gemini's `Remind` snippet.** Long-chat reminders on Gemini now also steer `run_shell` edits toward short `python -c` scripts while staying under the 750-char budget.

### v0.1.8 (2026-11-27)

- **Fixed trailing cards in multi-call tool blocks freezing on a spinner and never executing.** When the first call in a multi-call JSONL block finishes before subsequent calls finish streaming, later cards are no longer skipped on their closing chunk—they finish rendering, auto-execute, and return with the batch instead of holding auto-submit for up to 60 seconds or dropping results.
- **Preserved structured MCP 400 / JSON-RPC error details and schemas.** Validation errors whose returned `Expected input_schema` mentions words like `timeout_secs` or `connection` are no longer overwritten as generic timeout or connection-lost messages, allowing models to self-correct immediately.
- **Surfaced required keys inside object and object-array parameters, plus Gemini `python -c` shell guidance.** Compact core signatures now display required inner keys (such as `queries: {pattern}[]` and `items: {path}[]`) to prevent first-turn argument guesswork, and Gemini's compact prompt steers complex shell tasks toward `python -c` to avoid PowerShell `$` and pipe escaping corruption.

### v0.1.7 (2026-11-27)

- **Fixed Gemini's input cursor shifting or disappearing after inserting multiple tool results.** Switched the chip bar to a single-row horizontally scrollable strip and mounted it in the vertical composer wrapper above Gemini's `.text-input-field` so inserting 3+ tool results no longer crowds or hides the editor cursor.
- **Prevented 400 invalid-argument errors on `work_on_project` first calls.** Surfaced conditional required-parameter selectors (such as `project | client_id+path | session_id` and `oneOf`/`anyOf` schemas) in compact tool signatures so models do not omit the project source.

### v0.1.6 (2026-11-27)

- **Added multi-language UI support, starting with Simplified Chinese and English.** Follows your browser language automatically by default, and can be switched live at any time from Sidebar **Settings** or the extension Options page with instant cross-tab sync; tool instructions sent to AI stay in English.
- **Polished Chinese typography, card layout, and action tooltips.** Covers the sidebar, hover popover, tab picker, tool cards, input chips, and options/permission pages, adds explicit CJK font fallbacks for `<select>` controls, and refines the RTK card layout and instruction button tooltips.

### v0.1.5 (2026-11-27)

- **Added support for Google AI Studio Build / Apps (`/app/apps` and `/apps/<id>`).** Works with both the initial prompt box and the left-side assistant chat pane after an app is created, supporting **Insert / Remind** chip merging, `Ctrl+Enter` or Send button submission, and multi-turn automatic tool execution, insertion, and submission without touching the right-side code editor.
- **Added historical-replay and mid-generation guards for AI Studio Build / Apps.** Reloading or switching to an existing app no longer auto-runs or auto-submits older tool cards (manual **Run** still works); auto-submit waits for generation to finish before sending and honors cross-app navigation and tool enablement toggles.

### v0.1.4 (2026-11-26)

- **Core tools include required parameters upfront to skip extra lookup rounds.** Frequently used tools now show brief required-parameter hints in the initial prompt, so the model can call common tools directly on the first turn instead of doing an extra schema lookup first.
- **Fewer file-edit retries caused by broken escapes in shell commands.** Guides the model toward quoted script blocks and literal text replacement, and fixes parser fallback unescaping so regex and newline escapes are no longer mangled.
- **Fixed Gemini replaying old tool calls when reloading existing chats.** Refreshing or reopening a Gemini chat no longer auto-runs or auto-submits earlier finished or failed tool cards, while manual **Run** clicks still work.

### v0.1.3 (2026-11-26)

- **Much shorter tool instructions and parameter lookups to save tokens.** The initial instructions now highlight only the most-used core tools while keeping the rest discoverable on demand; returned tool details drop redundant and internal fields, disabled tools are no longer exposed to the model, and an outdated conflicting Gemini example was removed.
- **Added a lightweight Remind button to the hover menu and removed Tabs.** In long chats where the model starts forgetting how to call tools, click **Remind** to insert a brief rule reminder instead of re-sending the full instructions.

### v0.1.2 (2026-11-26)

- **Fixed Gemini tool results occasionally stalling in the input box without auto-sending.** When Gemini is still finishing its reply, auto-submit now waits briefly for generation to end instead of aborting immediately, and no longer aborts on editor whitespace formatting.
- **Fixed interrupted tool cards spinning indefinitely.** When a model response is cut off mid-tool-call, the card now stops spinning and shows that the stream was interrupted.

### v0.1.1 (2026-11-25)

- **Fixed AI Studio `Ctrl+Enter` omitting MCP Instructions.** Both clicking **Run** and pressing `Ctrl+Enter` now send pending instructions together with your message, while plain `Enter` stays a newline in default `Ctrl+Enter` mode.
- **Fixed first-turn AI Studio tool cards stalling at manual `Run` in new chats.** Repeating a prompt in a new chat is no longer blocked by an earlier new chat's history.
- **Fixed AI Studio tool results stalling after expansion and long thinking phases breaking auto-execution.** Tool execution and automatic result submission now continue smoothly even after long model thinking or the initial new-chat URL redirect.
