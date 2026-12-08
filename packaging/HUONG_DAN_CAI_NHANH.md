# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.9.0

Trọn gói **All-in-One đa hệ điều hành (Windows · macOS · Linux)** kết nối **VS Code** hoặc **mọi IDE/Editor (Vim, Neovim, JetBrains, Cursor, Zed, Terminal)** qua **`ge-hub` Daemon độc lập** tới cả **Gemini Enterprise (`https://business.gemini.google`)** lẫn **Gemini Web (`https://gemini.google.com`)** cùng browser extension **`Supper Assistant GE` v0.9.0** hỗ trợ cả **Chromium (Edge / Chrome / Brave / Arc)** và **Firefox MV3** (chỉ chạy đúng phạm vi 2 trang Gemini nêu trên, không ảnh hưởng các trang web khác).

## 1. Cài đặt 1 dòng theo hệ điều hành (SHA256-verified)

### Windows (PowerShell)

```powershell
# Chế độ tự động: có VS Code -> cài VSIX + ge-hub; không có VS Code -> tự chuyển Daemon mode
irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex

# Tuỳ chọn cho Vim / JetBrains / Terminal (Daemon + Task Scheduler + thêm repo sẵn):
$env:GEMINI_IDE_MODE='daemon'; $env:GEMINI_IDE_WORKSPACE='C:\code\my-app'; irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex

# Tuỳ chọn mở sẵn Firefox Debugging thay vì Edge:
$env:GEMINI_IDE_BROWSER='firefox'; irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex
```

*(Hoặc giải nén `GeminiEnterpriseIDE-v0.9.0.zip` và double-click **`Install.bat`** nếu cài offline trong mạng nội bộ.)*

### macOS (Apple Silicon / Intel) & Linux (x64 / arm64)

```bash
# Cài 1 dòng (tự động kiểm tra SHA256, zero sudo)
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash

# Cài riêng cho Vim / Neovim / JetBrains / Zed (Standalone Daemon + LaunchAgent/systemd)
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash -s -- --mode daemon --workspace ~/src/my-app

# Chưa cài sẵn Node >= 20? Tự động tải Node 22 portable vào ~/.local/share/gemini-enterprise-ide/node (không cần sudo):
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash -s -- --mode daemon --bootstrap-node
```

## 2. Nạp Browser Extension (`Supper Assistant GE` — phạm vi `business.gemini.google` & `gemini.google.com`)

### Edge / Chrome / Brave / Arc (Chromium MV3)
1. Mở **`edge://extensions/`** (hoặc **`chrome://extensions/`** / **`brave://extensions/`**).
2. Bật **Developer mode** → bấm **Load unpacked** → chọn đúng thư mục đã được cài sẵn:
   - **Windows:** `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`
   - **macOS:** `~/Library/Application Support/GeminiEnterpriseIDE/browser-extension`
   - **Linux:** `~/.local/share/gemini-enterprise-ide/browser-extension`

### Firefox MV3 (Firefox 121+)
1. Mở **`about:debugging#/runtime/this-firefox`** → bấm **Load Temporary Add-on...**.
2. Chọn file `manifest.json` trong thư mục **`browser-extension-firefox`**:
   - **Windows:** `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension-firefox\manifest.json`
   - **macOS:** `~/Library/Application Support/GeminiEnterpriseIDE/browser-extension-firefox/manifest.json`
   - **Linux:** `~/.local/share/gemini-enterprise-ide/browser-extension-firefox/manifest.json`
3. *(Trên Firefox Developer Edition / Nightly, bạn có thể nạp trực tiếp gói **`SupperAssistantGE-firefox-v0.9.0.xpi`** nằm ngay trong cùng thư mục dữ liệu.)*

### Khởi động nhanh sau khi nạp Extension
- **Với VS Code:** nhấn `Ctrl+Shift+P` (macOS: `Cmd+Shift+P`) → chạy **`Developer: Reload Window`**, sau đó bấm **`Gemini Chat`** ở thanh Status Bar góc dưới (trên Windows tự động **Auto-Snap 65/35** song song). Hoặc mở trực tiếp **`business.gemini.google`** / **`gemini.google.com`** ngay từ Popup của extension.
- **Với Daemon (`ge-hub`) không cần VS Code:**
  ```bash
  ge-hub workspace add /path/to/your/repo
  ge-hub start
  ge-hub status
  ge-hub open-chat
  ge-hub doctor
  ```

> **Gỡ cài đặt khi cần:**
> - **Windows:** `$env:GEMINI_IDE_UNINSTALL='1'; irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex` (hoặc `Install.bat -Uninstall`)
> - **macOS / Linux:** `curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash -s -- --uninstall`

## 3. Tính năng nổi bật trên v0.9.0 (Unthrottled Background Tabs · New-Chat Multi-Agent + Model Picker · Zero-Focus Parallel Browser · Fixed Composer Layout)

- **Sửa tràn khung Composer trên `business.gemini.google` & `gemini.google.com` (v0.9.0):**
  - **Overflow-Proof Flex Wrapping & Responsive MCP/Telemetry Controls:** Nút **MCP** và **Telemetry Pill** được thu gọn responsive (ẩn chỉ số phụ `t/s` trên màn hình hẹp), kèm quy tắc bọc flex chống tràn khung cho thanh công cụ composer giúp nút **`+`** và **`🎤`** luôn nằm gọn bên trong khung nhập liệu bo tròn (kể cả khi dùng chế độ layout `Native`).
- **Chạy nền không bị bóp xung (Unthrottled Background Tab Execution — v0.9.0):**
  - **Service-Worker `bgTimer` + `mcp-tab-bg-keepalive` + Web Locks:** Thay thế bộ hẹn giờ bị trình duyệt bóp xuống 1000ms khi tab ẩn bằng cổng kết nối **`mcp-tab-bg-keepalive`** tới Service Worker và **Web Locks**, kết hợp cơ chế chèn nội dung an toàn nền cho **ProseMirror** (`business.gemini.google`) và **Quill** (`gemini.google.com`). Gemini tiếp tục chạy MCP tool, nhận stream và tự động submit lượt mới mượt mà ngay cả khi bạn chuyển sang tab hoặc ứng dụng khác.
- **New-Chat Multi-Agent Orchestrator kèm Model Selection (v0.9.0):**
  - **Background Agent Pool Window & Collapsed Tab Group:** Khởi tạo nhiều tác tử **New Chat** độc lập bên trong một cửa sổ nền chuyên biệt (**Background Agent Pool Window**, mặc định — `mcp_swarm_window_mode: 'background-pool'`) hoặc gom gọn vào **Collapsed Tab Group** (`'collapsed-group'`) mà **không làm rối tab trên cửa sổ làm việc chính** và không cướp focus.
  - **Automatic Model Picker & `selectedModel` / `chatUrl` Tracking:** Hỗ trợ chọn model tự động trên cả **`business.gemini.google`** và **`gemini.google.com`** (`Auto` / `Gemini 2.5 Pro` / `Gemini 2.5 Flash` / `Thinking` / custom), đồng bộ **`selectedModel`** & **`chatUrl`** về Sidebar và Powertools Dashboard để theo dõi và bấm **Open Chat** mở lại bất kỳ hội thoại tác tử nào.
- **Zero-Interference Parallel Browser Control & `browser_parallel_run` (v0.9.0 · 12 Browser Tools):**
  - **Dedicated Background Agent Browser Window (`focused: false`):** Mở và điều khiển trang web trong cửa sổ Agent Browser nền riêng (`mcp_browser_background_mode` mặc định bật) mà không bao giờ cướp focus khỏi cửa sổ người dùng; hỗ trợ chụp ảnh tab nền qua **CDP `Page.captureScreenshot`** không cần chuyển tab.
  - **Per-Tab Mutex + Cross-Tab Parallel + Keyed Resource Barrier + `browser_parallel_run`:** Tuần tự hoá an toàn trên cùng một tab nhưng chạy song song 100% giữa các tab khác nhau cùng bộ lập lịch **Keyed Resource Barrier**; công cụ mới **`browser_parallel_run`** thực thi đồng thời tối đa **10 tab** trong một lệnh gọi.
- **Hyper Speed Engine (<200ms overhead) & 40 Built-in Hub Tools (v0.8.0):**
  - **Tool #40 `repo_read_files` (`READ`):** Đọc song song tối đa **20 tệp** trong một lệnh gọi duy nhất (tối đa 10 luồng đồng thời, hỗ trợ cắt dòng `startLine`/`endLine`, kiểm tra path-jail, chặn tệp nhạy cảm và tự che secret) — rút gọn mạnh số lượt khứ hồi khi AI khảo sát codebase.
  - **Single-Line Compact Call Format (~65% ít token gọi tool hơn):** Cú pháp gọi tool 1 dòng `{"tool":"repo_read_file","id":1,"args":{"path":"src/a.ts"}}` giữ **tương thích ngược 100%** với chuẩn JSONL 4 dòng cũ (`function_call_start`/`parameter`/`function_call_end`), giảm thời gian sinh token và nhận diện đóng khối chỉ sau **16–25ms**.
  - **Rust `rg --files` + mtime-Verified LRU Hot File Cache (`HubFastCache`) + HTTP Keep-Alive:** Liệt kê tệp nhanh gấp 5–20 lần nhờ native Rust `ripgrep` (tự động fallback Node BFS), cache tệp nóng kiểm tra `mtimeMs` + `size` (`<1ms` khi đọc lại, tự hủy cache ngay sau mọi lệnh ghi/patch/undo) và HTTP Keep-Alive 60s giảm chi phí bắt tay TCP.
  - **4 chế độ tốc độ (`Hyper` / `Turbo` / `Balanced` / `Careful`) & `maxReadConcurrency = 10`:** Mặc định **`Hyper`** (`<200ms` overhead, auto-execute ~25ms, coalesced submit ~100ms, settle ~50ms, hỗ trợ **Speculative Early Read Dispatch**), đổi nhanh giữa **`Hyper`**, **`Turbo`**, **`Balanced`** và **`Careful`** trên Sidebar Settings, Popup và Powertools Dashboard.
- **Đồng bộ phiên bản `v0.9.0` & Giao diện song ngữ EN / VI hoàn chỉnh:**
  - **Synchronized `v0.9.0` UI:** Phiên bản extension (`manifest.json`), Hub (`mcpHub`), CLI (`ge-hub`), Sidebar, Powertools Dashboard và Popup được đọc động và đồng bộ thống nhất **`v0.9.0`**, hiển thị rõ ràng trạng thái đồng bộ giữa Extension và Hub ngay trên thanh tiêu đề.
  - **Chuyển ngôn ngữ tức thì `EN | VI` (Live Sync):** Bấm chuyển **`EN | VI`** ngay trên header Sidebar, Settings, Powertools Dashboard hoặc Popup — đồng bộ thời gian thực qua `storage.local['mcp_ui_language']` trên mọi tab mà không cần tải lại trang.
- **Hỗ trợ song song Dual-Site (`gemini.google.com` + `business.gemini.google`) & Pro Chat Layout Optimizer:**
  - **Dual-Site Full Enterprise Parity:** Extension hoạt động mượt mà trên cả **Gemini Web (`gemini.google.com`)** lẫn **Gemini Enterprise (`business.gemini.google`)** với đầy đủ **First-Turn MCP Auto-Inject**, **Telemetry & Layout Pill**, **New-Chat Multi-Agent Runner**, nút mở nhanh 2 trang trong Popup và tuỳ chọn trang đích + model trên **Quick Parallel Fan-out**.
  - **Pro Chat Layout Optimizer (CSS-only an toàn cho Angular & Lit ShadowRoots):** Nới rộng cột hội thoại và thanh nhập liệu từ ~760px lên **`Pro Wide (1120px)`** (mặc định), **`Ultra Wide (1440px)`** hoặc trở về **`Native`** ngay lập tức qua `mcp_chat_layout_mode`, tối ưu hiển thị bảng nhiều cột, khối code và thẻ diff trên cả sáng lẫn tối.
- **Visual AI Cursor Overlay & W3C / Trusted CDP Browser Control:**
  - **Shadow DOM AI Cursor (`#mcp-ge-ai-cursor-host`):** Con trỏ SVG phát sáng trượt mượt tới phần tử mục tiêu (`Fast 130ms` / `Normal 260ms` / `Off`, tự bỏ qua animation khi tab ẩn để không kẹt 0ms), hỗ trợ đầy đủ `move`, `hover`, `click`, `click_at`, `double_click`, `right_click`, `drag`, React/Vue-safe `fill` và tuỳ chọn opt-in **Trusted CDP Input (`isTrusted=true`)** trên Chromium (Firefox MV3 tự fallback W3C DOM an toàn).
- **Hybrid Parallel Swarm (New-Chat Agents + Async Multi-CLI Pool):**
  - **New-Chat Browser Agent Swarm (tối đa 12 tab, mặc định 8):** Cửa sổ nền **Background Agent Pool** hoặc **Collapsed Tab Group**, chống ngủ tab, Auto Git Worktree, chọn trang đích (`business.gemini.google` / `gemini.google.com`), chọn **Model** từng tác tử và **`swarm_wait`** theo sự kiện.
  - **Async Multi-CLI Agent Pool (`claude` / `codex` / `gemini` / `agy`):** Chạy song song tới **10 CLI agent** cô lập bằng **Auto Git Worktree** (`.worktrees/swarm-<name>-<id>`), log ring buffer 256 KiB che secret, xem diff & merge an toàn (`swarm_cli_spawn`, `swarm_cli_wait`, `swarm_cli_status`, `swarm_cli_logs`, `swarm_cli_cancel`, `swarm_worktree_merge`) ngay trên **Unified Hybrid Swarm Console**.
- **Nền tảng đa hệ điều hành & Bảo mật 5 lớp (v0.4.0 – v0.8.0):**
  - Standalone **`ge-hub` Daemon** (0 `node_modules`, Windows/macOS/Linux), `project_diagnostics` & `editor_open_file` (VS Code, Cursor, Neovim RPC, JetBrains, Zed, Sublime), **Interactive Terminal Engine + `tmux`**, **5-Layer Security Hub** (Origin Guard `403`, Auto-Paired Bearer Auth, Path/File Jail, `atomicWriteFile` + UndoManager, Secret Redaction & Audit Log), **Streamable HTTP `/mcp` + `/sse`**, **Safe-Auto + 1-Click Undo**, **Async FIFO Jobs**, **12 Browser Tools**, **Multi-MCP Aggregator** và **Strict Per-Account Powertools Dashboard**.

## 4. Cách thêm nhiều repository tự động

- **Với VS Code:** Mở nhiều cửa sổ VS Code / Multi-root Workspace hoặc thêm thư mục mẹ vào Setting **`geminiIde.autoScanRoots`**.
- **Với `ge-hub` Daemon (mọi IDE):** Chạy `ge-hub workspace add /path/to/repo` hoặc thêm vào `workspaces` / `autoScanRoots` trong `~/.gemini-enterprise-ide/config.json` — Hub tự nạp ngay lập tức.

## 5. Mẹo cho IT / Team Lead (Triển khai đa nền tảng cho cả công ty)

- Đẩy `browser-extension/` lên **Edge Add-ons Store** / **Chrome Web Store** (*Private*) hoặc phân phối `SupperAssistantGE-firefox-v0.9.0.xpi` qua Firefox Enterprise Policy (`ExtensionSettings`) và Chromium `ExtensionInstallForcelist`.
- Mỗi dev chỉ cần cài 1 file **`gemini-enterprise-ide-0.9.0.vsix`** (nếu dùng VS Code) hoặc 1 file **`ge-hub-v0.9.0.mjs`** (nếu dùng Vim/Neovim/JetBrains/Zed trên Windows/macOS/Linux)!
