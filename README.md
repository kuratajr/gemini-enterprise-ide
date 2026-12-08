# Gemini Enterprise IDE

Trọn gói **All-in-One đa nền tảng (Windows · macOS · Linux)** kết nối **VS Code** hoặc **bất kỳ IDE/Editor nào (Vim, Neovim, JetBrains, Cursor, Zed, Sublime, Terminal)** qua **`ge-hub` Daemon độc lập** tới **Gemini Enterprise (`https://business.gemini.google`)** với browser extension **`Supper Assistant GE`** hỗ trợ cả **Chromium (Edge / Chrome / Brave / Arc)** và **Firefox MV3** (chỉ chạy duy nhất trên `business.gemini.google`, không ảnh hưởng các trang web khác).

> **Multi-OS, Any-IDE & Multi-Browser Bridge for Gemini Enterprise (`business.gemini.google`) — v0.7.0** · **39 Built-in Tools**, **Turbo Fast MCP Pipeline** (Zero-Lookup Core Index + Parallel Read/Write Barrier Scheduler, <0.8s latency), **Visual AI Cursor Overlay & W3C/Trusted CDP Browser Control**, **Hybrid 10-Agent Parallel Swarm** (up to 12 GE Tabs + Async Multi-CLI Pool `claude`/`codex`/`gemini`/`agy` with Auto Git Worktree & Unified Swarm Console), Standalone `ge-hub` Daemon (Windows / macOS / Linux), Firefox MV3 + Chromium MV3, `tmux` Observer, Neovim RPC + Auto CLI Diagnostics, Interactive Terminal Engine, 5-Layer Security Hub, Streamable HTTP `/mcp`, Safe-Auto + Diff/Terminal/Editor Approve + 1-Click Undo, Async FIFO Jobs, Hybrid `ripgrep`, `O(N)` Shadow DOM, Multi-MCP Aggregator, and Per-Account Powertools Dashboard.

---

## Cài đặt / Cập nhật 1 dòng (One-Line Install / Update)

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex
```

- Tự động xác thực **SHA256** qua `checksums.sha256`, cài `ge-hub` vào `%LOCALAPPDATA%\GeminiEnterpriseIDE\bin`, giai đoạn sẵn cả **`browser-extension`** (Edge/Chrome/Brave/Arc) và **`browser-extension-firefox` + `.xpi`** (Firefox MV3).
- Chế độ mặc định (`GEMINI_IDE_MODE=auto`): nếu có **VS Code**, cài `.vsix` + `ge-hub`; nếu không cài VS Code, tự động chuyển sang **`daemon` mode** và đăng ký Task Scheduler **`GeminiEnterpriseIDE-Hub`**.

### macOS (Apple Silicon / Intel) & Linux (x64 / arm64)

```bash
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash
```

- Tự động xác thực **SHA256** (`shasum -a 256` trên macOS / `sha256sum` trên Linux), **zero `sudo`**, cài CLI `~/.local/bin/ge-hub` và staging cả **Chromium** + **Firefox MV3** extension vào `~/Library/Application Support/GeminiEnterpriseIDE/` (macOS) hoặc `~/.local/share/gemini-enterprise-ide/` (Linux).
- Nếu máy không cài `code` CLI (người dùng **Vim / Neovim / JetBrains / Zed / Terminal**), tự động chuyển sang **`daemon` mode** và đăng ký dịch vụ người dùng (**LaunchAgent** trên macOS / **`systemd --user`** trên Linux).
- Cần Node >= 20 mà chưa cài sẵn? Thêm `--bootstrap-node` để tải official portable Node 22 (có kiểm tra `SHASUMS256.txt`) vào `~/.local/share/gemini-enterprise-ide/node` không cần `sudo`:

```bash
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash -s -- --mode daemon --workspace ~/src/my-repo --bootstrap-node
```

### Nạp Browser Extension (`Supper Assistant GE`)

1. **Chrome / Edge / Brave / Arc:** mở `edge://extensions/` hoặc `chrome://extensions/` → bật **Developer mode** → bấm **Load unpacked** → chọn thư mục `browser-extension`:
   - Windows: `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`
   - macOS: `~/Library/Application Support/GeminiEnterpriseIDE/browser-extension`
   - Linux: `~/.local/share/gemini-enterprise-ide/browser-extension`
2. **Firefox MV3 (Firefox 121+):** mở `about:debugging#/runtime/this-firefox` → bấm **Load Temporary Add-on...** → chọn `browser-extension-firefox/manifest.json` (hoặc cài trực tiếp file `SupperAssistantGE-firefox-v0.7.0.xpi` trên Firefox Developer Edition / Nightly).
3. **Kết nối ngay:**
   - **VS Code:** `Ctrl/Cmd+Shift+P` → **`Developer: Reload Window`** → bấm **`Gemini Chat`** trên Status Bar (trên Windows tự động **Auto-Snap 65/35** song song).
   - **Standalone Daemon (mọi IDE):** chạy `ge-hub workspace add <dir>`, `ge-hub start`, `ge-hub open-chat`.

---

## Gỡ cài đặt 1 dòng (One-Line Uninstall)

```powershell
# Windows (PowerShell)
$env:GEMINI_IDE_UNINSTALL='1'; irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex
```

```bash
# macOS & Linux
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash -s -- --uninstall
```

### Tuỳ chọn cài đặt (`install.ps1` & `install.sh`)

| `install.ps1` (Env) | `install.sh` (Flag) | Mặc định | Mô tả |
| --- | --- | --- | --- |
| `GEMINI_IDE_MODE` | `--mode <auto\|daemon\|vscode\|both>` | `auto` | `auto` cài `.vsix` + `ge-hub` khi có VS Code, hoặc tự chạy `daemon` khi không có VS Code. |
| `GEMINI_IDE_BROWSER` | `--browser <auto\|chrome\|edge\|firefox\|all>` | `auto` | Chọn trình duyệt ưu tiên mở/hướng dẫn nạp extension (hỗ trợ cả Chromium & Firefox MV3). |
| `GEMINI_IDE_WORKSPACE` | `--workspace <dir>` | *(trống)* | Tự động đăng ký workspace với `ge-hub workspace add` ngay khi cài (`install.sh` cho phép truyền nhiều lần). |
| `GEMINI_IDE_INSTALL_SERVICE` | `--no-service` | `1` *(daemon/both)* | Bật/tắt đăng ký dịch vụ chạy nền (Windows Task Scheduler / macOS LaunchAgent / Linux `systemd --user`). |
| `GEMINI_IDE_VERSION` | `--version <tag\|latest>` | `latest` | Phiên bản release cần cài (ví dụ `v0.7.0` hoặc `latest`). |
| `GEMINI_IDE_NO_OPEN_BROWSER` | *(không tự mở)* | `0` | Đặt `1` trên Windows để không tự mở trang Extensions và Explorer sau khi cài. |
| `GEMINI_IDE_DRY_RUN` | `--dry-run` | `0` | Tải về, xác thực SHA256 và kiểm tra cấu trúc gói mà không thay đổi máy. |
| `GEMINI_IDE_UNINSTALL` | `--uninstall` | `0` | Gỡ dịch vụ nền, `ge-hub`, thư mục extension đã stage và VS Code extension. |
| *(dùng `winget`)* | `--bootstrap-node` | `0` | Trên macOS/Linux, tự tải portable Node 22 (zero `sudo`, xác thực SHA256) khi thiếu Node >= 20. |
| `GEMINI_IDE_REPO` | `--repo <owner/repo>` | `kuratajr/gemini-enterprise-ide` | Ghi đè GitHub repository `owner/repo` nếu fork nội bộ. |
| `GEMINI_IDE_DOWNLOAD_BASE` | `--download-base <url>` | *(GitHub Releases)* | Ghi đè URL gốc để tải từ mirror nội bộ. |

---

## Dùng với Vim / Neovim / JetBrains / Zed / Terminal (`ge-hub` CLI)

```bash
# Quản lý workspace & dịch vụ nền
ge-hub workspace add ~/code/api-service
ge-hub workspace list
ge-hub start                      # Chạy daemon nền trên :3006 (hostMode: daemon)
ge-hub status                     # Kiểm tra sức khoẻ Hub (/health)
ge-hub doctor                     # Chẩn đoán Node, OS, rg, git, shell, tmux, nvim, CLI agents (claude/codex/gemini/agy), extension paths
ge-hub open-chat --browser firefox
ge-hub install-service            # Đăng ký LaunchAgent / systemd --user / Task Scheduler
ge-hub rotate-token               # Xoay vòng Bearer token (~/.gemini-enterprise-ide/hub-token)
```

### Kết nối Neovim RPC & `tmux`

```bash
# 1. Khởi chạy Neovim với RPC socket
nvim --listen /tmp/nvim.sock

# 2. Khai báo editor và socket cho ge-hub (hot-reload ngay vào ~/.gemini-enterprise-ide/config.json)
ge-hub config set editor nvim
ge-hub config set nvimSocket /tmp/nvim.sock
```

Khi chạy trên macOS/Linux có `tmux`, Hub tự động phát hiện toàn bộ pane **`tmux-%*`** trong `terminal_list` và cho phép đọc/chạy/gửi phím an toàn (`terminal_read_output`, `terminal_send_input`, `terminal_run`) với bộ lọc ANSI và che secret tự động.

---

## Tính năng nổi bật (Highlights — v0.7.0 · 39 Built-in Tools)

- **Turbo Fast MCP Pipeline — giảm độ trễ chết từ ~8.7s xuống <0.8s (v0.7.0):**
  - **Zero-Lookup Core Index:** Bộ nén hướng dẫn mở rộng nhận diện tiền tố (`repo_`, `terminal_`, `git_`, `vscode_`, `job_`, `swarm_`, `project_`, `editor_`, `browser_`) và đưa thẳng các công cụ cốt lõi trong nhóm **39 IDE/Swarm Hub Tools + Browser Tools** kèm chữ ký tham số ngắn gọn vào Core Index — loại bỏ bước `tool_lookup` dư thừa trước khi thực thi.
  - **Parallel Read/Write Barrier Scheduler (`ToolExecBarrierScheduler`):** Các lệnh chỉ đọc (`READ`, tối đa 6 luồng song song) chạy đồng thời ngay trong cùng lượt trả lời; lệnh ghi/thực thi (`WRITE`/`EXEC`) dừng tại hàng rào đồng bộ (barrier) chờ lệnh đọc hoàn tất rồi mới chạy tuần tự an toàn, kết hợp hướng dẫn Batch-First Parallel trong prompt.
  - **3 Speed Presets (`Turbo` / `Balanced` / `Careful`) & Telemetry:** Mặc định **`Turbo`** (`0s` delay, auto-execute ~80ms, coalesced submit ~250ms, settle ~120ms, debounce stream 25ms) rút độ trễ chờ từ **~8.7s xuống <0.8s**; chuyển nhanh sang **`Balanced`** (`0.3s`/`0.2s`/`0.5s`) hoặc **`Careful`** (`2s`/`2s`/`2s`) trên Sidebar Settings, Popup và Powertools Dashboard kèm chỉ số độ trễ trung bình (`mcp_latency_metrics_v1`).
- **Visual AI Cursor Overlay & W3C / Trusted CDP Browser Control (v0.7.0):**
  - **Shadow DOM AI Cursor Overlay (`#mcp-ge-ai-cursor-host`):** Hiển thị con trỏ SVG phát sáng trượt mượt tới phần tử mục tiêu, huy hiệu thao tác (`AI · click`, `AI · fill`, `AI · hover`, `AI · drag`...), khung highlight phần tử, sóng click (ripple) và tự mờ sau 1.5s nhàn rỗi; hỗ trợ bật/tắt **Fast (130ms) / Normal (260ms) / Off** trên Settings, Dashboard và Popup; `browser_screenshot_tab` hỗ trợ tuỳ chọn `includeCursor: false`.
  - **W3C Pointer Events & React/Vue-Safe Fill:** Mở rộng `browser_interact_tab` với đầy đủ hành động tọa độ & chuột (`move`, `hover`, `click`, `click_at`, `double_click`, `right_click`, `drag` theo `x`/`y` → `toX`/`toY` hoặc `toIndex`/`toSelector`, `fill`, `select`, `check`, `uncheck`, `press`, `press_enter`, `scroll`, `get`, `wait`). Phát chuỗi sự kiện W3C đầy đủ (`pointerover` → `pointermove` → `pointerdown`/`mousedown` → `focus` → `pointerup`/`mouseup` → `click`/`dblclick`/`contextmenu`); riêng `fill` dùng native prototype value setter (`HTMLInputElement`/`HTMLTextAreaElement`) + `InputEvent` giúp tương thích an toàn với input có kiểm soát của React, Vue, Angular, Lit và `contenteditable`.
  - **Optional Chrome/Edge Trusted CDP Mode (`isTrusted=true`):** Chế độ opt-in (mặc định tắt) dùng `optional_permissions: ["debugger"]` (`Input.dispatchMouseEvent`) trên Chromium (Edge/Chrome/Brave/Arc) với tự ngắt `debugger` sau 15s nhàn rỗi và tự fallback về W3C DOM khi CDP lỗi; **Firefox MV3** giữ fallback W3C DOM an toàn (không khai báo `debugger` trong manifest Firefox).
- **Hybrid 10-Agent Parallel Swarm — Browser Tabs + Async Multi-CLI Pool (v0.7.0):**
  - **Browser Tab Swarm nâng cấp (tối đa 12 tab Gemini Enterprise, mặc định 8):** Hỗ trợ cửa sổ Swarm riêng (`dedicatedWindow: true`), chống ngủ/hủy tab (`autoDiscardable: false`, keepalive port `mcp-swarm-worker-keepalive`, hỗ trợ Tab Group trên Chromium), tự tạo Git Worktree (`autoWorktree: true`) và công cụ mới **`swarm_wait`** (`waitFor: 'any' | 'all' | 'message'`) đánh thức theo sự kiện không cần poll.
  - **Async Multi-CLI Agent Pool (6 công cụ Hub mới — `claude` / `codex` / `gemini` / `agy`):** Chạy song song tới **10 CLI agent** (mặc định `geminiIde.maxCliSwarmWorkers = 6`, tối đa `10`) với **Auto Git Worktree isolation** (`.worktrees/swarm-<name>-<id>` trên nhánh `swarm/<name>-<id>`), log ring buffer 256 KiB có che secret, xem diff trước khi merge và tự động `git merge --abort` giữ nguyên worktree nếu gặp xung đột.
  - **6 công cụ Swarm CLI mới (tổng 39 Built-in Hub Tools):** **`swarm_cli_spawn`**, **`swarm_cli_wait`**, **`swarm_cli_status`**, **`swarm_cli_logs`**, **`swarm_cli_cancel`**, **`swarm_worktree_merge`** (`action: 'review' | 'merge'`, `strategy: 'merge' | 'squash'`, `cleanup`), đồng thời bổ sung `gemini` vào `swarm_dispatch_cli`, hiển thị trạng thái cài đặt CLI trong `ge-hub doctor` và mở các REST endpoint bảo vệ Bearer token (`/swarm/agents`, `/swarm/agents/spawn`, `/swarm/agents/:id/logs`, `/swarm/agents/:id/cancel`, `/swarm/agents/cancel-all`, `/swarm/agents/:id/merge`).
  - **Unified Hybrid Swarm Console trên Powertools Dashboard & Popup:** Theo dõi chung cả **Browser Tab Workers (`GE Tab`)** và **Hub CLI Pool Agents (`claude` / `codex` / `gemini` / `agy`)** trong một bảng trực tiếp (trạng thái, engine, model, nhánh worktree, `gitDiffStat`), hỗ trợ **Focus Tab**, xem **Logs / Diff** ngay trong drawer an toàn CSP, **Merge Worktree**, **Stop / Stop All Swarm** và form **Quick Parallel Fan-out** (2–10 agent + Auto-Worktree trong 1 chạm).
- **Multi-OS Standalone `ge-hub` Daemon & Any-IDE Architecture (v0.6.0):**
  - Đóng gói trọn bộ MCP Hub thành 1 file ES module duy nhất (`ge-hub.mjs`, 0 `node_modules`) chạy trên **Windows, macOS (arm64/x64) và Linux (x64/arm64)** mà không phụ thuộc VS Code.
  - Quản lý cấu hình dùng chung tại `~/.gemini-enterprise-ide/config.json` (tự động hot-reload `workspaces` & `autoScanRoots` bằng kiểm tra `mtimeMs`), kèm bộ CLI đầy đủ (`run`, `start`, `stop`, `restart`, `status`, `workspace`, `config`, `open-chat`, `rotate-token`, `doctor`, `extension-path`, `install-service`, `uninstall-service`).
- **Editor-Agnostic Tools (`project_diagnostics` & `editor_open_file`):**
  - **`project_diagnostics`** (`READ`, tự chạy trong `Safe Auto`): chuỗi fallback thông minh **VS Code Bridge → Neovim RPC → Auto CLI Diagnostics** (tự nhận diện `tsconfig.json` / `tsc`, `pyproject.toml` / `ruff`, `go.mod` / `go vet`, `Cargo.toml` / `cargo check`).
  - **`editor_open_file`** (`WRITE`, hiện thẻ duyệt **`OPEN IN EDITOR`**): mở file path-jailed đúng dòng/cột trong **VS Code, Cursor, Neovim, IntelliJ/WebStorm/PyCharm, Zed hoặc Sublime** (`vscode_get_diagnostics` và `vscode_open_file` cũng tự động fallback mượt mà khi không mở VS Code).
- **Firefox MV3 Support & Mode/OS-Aware UI:**
  - Hỗ trợ song song **Firefox MV3** (`strict_min_version: 121.0`, `background.scripts` ESM, loại bỏ `version_name`, gói `.xpi`) và **Chromium MV3** (Edge / Chrome / Brave / Arc), dùng `extApi` shim thống nhất cho Popup & Dashboard và bảo vệ đầy đủ các API chỉ có trên Chrome trong background worker.
  - `/health` & `/v1/bridge/info` trả về `hostMode` (`vscode` / `daemon`), `platform`, `arch`, `activeEditor`, `browserFamily`, `swarmAgents`; Sidebar tự chuyển nút **`Mở VS Code`** thành **`Hub Daemon`** khi chạy ở Daemon mode và Dashboard gắn badge **`tmux`** cho các pane `tmux`.
- **Interactive Terminal Engine + macOS/Linux Shell & `tmux` Parity:**
  - 6 công cụ terminal (`terminal_list`, `terminal_open`, `terminal_run`, `terminal_send_input`, `terminal_read_output`, `terminal_close`) hỗ trợ `powershell`, `cmd`, `zsh` (chống nhiễu Oh-My-Zsh), `bash`, `sh`, VS Code Shell Integration & Live Mirroring, `tmux` panes, POSIX process-group `SIGINT` khi gửi `ctrl+c`, bộ đệm vòng `128 KiB` `O(1)`-RAM, ANSI stripping và secret redaction.
- **Bảo mật 5 lớp mặc định (5-Layer Hub Defense):**
  - **Origin Guard (`403`):** Không dùng wildcard `*`, chỉ phản hồi cho `chrome-extension://` / `moz-extension://` / `safari-web-extension://` trên loopback.
  - **Auto-Paired Bearer Auth (`GET /v1/pair`):** Token 64-hex lưu quyền hạn chế trong `~/.gemini-enterprise-ide/hub-token`, kiểm tra `crypto.timingSafeEqual`, giới hạn brute-force `429`, chỉ gửi Bearer token tới loopback.
  - **Path & File Jail nâng cao:** Chặn NTFS ADS (`:`), symlink/junction, hardlink (`nlink > 1`) và tệp nhạy cảm (`.env`, `*.pem`, `*.key`, `.git`, `credentials.json`, `.npmrc`), `atomicWriteFile` + **UndoManager** (20 snapshot), Secret Redaction & Audit Log JSONL.
- **Streamable HTTP `/mcp` + Legacy `/sse` & Smart Head/Tail Truncation:**
  - Hỗ trợ song song **`POST /mcp`** (JSON-RPC 2.0 single/batch + SSE framing + `Mcp-Session-Id`) và **`GET /sse` / `POST /message`**, cắt gọn thông minh giữ **8,000 ký tự đầu + 15,000 ký tự cuối**.
- **Safe-Auto (3 mức thực thi) + Diff/Terminal/Editor Approve + 1-Click Undo:**
  - 3 chế độ **`Safe Auto`** (mặc định), **`Thủ công`**, **`Full Auto`**; nhãn `READ` / `WRITE`, nút **`Undo`** 1 chạm (`repo_undo_edit`), chẩn đoán 1 chạm (**Test Hub · Ghép nối Token · Bỏ qua thẻ cũ · Copy Prompt**).
- **25 công cụ cốt lõi + Hybrid `ripgrep` (`rg`) + Async FIFO Jobs + `O(N)` Shadow DOM + Powertools Dashboard:**
  - Gồm `repo_stat`, `repo_read_image`, `repo_patch_file`, `repo_move`, `repo_delete`, `repo_undo_edit`, `exec_tool` allowlist `O(1)`-RAM, 5 công cụ Async FIFO Jobs (`job_submit` / `job_wait` / `job_status` / `job_list` / `job_cancel`), hybrid **`ripgrep` (`rg`)**, `O(N)` Shadow DOM micro-cache, ProseMirror native paste, Strict Per-Account Tracking, 11 Browser Tools, Multi-MCP Aggregator & 7 Multi-Tab Swarm Tools.

---

## Cấu trúc mã nguồn & Build từ đầu (Build from Source — 3 OS)

```text
.
├── install.ps1                 # Windows one-line installer / updater / uninstaller (SHA256-verified)
├── install.sh                  # macOS & Linux one-line installer / updater / uninstaller (SHA256-verified, zero sudo)
├── .github/workflows/ci.yml    # 3-OS CI matrix (Ubuntu / macOS / Windows) + Chromium & Firefox MV3 builds
├── vscode-extension/           # All-in-One VS Code Extension (.vsix) + Standalone ge-hub Daemon (ge-hub.mjs)
├── browser-extension-src/      # Supper Assistant GE MV3 Extension (Chromium & Firefox, strictly business.gemini.google)
├── packaging/                  # build-release.mjs (cross-OS), build-team-bundle.ps1, Install.bat, Install.ps1, quick guide
├── LICENSE                     # GPL-3.0-or-later
├── LICENSE-UPSTREAM-MIT        # Upstream MIT license
└── THIRD_PARTY_NOTICES.txt     # Third-party dependency notices
```

```bash
# 1. Build, test & package Hub + Standalone ge-hub Daemon + VS Code Extension (.vsix)
cd vscode-extension
npm ci
npm run type-check
npm run build:daemon
node --experimental-strip-types --test src/hubSecurity.test.ts src/hubTerminals.test.ts src/editorAdapters.test.ts src/geHubDaemon.test.ts src/hubSwarmPool.test.ts src/mcpHub.test.ts
npm run package:vsix

# 2. Build Browser Extension — Chromium (dist/) & Firefox MV3 (dist-firefox/)
cd ../browser-extension-src
pnpm install --frozen-lockfile
pnpm run type-check
pnpm run build
CLI_CEB_FIREFOX=true pnpm run build:firefox

# 3. Package Cross-OS Release (.zip, .tar.gz, .vsix, ge-hub-v0.7.0.mjs, .xpi, checksums.sha256)
cd ..
node packaging/build-release.mjs --version 0.7.0
```

*(Trên Windows vẫn hỗ trợ lệnh quen thuộc `powershell -NoProfile -ExecutionPolicy Bypass -File .\packaging\build-team-bundle.ps1 -Version 0.7.0`.)*

---

## Ghi nhận nguồn gốc & Giấy phép (Attribution & License)

- Browser extension (`browser-extension-src/`) được phát triển dựa trên **[andrewngcanton-gif/MCP-SuperAssistant-G](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G)** theo giấy phép **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)** — xem [LICENSE](./LICENSE).
- Kế thừa từ dự án gốc **[srbhptl39/MCP-SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant)** theo giấy phép **MIT** — xem [LICENSE-UPSTREAM-MIT](./LICENSE-UPSTREAM-MIT).
- Toàn bộ thông báo giấy phép thư viện bên thứ ba nằm trong [THIRD_PARTY_NOTICES.txt](./THIRD_PARTY_NOTICES.txt).
