# MCP SuperAssistant G

<p align="center">
  <img src="chrome-extension/public/superassistant-banner.svg" alt="MCP SuperAssistant G banner" width="640">
</p>

<p align="center">
  <a href="README.md">中文</a> &bull; <strong>English</strong>
</p>

<p align="center">
  Turn your Google AI Studio and Gemini Web subscription into a hands-free local AI coding agent with zero API-billing anxiety—automatically looping through multi-turn read/search code → edit files → run builds/tests → feed results back.
</p>

<p align="center">
  <a href="https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases"><strong>Download latest Chrome extension (.zip)</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="#install-in-chrome">3-minute quick start</a>
  &nbsp;&bull;&nbsp;
  <a href="#changelog">Changelog</a>
</p>

This project supports and acknowledges the LINUX DO community. Thank you for giving developers a place to share their work and learn from one another. [LINUX DO](https://linux.do/)

## Contents

- [Why MCP SuperAssistant G](#why-mcp-superassistant-g)
- [Comparison](#comparison)
- [Install in Chrome](#install-in-chrome)
  - [1. Download the prebuilt extension (recommended)](#1-download-the-prebuilt-extension-recommended)
  - [2. Load the unpacked extension](#2-load-the-unpacked-extension)
  - [3. Connect an MCP server](#3-connect-an-mcp-server)
    - [Connect WebCodex](#connect-webcodex)
  - [4. Test and update](#4-test-and-update)
- [New features and improvements](#new-features-and-improvements)
- [Bug fixes](#bug-fixes)
- [Changelog](#changelog)
- [Known issues](#known-issues)
- [License](#license)

## Why MCP SuperAssistant G

**MCP SuperAssistant G** is a community-enhanced Chrome extension (based on [MCP SuperAssistant v0.7.3](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3)) that plugs an existing model subscription straight into your local projects. Three core value pillars:

1. **Zero API-bill anxiety with top long-context models.** Reuse the Google AI Studio free quota or your existing Gemini Web subscription with no separate API spend. Built-in **Compact** instructions keep context lean, and optional **RTK** compression trims verbose terminal output on noisy commands such as search, tests, and builds (see [RTK_GUIDE.en.md](RTK_GUIDE.en.md)).
2. **A hands-free multi-turn loop hardened for Gemini & AI Studio.** Batches concurrent and slow (>60s) tool calls, fixes cross-turn repeated execution and stalled auto-submit, blocks historical replays, isolates results when switching chats, and aborts auto-submit while you edit the composer draft.
3. **Zero-build `.zip` install that works with any MCP server.** Extract the `.zip` and load it in Chrome with no Git or pnpm source build; built-in Windows/macOS one-click scripts wire up WebCodex, and any standard MCP server works too.

## Comparison

| Scenario / Experience | Manual copy-paste | **MCP SuperAssistant G** |
| --- | --- | --- |
| **Multi-turn & concurrent tool calls** | Hand-carry every step—slow and error-prone | Waits for the whole batch (incl. >60s calls) then sends one combined result, fully automatic |
| **Reloading or browsing historical chats** | Rely entirely on manual re-sends | Blocks historical replays and remounted old cards; switching chats cancels stale results |
| **Token & context cost** | Re-send full instructions every turn | Compact instructions + optional RTK compression for verbose CLI outputs |
| **Localization, AI Studio Build/Apps & setup** | — | ZH/EN UI, AI Studio Build/Apps support, and a `.zip` you can load without building |

## Install in Chrome

### 1. Download the prebuilt extension (recommended)

1. Download the latest **`mcp-superassistant-g-vX.Y.Z-chrome.zip`** from [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) (shared across Windows and macOS Chrome).
2. Extract the archive into a **permanent** folder (for example `mcp-superassistant-g/`, not a temporary folder that might be cleaned up).

> [!NOTE]
> **There is no `dist/` subfolder after unzipping—this is intentional**: the Release `.zip` packages the built files directly at the archive root, so **`manifest.json`** sits right inside the extracted folder. You also **do not need Git or pnpm** for the prebuilt package; Node.js is only required if you launch the local proxy with `npx`.

If you want to track the latest commits or build locally, see **[Build from Source Guide (BUILD_FROM_SOURCE.en.md)](BUILD_FROM_SOURCE.en.md)**.

### 2. Load the unpacked extension

1. Open `chrome://extensions/` and turn on **Developer mode**.
2. If you have the upstream extension or another build installed, disable those copies to avoid running two content scripts on the same site.
3. Click **Load unpacked** and select the directory that directly contains `manifest.json`:
   - **Prebuilt Release zip**: select the extracted folder itself;
   - **Built from source**: select `MCP-SuperAssistant-G/dist`.
4. Open a Gemini or Google AI Studio chat. Refresh any chat tab that was already open and look for the **MCP** button near the composer or the sidebar.

### 3. Connect an MCP server

If you already have an MCP endpoint that the extension can reach, enter its transport type and URL in the sidebar. For local `stdio` tools or to expose multiple servers through one endpoint, use the upstream MCP SuperAssistant Proxy.

1. Prepare your own `mcp-config.json` with the server entries supplied by your tools in `mcpServers`.
2. In a terminal in the same directory as that config, run this command and leave the proxy running.

   ```bash
   npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
   ```

3. Open the extension sidebar's connection settings. Choose **SSE**, enter `http://localhost:3006/sse` as **Server URI**, and click **Connect**. Once it says **Connected**, check the **Tools** tab to see that the tools you need are enabled.

See the [upstream proxy guide](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3#connecting-to-local-proxy-server) for example server configurations and other transports.

#### Connect WebCodex

[WebCodex](https://github.com/yyjeqhc/webcodex) ([v0.5.0](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.0) tested on Windows and compatible with [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1); [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1) tested on macOS) exposes your local project folders as MCP tools (reading files, searching code, running shell commands) so web chats like Gemini and Google AI Studio can work directly with your local codebase.

The connection chain looks like this (the local proxy bridges SSE for the extension to WebCodex's `/mcp` Streamable HTTP endpoint):

```text
Web AI (Gemini / AI Studio) ←→ Browser Extension ←→ Local Proxy (SSE) ←→ WebCodex (Local Projects)
```

**Prerequisites**: Start WebCodex Desktop (or Server) and Runner on your machine, sign in, add the project folder(s) you want the AI to access, and confirm the Runner shows **Connected**. Then pick your OS guide below:

- **[macOS Guide (WEBCODEX_MACOS.en.md)](WEBCODEX_MACOS.en.md)** — two-line setup using the shared cross-platform script with `launchd` headless CLI + Proxy auto-start, plus Desktop, manual, and advanced options.
- **[Windows Guide (WEBCODEX_WINDOWS.en.md)](WEBCODEX_WINDOWS.en.md)** — two-line setup using the shared cross-platform script with headless CLI + Proxy auto-start (saves ~480 MB RAM), plus Desktop, manual, and advanced options.
- **[RTK Output Compression Guide (RTK_GUIDE.en.md)](RTK_GUIDE.en.md)** — 3-step setup for Windows & macOS, sidebar toggle walkthrough, and savings verification (`v0.5.0` / `v0.5.1`, shares stats with Codex CLI).

Once the proxy is running, choose **SSE** in the extension sidebar's connection settings, enter `http://localhost:3006/sse` as **Server URI**, click **Connect**, and verify the WebCodex tools in the **Tools** tab.

### 4. Test and update

- Open the **MCP** menu by the composer, click **Insert** to add MCP Instructions, and send them with a read-only test request (with WebCodex, ask it to list your projects to verify `list_projects`). When the model produces a tool card, click **Run** to test it manually before enabling any automatic execution, insertion, or submission.

> [!TIP]
> **Best experience**: Once your first tool call succeeds, turning on all three auto options (**Auto Execute**, **Auto Insert**, and **Auto Submit**) gives the smoothest end-to-end multi-turn workflow.

- To update:
  - **Prebuilt Release zip**: download the newer `.zip`, extract it over the same folder, click **Reload** for this extension in `chrome://extensions/`, and refresh open chat tabs.
  - **Built from source**: see [Update and rebuild](BUILD_FROM_SOURCE.en.md#update-and-rebuild).
  - If you see `Extension context is invalid`, refresh the chat tab to load the current content script.

## New features and improvements

- **Deep WebCodex integration, RTK output compression & one-click launcher.** Built-in guidance for WebCodex (`v0.5.0` / `v0.5.1`) search, batched range reads, edits, and multiline scripts; an optional **Instructions → Use RTK with WebCodex** sidebar toggle trims verbose CLI output on noisy commands such as search, tests, and builds (see [RTK_GUIDE.en.md](RTK_GUIDE.en.md)); and cross-platform Windows/macOS one-click startup scripts with dedicated setup guides.
- **Support for Google AI Studio Build / Apps.** Added `/app/apps` and `/apps/<id>` workspace support with multi-turn automatic tool loops and collapsible result bubbles in the left chat pane without touching the code editor.
- **Cross-site Custom Instructions persistence & Import/Export.** Custom Instructions are serialized through the background service worker into extension local storage (`chrome.storage.local`), automatically migrating legacy per-site entries once on startup, syncing live across tabs (such as Gemini and AI Studio), and surviving site-data clears or in-place extension reloads; the sidebar **Instructions** card also adds JSON export and `.json`/`.txt`/`.md` import.
- **Simplified Chinese & English UI.** Automatically follows your browser language by default and can be switched anytime in Sidebar **Settings** or Options with instant cross-tab sync (tool instructions sent to AI stay in English).
- **Lightweight `Remind` action in the hover menu.** When long chats cause formatting drift, insert a compact reminder chip that merges with your draft instead of re-sending full instructions (and removed the rarely used Tabs button).
- **Leaner Compact tool instructions & local self-correction.** Sends only core tools and required arguments upfront with on-demand discovery for the rest; normalizes prefixed meta-tools, intercepts hallucinated tool names locally with valid alternatives, and blocks meta-tool automation when all tools are disabled.
- **Ready-to-load cross-platform builds & macOS support.** GitHub Actions builds and publishes cross-platform Chrome extension `.zip` packages to GitHub Releases (no source build required), with full macOS `Cmd+Enter` submit support.
- **Opt-in CrewDispatch proxy setup & refreshed icons/banner.** CrewDispatch defaults to off and can be enabled via the config generator when needed ([CrewDispatch setup](CUSTOMIZATIONS.en.md#crewdispatch-opt-in-proxy-configuration)), alongside updated MCP icons and a clean sidebar banner without external links.

## Bug fixes

<details>
<summary>Expand the full fix list (5 items)</summary>

- **Auto-execution no longer stalls at "Run" or triggers twice.** Fixed Gemini stalling at "Run" when reusing identical commands/`call_id`s across turns, sending repeated prompts (such as "Continue"), clicking **Redo**, or mounting cards before user bubbles—plus AI Studio stalls on first new-chat turns, long thinking phases, or late user-turn text; clicking **Run** manually while waiting no longer executes a second time.
- **Reliable multi-tool batching and auto-submit without premature sends or missed calls.** Concurrent calls in a single reply no longer freeze on a spinner or split prematurely; auto-submit waits for every active tool in the batch (including slow >60s calls) and waits for model generation to finish before sending one combined reply, with the duplicate Auto Submit delay removed.
- **Historical replay protection, cross-chat isolation, and draft safety.** Reloading or reopening historical Gemini / AI Studio chats never auto-runs old cards (manual **Run** still works); switching conversations while tools run or await delivery immediately cancels stale results so nothing leaks across chats; editing the composer draft aborts auto-submit; and legitimate first-turn formal ID assignments or sidebar toggles preserve delivery.
- **Manual instruction merging, submit shortcuts, and composer layout fixes.** Native Gemini Send/`Enter` and AI Studio `Ctrl+Enter` (plus macOS `Cmd+Enter`) now merge pending MCP Instructions while keeping plain `Enter` as a newline in default mode; Gemini's result chip strip no longer crushes the editor cursor; and the sidebar hides cleanly on Gemini `/usage` pages.
- **Accurate error handling, stream banners, and card contrast.** Structured server 400 validation schemas are preserved verbatim instead of showing false timeouts or disconnects, and parser unescaping preserves regex/newline escapes; interrupted calls clear their spinner and auto-clear the orange abrupt-stream warning once recovered; and Gemini expanded results no longer duplicate text, **Remind** cards no longer collapse as empty "Tool result" blocks, and dark surfaces keep readable contrast.

</details>

## Changelog

### v0.2.7 (2026-12-04)

- **Custom Instructions now persist in extension local storage across sites and reloads.** `customInstructions` and its enabled flag are now serialized through the background service worker into `chrome.storage.local` (`mcp_custom_instructions`), automatically migrating legacy page `localStorage` entries once on startup, cleaning up old page copies, and syncing live across open tabs (such as Gemini and AI Studio).
- **Added Custom Instructions Import / Export.** The sidebar **Instructions** card now includes **Import** and **Export** buttons to save a versioned JSON backup and import `.json`, `.txt`, or `.md` files even while Custom Instructions are disabled, with upfront file-size/format validation that preserves existing content on error.

### v0.2.6 (2026-12-03)

- **Open-source compliance and upstream cleanup.** The package now bundles the GPL-3.0 license, the upstream MIT notice, and the copyright and full license texts of every bundled runtime dependency, with a new **About & Open-Source Notices** card on the Options page. Upstream cover images were removed, the uninstall page URL is actively cleared, and the Google Analytics host permission is requested only when GA keys are configured at build time.

> For earlier releases, see the [full changelog (CHANGELOG.en.md)](CHANGELOG.en.md); for deep customization, see [CUSTOMIZATIONS.en.md](CUSTOMIZATIONS.en.md).

## Known issues

- **Gemini may forget tool-calling rules in long chats.** If it stops following the format, try **Remind** (**规则提醒**) from the **MCP** hover menu first for a lightweight nudge. However, in very long chats, a brief reminder may leave the model spending several extra rounds re-checking tool schemas—costing more overall; in such scenarios, clicking **Insert** directly to re-send the full instructions (~1k+ extra tokens, but skips repeated schema lookups) is often cheaper. Always re-send full instructions in a new chat or after changing enabled tools.
- **Tool calls can return HTTP 400 or time out.** The model can sometimes recover by switching tools. The MCP Instructions explicitly tell the model to switch from WebCodex's `edit_project_files` to `run_shell` on the same server after the first error, if available. Recovery from other tool errors or timeouts depends on the model and the error. If a file edit times out, check whether the file changed before retrying.
- **Platform and browser support.** Currently tested and supported on Chrome for Windows 11 (with WebCodex v0.5.0 / v0.5.1) and macOS Apple Silicon (with WebCodex v0.5.1, plus automated macOS CI DOM tests). **Linux and Firefox are not currently supported.**

## License

This project (**MCP SuperAssistant G**) and its additions and modifications on the `custom` branch are licensed under the [GNU General Public License v3.0 or later (GPL-3.0-or-later)](LICENSE), Copyright (c) 2026 `andrewngcanton-gif`.

The upstream baseline is derived from [MCP SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant) (commit `30bb204`), whose original MIT License and copyright notice are preserved verbatim in [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT). Thanks to the upstream authors and contributors.

[`main` holds the upstream source snapshot, and `custom` is this project's default branch](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/compare/main...custom).

Bug reports and suggestions are welcome via [GitHub Issues](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/issues). External code pull requests are not currently accepted; see [CONTRIBUTING.md](CONTRIBUTING.md) for details.
