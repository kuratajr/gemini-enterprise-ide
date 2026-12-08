# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.11.0

Trọn gói **All-in-One đa hệ điều hành (Windows · macOS · Linux)** kết nối **VS Code** hoặc **mọi IDE/Editor (Vim, Neovim, JetBrains, Cursor, Zed, Terminal)** qua **`ge-hub` Daemon độc lập** tới cả **Gemini Enterprise (`https://business.gemini.google`)** lẫn **Gemini Web (`https://gemini.google.com`)** cùng browser extension **`Supper Assistant GE` v0.11.0** hỗ trợ cả **Chromium (Edge / Chrome / Brave / Arc)** và **Firefox MV3** (chỉ chạy đúng phạm vi 2 trang Gemini nêu trên, không ảnh hưởng các trang web khác).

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

*(Hoặc giải nén `GeminiEnterpriseIDE-v0.11.0.zip` và double-click **`Install.bat`** nếu cài offline trong mạng nội bộ.)*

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
3. *(Trên Firefox Developer Edition / Nightly, bạn có thể nạp trực tiếp gói **`SupperAssistantGE-firefox-v0.11.0.xpi`** nằm ngay trong cùng thư mục dữ liệu.)*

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

## 3. Tính năng nổi bật trên v0.11.0 (Native Multi-Task Agents Sidebar + Live Chat Drawer · Multi-Account Auth Fix · Background CPU & DOM Optimization)

- **Multi-Account Auth Fix & Phát hiện `auth_required` an toàn (v0.11.0):**
  - **Bảo toàn đầy đủ tham số phiên đa tài khoản (`csesidx` / `authuser` / `login_hint` / `pli`) + `accountEmail` Fallback:** Khi khởi chạy các tác tử **New Chat**, extension giữ nguyên cả đường dẫn tenant/tài khoản (`/home/cid/<cid>`, `/cid/<cid>`, `/u/<n>/home/cid/<cid>`, `/u/<n>/app`) lẫn các tham số truy vấn `csesidx`, `authuser`, `login_hint`, `pli`; nếu URL gốc không chứa `csesidx` hay `authuser`, extension tự động gắn `authuser=<accountEmail>` từ tài khoản đang đăng nhập để tránh bị văng sang trang chọn tài khoản `auth.business.gemini.google`.
  - **Phát hiện trạng thái `auth_required` không làm gián đoạn tài khoản đã đăng nhập:** Nếu tab tác tử bị chuyển hướng sang trang đăng nhập/chọn tài khoản (`auth.business.gemini.google` hoặc `accounts.google.com`), tác tử tự động chuyển sang trạng thái cảnh báo **`auth_required`** (không tự bấm vào trang xác thực và không ảnh hưởng các tác tử đã đăng nhập), hiển thị nút **`Focus to Sign In`** (`Mở chọn tài khoản`) trên Sidebar/Drawer/Dashboard và tự phục hồi về `working` ngay sau khi bạn chọn tài khoản.
- **Native Live Multi-Task Agents Sidebar & Click-to-Inspect Live Chat Drawer (v0.11.0):**
  - **Gắn trực tiếp ngay dưới mục `Agents` trên thanh điều hướng trái của Gemini:** Hiển thị khu vực **Live Multi-Task Agents** (`Tác vụ Agents`) bằng ShadowRoot cô lập an toàn cho cả Lit (`business.gemini.google`) lẫn Angular (`gemini.google.com`), tự động thu gọn thành pill góc dưới trái khi thanh điều hướng đóng. Hợp nhất cả tác tử **New Chat** lẫn **Hub CLI Agents**, kèm nút tạo nhanh `+` và **`Stop All`**.
  - **Click-to-Inspect Live Chat Drawer (song ngữ EN / VI):** Bấm vào bất kỳ tác tử nào để mở ngăn kéo theo dõi **tiến độ stream trực tiếp** theo thời gian thực (`livePreview` & `currentActivity` qua `mcp:swarm-worker-progress`, tự dừng refresh khi tab ẩn), gửi chỉ đạo tiếp nối trực tiếp (**Follow-up** qua `mcp:swarm-post`), mở thẳng cuộc hội thoại thật (**`Open Chat`**) hoặc dừng tác tử (**`Stop`**) mà không cần chuyển tab.
- **Tối ưu CPU nền & Shadow DOM sâu hơn (v0.11.0):**
  - **`geTelemetry` Adaptive / Hidden-Pause Polling:** Chuyển chu kỳ đo telemetry sang nhịp thích ứng (`450ms` khi đang stream / `5000ms` khi nhàn rỗi) và **tạm dừng hoàn toàn quét DOM khi tab ẩn ở trạng thái nhàn rỗi** (`visibilityState === 'hidden'`), tự khôi phục qua `visibilitychange`, giảm ~70% tải CPU nền.
  - **250ms Shadow DOM Cache TTL:** Nâng TTL bộ nhớ đệm ShadowRoot trong `shadowDomTraversal` lên **`250ms`** (tự hủy ngay khi có ShadowRoot mới được gắn) và giảm cấp phát mảng/Set tạm thời.
- **Minimized New-Chat Agent Pool & Bảo toàn nguyên vẹn URL Tenant / Account (v0.10.0 – v0.11.0):**
  - **Exact `/home/cid/<cid>` & `/u/<n>/app` URL Preservation:** Mọi tác tử **New Chat** được khởi tạo song song kế thừa chính xác URL tenant **`/home/cid/<cid>`** (trên `business.gemini.google`) và tài khoản **`/u/<n>/app`** (trên `gemini.google.com`) từ phiên hiện tại — hiển thị trực tiếp trong danh sách **`Recent`** của Gemini mà không bị văng về tài khoản mặc định.
  - **Zero Popup Windows + Optional `autoCloseOnDone`:** Các tác tử chạy gọn trong cửa sổ **Minimized New-Chat Agent Pool** ở chế độ thu nhỏ (hoặc **Collapsed Tab Group**), **không bật cửa sổ popup che màn hình**, hỗ trợ tùy chọn **`autoCloseOnDone`** tự động đóng tab sau khi hoàn tất.
  - **Crystal-Clear Prompt Routing (`swarm_spawn_workers` vs `browser_parallel_run`):** Tách biệt rạch ròi hướng dẫn định tuyến tool ngay cả khi Hub offline: gọi **`swarm_spawn_workers` + `swarm_wait`** cho mọi tác vụ tạo nhiều tác tử AI **New Chat** độc lập, và chỉ dùng **`browser_parallel_run`** để mở/đọc/tương tác song song các trang web thường.
- **Extreme Speed Pipeline — Chuỗi tối ưu tốc độ tối đa từ trình duyệt tới `ge-hub` (v0.10.0):**
  - **Event-Driven `browser_parallel_run`:** Bổ sung tuỳ chọn **`waitUntil: 'none' | 'domcontentloaded'`** và cơ chế **`waitInPage` bằng `MutationObserver`** theo sự kiện thay cho polling mù, giảm tối đa độ trễ chờ tải trang khi chạy đồng thời tới 10 tab.
  - **Zero-Delay Synchronous ProseMirror Paste Check & MutationObserver Hydration:** Kiểm tra dán nội dung ProseMirror đồng bộ 0ms, kết hợp **`MutationObserver`** nạp tức thì **Model Picker / Editor / Tool hydration** thay cho các vòng chờ cố định.
  - **Batch Result Insertion & `Hyper` `10ms / 45ms / 25ms` Timings:** Gộp toàn bộ kết quả tool chạy song song vào **1 lần ghi DOM duy nhất (Batch Result Insertion)** và tinh chỉnh preset mặc định **`Hyper`** xuống **`10ms` auto-execute / `45ms` coalesced submit / `25ms` settle**.
  - **Cached `rg` Lookup + Directory Listing Cache trong `ge-hub`:** Cache đường dẫn binary `rg` theo `PATH` (TTL 5s, tự hủy khi đổi `PATH` và bỏ qua khi có override) cùng **mtime-validated Directory Listing Cache** trong `HubFastCache` (TTL 2000ms, LRU 32 mục, tự hủy ngay trên `repo_write_file` / `repo_patch_file` / `repo_move` / `repo_delete` / `repo_undo_edit` / `vscode_apply_edit` / `stop()`), đưa các lệnh `repo_list_files` lặp lại về **< 0.5ms**.
- **Chạy nền không bị bóp xung, Composer chống tràn & Parallel Browser (v0.9.0):**
  - **Overflow-Proof Flex Wrapping & Unthrottled Background Tabs:** Nút **MCP** và **Telemetry Pill** responsive giữ **`+`** và **`🎤`** gọn trong khung composer; Service-Worker `bgTimer` + `mcp-tab-bg-keepalive` + Web Locks + chèn ProseMirror/Quill an toàn nền giúp tab ẩn không bị Chrome/Edge bóp xuống 1000ms.
  - **Zero-Focus Parallel Browser Control (12 Browser Tools):** Cửa sổ nền `focused: false`, chụp ảnh tab nền qua **CDP `Page.captureScreenshot`**, Per-Tab Mutex + Cross-Tab Parallel + Keyed Resource Barrier và `browser_parallel_run` (tối đa 10 tab).
- **Hyper Speed Engine & 40 Built-in Hub Tools (v0.8.0 – v0.11.0):**
  - **Tool #40 `repo_read_files` (`READ`) & Single-Line Compact Call Format (~65% ít token gọi tool hơn):** Đọc song song tới **20 tệp** (10 luồng đồng thời, cắt dòng, path-jail, che secret); cú pháp gọi tool 1 dòng tương thích ngược 100% với JSONL 4 dòng cũ.
  - **Rust `rg --files` + mtime-Verified LRU `HubFastCache` (File + Dir List) + HTTP Keep-Alive:** Liệt kê tệp siêu nhanh qua cached `rg` (fallback Node BFS), đọc lại file nóng `<1ms` và liệt kê thư mục lặp lại `<0.5ms`.
  - **4 chế độ tốc độ (`Hyper` / `Turbo` / `Balanced` / `Careful`) & `maxReadConcurrency = 10`:** Mặc định **`Hyper`** (`10ms/45ms/25ms` với **Speculative Early Read Dispatch** & **Batch Result Insertion**), chuyển nhanh trên Sidebar Settings, Popup và Powertools Dashboard.
- **Đồng bộ phiên bản `v0.11.0` & Giao diện song ngữ EN / VI hoàn chỉnh:**
  - **Synchronized `v0.11.0` UI:** Phiên bản extension (`manifest.json`), Hub (`mcpHub`), CLI (`ge-hub`), Native Multi-Task Agents Sidebar, Live Chat Drawer, Powertools Dashboard và Popup đồng bộ thống nhất **`v0.11.0`** và đọc động trực tiếp từ manifest.
  - **Chuyển ngôn ngữ tức thì `EN | VI` (Live Sync):** Bấm chuyển **`EN | VI`** ngay trên header Sidebar, Settings, Powertools Dashboard hoặc Popup — đồng bộ thời gian thực qua `storage.local['mcp_ui_language']` không cần tải lại trang.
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

- Đẩy `browser-extension/` lên **Edge Add-ons Store** / **Chrome Web Store** (*Private*) hoặc phân phối `SupperAssistantGE-firefox-v0.11.0.xpi` qua Firefox Enterprise Policy (`ExtensionSettings`) và Chromium `ExtensionInstallForcelist`.
- Mỗi dev chỉ cần cài 1 file **`gemini-enterprise-ide-0.11.0.vsix`** (nếu dùng VS Code) hoặc 1 file **`ge-hub-v0.11.0.mjs`** (nếu dùng Vim/Neovim/JetBrains/Zed trên Windows/macOS/Linux)!
