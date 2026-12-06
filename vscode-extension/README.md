# Gemini Enterprise IDE Bridge

All-in-one VS Code extension (`local.gemini-enterprise-ide`) that bundles both the per-window VS Code Bridge and an embedded MCP-over-SSE Hub (`127.0.0.1:3006`) for Gemini Enterprise (`https://business.gemini.google`).

No external Node.js installation, `npx`, terminal window, or `mcp-config.json` is required.

## Highlights

- **Embedded MCP SSE Hub**: Runs directly inside VS Code on `127.0.0.1:3006` (`/sse`, `/message`, `/health`) with automatic multi-window leader election (`MCP :3006` leader + `MCP Worker` automatic failover).
- **Zero-Config Multi-Repo Support**: Automatically discovers all open VS Code windows and multi-root workspace folders, plus optional parent folders configured via `geminiIde.autoScanRoots`.
- **10 Built-In MCP Tools**: `vscode_list_workspaces`, `vscode_get_active_selection`, `vscode_get_diagnostics`, `vscode_get_open_tabs`, `vscode_open_file`, `vscode_apply_edit` (with native `Ctrl+Z` undo), `repo_list_files`, `repo_read_file`, `repo_search_text`, and `repo_write_file`.
- **One-Click Chat Launcher**: Click **Gemini Chat** on the bottom status bar to open `business.gemini.google` in Microsoft Edge (or Chrome) App Mode.
- **Localhost Security Boundaries**: Per-window bridge binds strictly to `127.0.0.1:0` with `crypto.timingSafeEqual` Bearer auth, `Origin` header rejection (`403`), 2 MB body cap, and symlink-safe case-insensitive path jailing.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `geminiIde.enableEmbeddedMcpServer` | `true` | Enable the embedded MCP SSE Hub inside VS Code. |
| `geminiIde.ssePort` | `3006` | Localhost TCP port for the embedded MCP SSE Hub. |
| `geminiIde.chatUrl` | `https://business.gemini.google` | URL opened by the **Gemini Chat** status bar button. |
| `geminiIde.autoScanRoots` | `[]` | Extra parent directories scanned (depth 2) for git repositories. |

## Commands

- `Gemini IDE: Open Chat Window (Edge App Mode)` (`vscodeMcpBridge.openGeminiChat`)
- `Gemini IDE: Show Bridge & Hub Status` (`vscodeMcpBridge.showStatus`)
- `Gemini IDE: Restart Bridge & MCP Hub` (`vscodeMcpBridge.restart`)
