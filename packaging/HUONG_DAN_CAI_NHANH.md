# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.7.0

Trọn gói **All-in-One đa hệ điều hành (Windows · macOS · Linux)** kết nối **VS Code** hoặc **mọi IDE/Editor (Vim, Neovim, JetBrains, Cursor, Zed, Terminal)** qua **`ge-hub` Daemon độc lập** tới **Gemini Enterprise (`https://business.gemini.google`)** cùng browser extension **`Supper Assistant GE`** hỗ trợ cả **Chromium (Edge / Chrome / Brave / Arc)** và **Firefox MV3** (chỉ chạy duy nhất trên `business.gemini.google`, không ảnh hưởng các trang web khác).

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

*(Hoặc giải nén `GeminiEnterpriseIDE-v0.7.0.zip` và double-click **`Install.bat`** nếu cài offline trong mạng nội bộ.)*

### macOS (Apple Silicon / Intel) & Linux (x64 / arm64)

```bash
# Cài 1 dòng (tự động kiểm tra SHA256, zero sudo)
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash

# Cài riêng cho Vim / Neovim / JetBrains / Zed (Standalone Daemon + LaunchAgent/systemd)
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash -s -- --mode daemon --workspace ~/src/my-app

# Chưa cài sẵn Node >= 20? Tự động tải Node 22 portable vào ~/.local/share/gemini-enterprise-ide/node (không cần sudo):
curl -fsSL https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.sh | bash -s -- --mode daemon --bootstrap-node
```

## 2. Nạp Browser Extension (`Supper Assistant GE` — phạm vi chỉ `business.gemini.google`)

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
3. *(Trên Firefox Developer Edition / Nightly, bạn có thể nạp trực tiếp gói **`SupperAssistantGE-firefox-v0.7.0.xpi`** nằm ngay trong cùng thư mục dữ liệu.)*

### Khởi động nhanh sau khi nạp Extension
- **Với VS Code:** nhấn `Ctrl+Shift+P` (macOS: `Cmd+Shift+P`) → chạy **`Developer: Reload Window`**, sau đó bấm **`Gemini Chat`** ở thanh Status Bar góc dưới (trên Windows tự động **Auto-Snap 65/35** song song).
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

## 3. Tính năng nổi bật trên v0.7.0 (39 Built-in Tools · Turbo MCP · Visual AI Cursor · Hybrid 10-Agent Swarm)

- **Turbo Fast MCP Pipeline (giảm độ trễ chết từ ~8.7s xuống <0.8s):**
  - **Zero-Lookup Core Index:** Bộ nén hướng dẫn nhận diện đầy đủ tiền tố `repo_`, `terminal_`, `git_`, `vscode_`, `job_`, `swarm_`, `project_`, `editor_`, `browser_` và đưa thẳng các công cụ cốt lõi trong nhóm **39 IDE/Swarm Hub Tools + Browser Tools** kèm chữ ký tham số ngắn gọn vào Core Index — AI gọi trực tiếp ngay từ lượt đầu mà không tốn thêm vòng `tool_lookup`.
  - **Parallel Read/Write Barrier Scheduler (`ToolExecBarrierScheduler`):** Các lệnh chỉ đọc (`READ`, tối đa 6 luồng song song) chạy đồng thời ngay trong một lượt trả lời; khi gặp lệnh ghi hoặc thực thi (`WRITE` / `EXEC`), hàng rào đồng bộ (barrier) chờ các lệnh đọc trước đó hoàn tất rồi chạy tuần tự an toàn, đồng thời tự động hướng dẫn AI gom nhiều lệnh đọc thành một batch.
  - **3 chế độ tốc độ (`Turbo` / `Balanced` / `Careful`):** Mặc định **`Turbo`** (`0s` delay, auto-execute ~80ms, coalesced submit ~250ms, settle ~120ms, debounce stream 25ms) cắt độ trễ chờ giữa các lượt tool từ **~8.7s xuống <0.8s**; đổi nhanh sang **`Balanced`** (`0.3s` / `0.2s` / `0.5s`) hoặc **`Careful`** (`2s` / `2s` / `2s`) tại Sidebar Settings, Popup hoặc Powertools Dashboard kèm đo độ trễ trực tiếp.
- **Visual AI Cursor Overlay & W3C / Trusted CDP Browser Control:**
  - **Shadow DOM AI Cursor (`#mcp-ge-ai-cursor-host`):** Hiển thị con trỏ SVG phát sáng trượt mượt tới phần tử mục tiêu cùng huy hiệu thao tác (`AI · click`, `AI · fill`, `AI · hover`, `AI · drag`...), khung highlight phần tử, hiệu ứng sóng click (ripple) và tự mờ sau 1.5s nhàn rỗi; hỗ trợ bật/tắt **Fast (130ms) / Normal (260ms) / Off** ngay trên Settings, Dashboard và Popup, cùng tuỳ chọn `includeCursor: false` trên `browser_screenshot_tab`.
  - **Điều khiển chuột tọa độ & React/Vue-Safe Fill:** Mở rộng `browser_interact_tab` với đầy đủ hành động `move`, `hover`, `click`, `click_at`, `double_click`, `right_click`, `drag` (theo tọa độ `x`/`y` → `toX`/`toY` hoặc `toIndex`/`toSelector`), phát đầy đủ chuỗi sự kiện W3C (`pointerover` → `pointermove` → `pointerdown`/`mousedown` → `focus` → `pointerup`/`mouseup` → `click`/`dblclick`/`contextmenu`); lệnh `fill` dùng native prototype value setter (`HTMLInputElement`/`HTMLTextAreaElement`) + `InputEvent` nên cập nhật chuẩn cả React, Vue, Angular, Lit và `contenteditable`.
  - **Tuỳ chọn Trusted CDP Input (`isTrusted=true` trên Chrome/Edge):** Chế độ opt-in (mặc định tắt) sử dụng `optional_permissions: ["debugger"]` (`Input.dispatchMouseEvent`) trên Chromium (Edge/Chrome/Brave/Arc) với tự ngắt `debugger` sau 15s nhàn rỗi và fallback tự động về W3C DOM khi cần; **Firefox MV3** giữ fallback W3C DOM an toàn (không xin quyền `debugger`).
- **Hybrid 10-Agent Parallel Swarm (Browser Tab Swarm + Async Multi-CLI Pool):**
  - **Browser Tab Swarm nâng cấp (tối đa 12 tab Gemini Enterprise, mặc định 8):** Hỗ trợ mở cửa sổ Swarm riêng (`dedicatedWindow: true`), chống ngủ/hủy tab (`autoDiscardable: false`, keepalive port `mcp-swarm-worker-keepalive`, hỗ trợ Tab Group trên Chromium), tự tạo Git Worktree (`autoWorktree: true`) và công cụ mới **`swarm_wait`** (`waitFor: 'any' | 'all' | 'message'`) đánh thức tức thì theo sự kiện không cần poll.
  - **Async Multi-CLI Agent Pool (6 công cụ Hub mới — `claude` / `codex` / `gemini` / `agy`):** Chạy song song tới **10 CLI agent** (mặc định `geminiIde.maxCliSwarmWorkers = 6`, tối đa `10`) với **Auto Git Worktree isolation** (`.worktrees/swarm-<name>-<id>` trên nhánh `swarm/<name>-<id>`), log ring buffer 256 KiB có che secret, kiểm tra diff trước khi merge và tự động `git merge --abort` giữ nguyên worktree nếu gặp xung đột.
  - **6 công cụ Swarm CLI mới (tổng 39 Built-in Hub Tools):** **`swarm_cli_spawn`**, **`swarm_cli_wait`**, **`swarm_cli_status`**, **`swarm_cli_logs`**, **`swarm_cli_cancel`**, **`swarm_worktree_merge`** (`action: 'review' | 'merge'`, `strategy: 'merge' | 'squash'`, `cleanup`), đồng thời bổ sung `gemini` vào `swarm_dispatch_cli` và liệt kê các CLI đã cài trong `ge-hub doctor`.
  - **Unified Hybrid Swarm Console trên Powertools Dashboard & Popup:** Theo dõi chung cả **Browser Tab Workers (`GE Tab`)** và **Hub CLI Pool Agents (`claude` / `codex` / `gemini` / `agy`)** trong một bảng trực tiếp (trạng thái, engine, model, nhánh worktree, `gitDiffStat`), hỗ trợ **Focus Tab**, xem **Logs / Diff** trong drawer an toàn CSP, **Merge Worktree**, **Stop / Stop All Swarm** và form **Quick Parallel Fan-out** (2–10 agent + Auto-Worktree trong 1 chạm).
- **Standalone `ge-hub` Daemon & Any-IDE Architecture (Windows · macOS · Linux):**
  - Chạy trọn bộ **39 built-in tools** bằng 1 file duy nhất `ge-hub.mjs` (0 `node_modules`) trên **Windows, macOS và Linux**, hot-reload cấu hình tại `~/.gemini-enterprise-ide/config.json` và hỗ trợ dịch vụ nền **LaunchAgent** (`macOS`), **`systemd --user`** (`Linux`), **Task Scheduler `GeminiEnterpriseIDE-Hub`** (`Windows`) qua `ge-hub install-service` / `uninstall-service`.
  - **Editor-Agnostic (`project_diagnostics` & `editor_open_file`), Neovim RPC & `tmux` Observer:**
    - `project_diagnostics` (`READ`): tự động fallback **VS Code Bridge → Neovim RPC → CLI Diagnostics** (`tsc`, `ruff`, `go vet`, `cargo check`).
    - `editor_open_file` (`WRITE`): mở file đúng dòng/cột trên **VS Code, Cursor, Neovim, JetBrains, Zed, Sublime**; hỗ trợ kết nối `nvim --listen /tmp/nvim.sock` (`ge-hub config set editor nvim` / `nvimSocket`) và tự động nhận diện các pane **`tmux-%*`** trên macOS/Linux.
- **Nền tảng cốt lõi từ v0.4.0 – v0.6.0 được giữ nguyên & nâng cấp:**
  - **Firefox MV3 + Chromium MV3** (`extApi` shim, CSP nghiêm ngặt không inline script/style/`innerHTML`, giao diện thích ứng OS & Host Mode `Daemon`/`VS Code`).
  - **Interactive Terminal Engine (6 tools + `zsh`/`bash`/`powershell`/`cmd`/`tmux`):** ring buffer `128 KiB` `O(1)`-RAM, `ctrl+c` POSIX process-group SIGINT, VS Code Shell Integration & Live Mirroring.
  - **5-Layer Security Hub:** Origin Guard (`403`, không wildcard `*`), Auto-Paired Bearer Auth (`GET /v1/pair`, `timingSafeEqual`, giới hạn `429`), Path/File Jail (`.env`/keys/`.git`/symlink/hardlink/NTFS ADS), `atomicWriteFile` + **UndoManager**, Secret Redaction & Audit Log JSONL.
  - **Streamable HTTP `/mcp` + `/sse`**, **Safe-Auto + Diff/Terminal/Editor Approval + 1-Click Undo**, **Hybrid `ripgrep` (`rg`)**, **Async FIFO Jobs (5 tools)**, **`O(N)` Shadow DOM**, **11 Browser Tools**, **Multi-MCP Aggregator** và **Strict Per-Account Powertools Dashboard**.

## 4. Cách thêm nhiều repository tự động

- **Với VS Code:** Mở nhiều cửa sổ VS Code / Multi-root Workspace hoặc thêm thư mục mẹ vào Setting **`geminiIde.autoScanRoots`**.
- **Với `ge-hub` Daemon (mọi IDE):** Chạy `ge-hub workspace add /path/to/repo` hoặc thêm vào `workspaces` / `autoScanRoots` trong `~/.gemini-enterprise-ide/config.json` — Hub tự nạp ngay lập tức.

## 5. Mẹo cho IT / Team Lead (Triển khai đa nền tảng cho cả công ty)

- Đẩy `browser-extension/` lên **Edge Add-ons Store** / **Chrome Web Store** (*Private*) hoặc phân phối `SupperAssistantGE-firefox-v0.7.0.xpi` qua Firefox Enterprise Policy (`ExtensionSettings`) và Chromium `ExtensionInstallForcelist`.
- Mỗi dev chỉ cần cài 1 file **`gemini-enterprise-ide-0.7.0.vsix`** (nếu dùng VS Code) hoặc 1 file **`ge-hub-v0.7.0.mjs`** (nếu dùng Vim/Neovim/JetBrains/Zed trên Windows/macOS/Linux)!
