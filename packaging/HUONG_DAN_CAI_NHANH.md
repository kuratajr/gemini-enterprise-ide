# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.6.0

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

*(Hoặc giải nén `GeminiEnterpriseIDE-v0.6.0.zip` và double-click **`Install.bat`** nếu cài offline trong mạng nội bộ.)*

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
3. *(Trên Firefox Developer Edition / Nightly, bạn có thể nạp trực tiếp gói **`SupperAssistantGE-firefox-v0.6.0.xpi`** nằm ngay trong cùng thư mục dữ liệu.)*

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

## 3. Tính năng nổi bật trên v0.6.0 (33 Built-in Tools · Multi-OS · Any-IDE · Firefox)

- **Standalone `ge-hub` Daemon & CLI (không cần VS Code):**
  - Chạy trọn bộ **33 built-in tools** bằng 1 file duy nhất `ge-hub.mjs` (0 `node_modules`) trên **Windows, macOS và Linux**, tự lưu cấu hình tại `~/.gemini-enterprise-ide/config.json` (hot-reload không cần restart Hub).
  - Hỗ trợ đăng ký dịch vụ chạy nền tự động theo OS: **LaunchAgent** (`macOS`), **`systemd --user`** (`Linux`) và **Task Scheduler `GeminiEnterpriseIDE-Hub`** (`Windows`) qua `ge-hub install-service` / `uninstall-service`.
- **Editor-Agnostic Tools mới (`project_diagnostics` & `editor_open_file`) — tổng 33 Built-in Tools:**
  - **`project_diagnostics`** (`READ`, tự chạy trong `Safe Auto`): tự động lấy lỗi từ VS Code Bridge (nếu đang mở) → **Neovim RPC** (nếu đã cấu hình `nvimSocket`) → tự động chạy **CLI Diagnostics** theo dự án (`tsc` cho TypeScript, `ruff` cho Python, `go vet` cho Go, `cargo check` cho Rust).
  - **`editor_open_file`** (`WRITE`, hiện thẻ duyệt `OPEN IN EDITOR`): mở file đúng dòng/cột trên **VS Code, Cursor, Neovim, JetBrains (`idea`/`webstorm`/`pycharm`), Zed hoặc Sublime** (`vscode_get_diagnostics` và `vscode_open_file` cũng tự fallback mượt khi không mở VS Code).
- **Tích hợp Neovim RPC & `tmux` Observer (macOS / Linux):**
  - **Neovim RPC:** khởi chạy Neovim với socket lắng nghe để Gemini đọc buffer, vị trí con trỏ và chẩn đoán LSP trực tiếp:
    ```bash
    nvim --listen /tmp/nvim.sock
    ge-hub config set editor nvim
    ge-hub config set nvimSocket /tmp/nvim.sock
    ```
  - **`tmux` Observer:** trên macOS/Linux, 6 công cụ Terminal (`terminal_list`, `terminal_read_output`, `terminal_send_input`, `terminal_run`...) tự động nhận diện các pane **`tmux-%*`**, bóc mã màu ANSI, che secret và hiển thị nhãn **`tmux`** trên Live Terminals Dashboard & Safe-Auto Preview.
- **Hỗ trợ Firefox MV3 & Giao diện thích ứng OS / Host Mode:**
  - Extension tương thích song song **Chrome / Edge / Brave / Arc / Firefox MV3** (`extApi` Promise/callback shim, CSP nghiêm ngặt không inline script/style/`innerHTML`).
  - Sidebar, Popup và Powertools Dashboard hiển thị rõ **Host Mode** (`Daemon` / `VS Code`), **OS / Arch**, **Active Editor**, **Browser** và nút **`Hub Daemon`** khi chạy không qua VS Code.
- **Nền tảng cốt lõi từ v0.4.0 – v0.5.0 được giữ nguyên & nâng cấp:**
  - **Interactive Terminal Engine (6 tools + `zsh`/`bash`/`powershell`/`cmd`/`tmux`):** ring buffer `128 KiB` `O(1)`-RAM, `ctrl+c` POSIX process-group SIGINT, VS Code Shell Integration & Live Mirroring.
  - **5-Layer Security Hub:** Origin Guard (`403`, không wildcard `*`), Auto-Paired Bearer Auth (`GET /v1/pair`, `timingSafeEqual`, giới hạn `429`), Path/File Jail (`.env`/keys/`.git`/symlink/hardlink/NTFS ADS), `atomicWriteFile` + **UndoManager**, Secret Redaction & Audit Log JSONL.
  - **Streamable HTTP `/mcp` + `/sse`**, **Safe-Auto + Diff/Terminal/Editor Approval + 1-Click Undo**, **Hybrid `ripgrep` (`rg`)**, **Async FIFO Jobs (5 tools)**, **`O(N)` Shadow DOM**, **11 Browser Tools**, **Multi-MCP Aggregator**, **Multi-Agent Swarm** và **Strict Per-Account Powertools Dashboard**.

## 4. Cách thêm nhiều repository tự động

- **Với VS Code:** Mở nhiều cửa sổ VS Code / Multi-root Workspace hoặc thêm thư mục mẹ vào Setting **`geminiIde.autoScanRoots`**.
- **Với `ge-hub` Daemon (mọi IDE):** Chạy `ge-hub workspace add /path/to/repo` hoặc thêm vào `workspaces` / `autoScanRoots` trong `~/.gemini-enterprise-ide/config.json` — Hub tự nạp ngay lập tức.

## 5. Mẹo cho IT / Team Lead (Triển khai đa nền tảng cho cả công ty)

- Đẩy `browser-extension/` lên **Edge Add-ons Store** / **Chrome Web Store** (*Private*) hoặc phân phối `SupperAssistantGE-firefox-v0.6.0.xpi` qua Firefox Enterprise Policy (`ExtensionSettings`) và Chromium `ExtensionInstallForcelist`.
- Mỗi dev chỉ cần cài 1 file **`gemini-enterprise-ide-0.6.0.vsix`** (nếu dùng VS Code) hoặc 1 file **`ge-hub-v0.6.0.mjs`** (nếu dùng Vim/Neovim/JetBrains/Zed trên Windows/macOS/Linux)!
