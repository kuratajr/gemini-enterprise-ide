# Gemini Enterprise IDE

Trọn gói **All-in-One đa nền tảng (Windows · macOS · Linux)** kết nối **VS Code** hoặc **bất kỳ IDE/Editor nào (Vim, Neovim, JetBrains, Cursor, Zed, Sublime, Terminal)** qua **`ge-hub` Daemon độc lập** tới cả **Gemini Enterprise (`https://business.gemini.google`)** lẫn **Gemini Web (`https://gemini.google.com`)** với browser extension **`Supper Assistant GE` v0.11.0** hỗ trợ cả **Chromium (Edge / Chrome / Brave / Arc)** và **Firefox MV3** (chỉ chạy đúng phạm vi 2 trang Gemini nêu trên, không ảnh hưởng các trang web khác).

> **Multi-OS, Any-IDE & Multi-Browser Bridge for Gemini (`business.gemini.google` + `gemini.google.com`) — v0.11.0** · **Multi-Account Auth Fix** (`csesidx` / `authuser` / `login_hint` / `pli` query preservation + `accountEmail` fallback + safe `auth_required` redirect detection without interrupting signed-in accounts), **Native Live Multi-Task Agents** mounted right below `Agents` on Gemini's left sidebar with **Click-to-Inspect Live Chat Drawer** (view live streamed progress, send direct follow-ups, open real chat, or stop agents in EN/VI), **Background CPU & DOM Optimization** (`geTelemetry` adaptive/hidden-pause polling + 250ms Shadow DOM cache TTL), **Minimized New-Chat Agent Pool** preserving exact `/home/cid/<cid>` tenant & `/u/<n>/app` account URLs, **Extreme Speed Pipeline** (event-driven `browser_parallel_run`, zero-delay ProseMirror paste check, **Batch Result Insertion**, `Hyper` **`10ms/45ms/25ms`**, **cached `rg` + mtime-validated Directory Listing Cache** in `ge-hub`), **Fixed Composer Layout**, **Unthrottled Background Tab Execution**, **Zero-Interference Parallel Browser Control (12 Browser Tools)**, **40 Built-in Hub Tools**, **Synchronized `v0.11.0` UI**, **Full EN/VI Bilingual Interface**, **Dual-Site Support**, **Pro Chat Layout Optimizer**, Visual AI Cursor Overlay, Async Multi-CLI Swarm Pool (`claude`/`codex`/`gemini`/`agy` + Auto Git Worktree), Standalone `ge-hub` Daemon, Firefox MV3 + Chromium MV3, `tmux` Observer, Neovim RPC + Auto CLI Diagnostics, Interactive Terminal Engine, 5-Layer Security Hub, Streamable HTTP `/mcp`, Safe-Auto + 1-Click Undo, Async FIFO Jobs, Multi-MCP Aggregator, and Per-Account Powertools Dashboard.

---

## Cài đặt / Cập nhật 1 dòng (One-Line Install / Update)

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex
```

- Tự động xác thực **SHA256** qua `checksums.sha256`, cài `ge-hub` vào `%LOCALAPPDATA%\GeminiEnterpriseIDE\bin`, staging sẵn cả **`browser-extension`** (Edge/Chrome/Brave/Arc) và **`browser-extension-firefox` + `.xpi`** (Firefox MV3).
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

### Nạp Browser Extension (`Supper Assistant GE` v0.11.0)

1. **Chrome / Edge / Brave / Arc:** mở `edge://extensions/` hoặc `chrome://extensions/` → bật **Developer mode** → bấm **Load unpacked** → chọn thư mục `browser-extension`:
   - Windows: `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`
   - macOS: `~/Library/Application Support/GeminiEnterpriseIDE/browser-extension`
   - Linux: `~/.local/share/gemini-enterprise-ide/browser-extension`
2. **Firefox MV3 (Firefox 121+):** mở `about:debugging#/runtime/this-firefox` → bấm **Load Temporary Add-on...** → chọn `browser-extension-firefox/manifest.json` (hoặc cài trực tiếp file `SupperAssistantGE-firefox-v0.11.0.xpi` trên Firefox Developer Edition / Nightly).
3. **Kết nối ngay trên `business.gemini.google` hoặc `gemini.google.com`:**
   - **VS Code:** `Ctrl/Cmd+Shift+P` → **`Developer: Reload Window`** → bấm **`Gemini Chat`** trên Status Bar (trên Windows tự động **Auto-Snap 65/35** song song), hoặc bấm nút mở nhanh **`Gemini Business ↗`** / **`gemini.google.com ↗`** ngay trong Popup.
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
| `GEMINI_IDE_VERSION` | `--version <tag\|latest>` | `latest` | Phiên bản release cần cài (ví dụ `v0.11.0` hoặc `latest`). |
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
ge-hub status                     # Kiểm tra sức khoẻ Hub (/health + fastCache stats)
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

## Tính năng nổi bật (Highlights — v0.11.0 · 40 Built-in Hub Tools · 12 Browser Tools)

- **Multi-Account Auth Fix & Phát hiện `auth_required` an toàn (v0.11.0):**
  - **Bảo toàn `csesidx` / `authuser` / `login_hint` / `pli` + `accountEmail` Fallback:** Nâng cấp `resolveNewChatUrl` giữ nguyên toàn bộ tham số định danh phiên đa tài khoản (`csesidx`, `authuser`, `login_hint`, `pli`) cùng đường dẫn tenant/slot (`/home/cid/<cid>`, `/cid/<cid>`, `/u/<n>/home/cid/<cid>`, `/u/<n>/app`); khi URL gốc không chứa `csesidx`/`authuser`, tự động gắn `authuser=<accountEmail>` từ phiên đang hoạt động để mở đúng tài khoản Google mà không bị văng sang trang chọn tài khoản `auth.business.gemini.google`.
  - **Phát hiện trạng thái `auth_required` không gián đoạn tài khoản đã đăng nhập:** Khi một tab tác tử bị chuyển hướng sang `auth.business.gemini.google` hoặc `accounts.google.com`, hệ thống tự động gắn trạng thái **`auth_required`** (tuyệt đối không can thiệp/tự bấm trang đăng nhập và không làm gián đoạn các tác tử đang chạy trên tài khoản đã đăng nhập), hiển thị cảnh báo màu hổ phách cùng nút **`Focus to Sign In`** (`Mở chọn tài khoản`) và tự động khôi phục về `working` ngay khi người dùng chọn tài khoản xong.
- **Native Live Multi-Task Agents Sidebar & Click-to-Inspect Live Chat Drawer (v0.11.0):**
  - **Gắn trực tiếp ngay dưới mục `Agents` trên thanh điều hướng trái của Gemini:** Khu vực **Multi-Task Agents** (`Tác vụ Agents`) được mount bằng ShadowRoot cô lập an toàn cho cả Lit (`business.gemini.google`) lẫn Angular (`gemini.google.com`), tự thu gọn thành pill góc dưới trái khi thanh điều hướng đóng; hiển thị hợp nhất cả tác tử **New Chat** và **Hub CLI Agents** kèm chấm trạng thái động, bộ tạo nhanh `+` và **`Stop All`**.
  - **Click-to-Inspect Live Chat Drawer (song ngữ EN / VI):** Bấm vào bất kỳ tác tử nào để mở ngăn kéo xem **tiến độ stream trực tiếp** (`livePreview` & `currentActivity` qua `mcp:swarm-worker-progress`, tự tạm dừng refresh khi tab ẩn), gửi tin nhắn chỉ đạo tiếp nối (**Follow-up** qua `mcp:swarm-post`), mở thẳng cuộc hội thoại thật (**`Open Chat`**) hoặc dừng tác tử (**`Stop`**) với đồng bộ tức thì theo ngôn ngữ **EN / VI**.
- **Tối ưu CPU nền & Shadow DOM sâu hơn (v0.11.0):**
  - **`geTelemetry` Adaptive / Hidden-Pause Polling:** Tinh chỉnh nhịp đo telemetry thích ứng (`450ms` khi đang hoạt động / `5000ms` khi nhàn rỗi) và **tạm dừng hoàn toàn quét DOM khi tab ẩn ở trạng thái nhàn rỗi** (`document.visibilityState === 'hidden'`), tự khôi phục qua `visibilitychange`, giảm ~70% tải CPU nền.
  - **250ms Shadow DOM Cache TTL:** Nâng `SHADOW_ROOT_CACHE_TTL_MS` trong `shadowDomTraversal` từ `120ms` lên **`250ms`** (tự hủy ngay khi có ShadowRoot mới được gắn qua observer) và giảm cấp phát bộ nhớ tạm thừa khi duyệt Shadow DOM.
- **Minimized New-Chat Agent Pool & Exact Tenant / Account URL Preservation (v0.10.0 – v0.11.0):**
  - **Bảo toàn nguyên vẹn `/home/cid/<cid>` & `/u/<n>/app`:** Khởi chạy song song nhiều tác tử **New Chat** mà vẫn giữ đúng tenant URL **`/home/cid/<cid>`** trên `business.gemini.google` và account slot **`/u/<n>/app`** trên `gemini.google.com` — mọi cuộc hội thoại tác tử tự động xuất hiện trực tiếp trong mục **`Recent`** của Gemini đúng tài khoản hiện tại.
  - **Zero Popup Windows & Optional `autoCloseOnDone`:** Các tác tử chạy gọn trong cửa sổ **Minimized New-Chat Agent Pool** thu nhỏ (hoặc **Collapsed Tab Group**), **không bao giờ bật popup che màn hình làm việc**, hỗ trợ chọn **Model** từng tác tử, theo dõi `selectedModel`/`chatUrl` và tùy chọn **`autoCloseOnDone`** tự đóng tab khi tác tử hoàn thành.
  - **Crystal-Clear Prompt Routing (`swarm_spawn_workers` vs `browser_parallel_run`):** Tự động promote `swarm_spawn_workers` + `swarm_wait` ngay vào `core` (kể cả khi Hub offline và chỉ dùng bộ tool Browser + Swarm) kèm chỉ dẫn phân tách rõ ràng: **New-Chat Multi-Agent** luôn dùng `swarm_spawn_workers` + `swarm_wait`, còn **`browser_parallel_run`** chỉ dành cho mở/đọc/tương tác song song các trang web thường.
- **Extreme Speed Pipeline — Chuỗi tối ưu end-to-end từ DOM tới `ge-hub` (v0.10.0):**
  - **Event-Driven `browser_parallel_run`:** Hỗ trợ **`waitUntil: 'none' | 'domcontentloaded'`** và **`waitInPage` dựa trên `MutationObserver`** theo sự kiện thực tế thay vì chờ tải toàn bộ tài nguyên hay polling cố định, tăng tốc rõ rệt các batch tới 10 tab song song.
  - **Zero-Delay Synchronous ProseMirror Paste Check & MutationObserver Hydration:** Kiểm tra chèn nội dung ProseMirror đồng bộ 0ms và thay các vòng ngủ cố định bằng **`MutationObserver`-driven hydration** cho model picker, editor và trạng thái tool.
  - **Batch Result Insertion & `Hyper` `10ms / 45ms / 25ms` Timings:** Gom kết quả của toàn bộ tool song song thành **một lần ghi DOM duy nhất (Batch Result Insertion)** và tối ưu preset mặc định **`Hyper`** xuống **`10ms` auto-execute / `45ms` coalesced submit / `25ms` settle** (kết hợp **Speculative Early Read Dispatch**).
  - **Cached `rg` Lookup + mtime-Validated Directory Listing Cache trong `ge-hub`:** Cache đường dẫn `rg` theo `process.env.PATH` (TTL 5s, tự invalidate khi `PATH` đổi và luôn bỏ qua cache khi có `rgBinOverride`) cùng **Directory Listing Cache** trong `HubFastCache` (TTL `2000ms`, LRU 32 mục, kiểm tra `mtimeMs` và tự invalidate ngay sau `repo_write_file`, `repo_patch_file`, `repo_move`, `repo_delete`, `repo_undo_edit`, `vscode_apply_edit`, `stop()`) giúp `repo_list_files` lặp lại phản hồi trong **< 0.5ms**.
- **Fixed Composer Layout & Unthrottled Background Tab Execution (v0.9.0):**
  - **Overflow-Proof Flex Wrapping & Compact Responsive MCP/Telemetry Controls:** Thu gọn footprint cho nút **MCP** và **Telemetry Pill** (tự ẩn phụ đề `t/s` trên viewport hẹp), bổ sung quy tắc bọc flex chống tràn khung cho thanh công cụ composer giúp **`+`** và **`🎤`** luôn nằm gọn bên trong khung composer bo tròn ở mọi độ rộng và mọi chế độ layout (kể cả `Native`).
  - **Service-Worker `bgTimer` + `mcp-tab-bg-keepalive` + Web Locks + Background-Safe ProseMirror/Quill Insertion:** Loại bỏ tình trạng Chrome/Edge bóp `setTimeout` xuống `>=1000ms` khi tab ẩn bằng cổng kết nối **`mcp-tab-bg-keepalive`** tới Service Worker cùng **Web Locks** và cơ chế chèn văn bản không cần OS focus.
- **Zero-Interference Parallel Browser Control & `browser_parallel_run` (v0.9.0 – v0.11.0 · 12 Browser Tools):**
  - **Dedicated `focused: false` Agent Browser Window & Zero-Focus CDP Screenshot:** Khi `mcp_browser_background_mode` bật (mặc định `true`), các tác vụ điều khiển trình duyệt mở/tái sử dụng cửa sổ **Agent Browser Window** ở chế độ nền (`focused: false`) và chụp ảnh tab ẩn qua **CDP `Page.captureScreenshot`** mà không bao giờ cướp focus của bạn.
  - **Per-Tab Mutex + Cross-Tab Parallel + Keyed Resource Barrier + Event-Driven `browser_parallel_run`:** Các thao tác trên cùng một `tabId` được tuần tự hoá an toàn bởi **Per-Tab Mutex**, trong khi thao tác trên các `tabId` khác nhau chạy song song hoàn toàn qua **Keyed Resource Barrier**; **`browser_parallel_run`** thực thi đồng thời tối đa **10 tab** theo sự kiện (`waitUntil`, `MutationObserver` `waitInPage`).
- **Hyper Speed Engine & Tool #40 `repo_read_files` (v0.8.0 – v0.11.0):**
  - **Batch Multi-File Reader (`repo_read_files`, `READ`):** Đọc song song tối đa **20 tệp** trong 1 lần gọi (tối đa 10 luồng đọc đồng thời, hỗ trợ `startLine`/`endLine`, kiểm tra path-jail, chặn tệp nhạy cảm `.env`/keys, từ chối tệp nhị phân cô lập từng mục và tự động che secret).
  - **Single-Line Compact Call Format (~65% ít output token gọi tool hơn):** Hỗ trợ định dạng gọi tool 1 dòng `{"tool":"repo_read_file","id":1,"args":{"path":"src/a.ts"}}` kèm tương thích ngược 100% với JSONL 4 dòng cũ (`function_call_start`/`parameter`/`function_call_end`); `streamObserver` nhận diện đóng khối sau **16–25ms**.
  - **Cached Rust `rg --files` + mtime-Verified LRU `HubFastCache` (File + Dir List) + HTTP Keep-Alive:** Liệt kê tệp dự án nhanh hơn 5–20 lần qua native Rust `ripgrep` (cached PATH lookup, tự fallback Node BFS khi thiếu `rg`), cache tệp nóng (`<1ms`) + cache danh sách thư mục (`<0.5ms`) kiểm tra `mtimeMs` và tự hủy ngay sau mọi thao tác ghi/patch/move/delete/undo, hiển thị thống kê trong `GET /health` cùng HTTP Keep-Alive 60s.
  - **4 Speed Presets (`Hyper` / `Turbo` / `Balanced` / `Careful`) & `maxReadConcurrency = 10`:** Nâng cấp **`Hyper`** làm mặc định (`10ms/45ms/25ms`, **Speculative Early Read Dispatch**, **Batch Result Insertion**), giữ nguyên **`Turbo`** (`<550ms`), **`Balanced`** (`0.3s`/`0.2s`/`0.5s`) và **`Careful`** (`2s`/`2s`/`2s`) trên Sidebar Settings, Popup và Powertools Dashboard.
- **Synchronized `v0.11.0` UI & Giao diện song ngữ EN / VI hoàn chỉnh:**
  - **Dynamic Version Sync (`v0.11.0`):** Đồng bộ xuyên suốt từ `package.json`, `manifest.json`, `mcpHub`, `ge-hub` CLI tới Native Multi-Task Agents Sidebar, Live Chat Drawer, Sidebar, Settings, Powertools Dashboard và Popup — đọc động từ `runtime.getManifest().version` và đối chiếu trực tiếp với phiên bản Hub.
  - **Full EN / VI Bilingual UI (Live Sync):** Bổ sung đầy đủ từ điển Tiếng Việt & Tiếng Anh trên `@extension/shared` và `shared/i18n-ui.js`; nút chuyển **`EN | VI`** 1 chạm trên Sidebar, Settings, Powertools Dashboard và Popup đồng bộ ngay lập tức qua `storage.local['mcp_ui_language']` không cần tải lại trang.
- **Dual-Site Support (`gemini.google.com` + `business.gemini.google`) & Pro Chat Layout Optimizer:**
  - **Full Enterprise Parity trên cả 2 trang Gemini:** `gemini.google.com` đạt chuẩn tính năng ngang bằng `business.gemini.google` với **First-Turn MCP Auto-Inject**, **Telemetry & Layout Pill**, **New-Chat Multi-Agent Runner + Model Picker**, tối ưu auto-submit (`50ms` poll), nút mở nhanh cả 2 trang trên Popup và chọn trang đích + model khi chạy **Quick Parallel Fan-out**.
  - **Pro Chat Layout Optimizer (100% CSS-only):** Chuyển live 3 chế độ **`Pro Wide (1120px)`** (mặc định), **`Ultra Wide (1440px)`** và **`Native`** trên cả `gemini.google.com` (Angular) lẫn `business.gemini.google` (Lit ShadowRoots) qua `mcp_chat_layout_mode`, không bao giờ thay đổi/xóa node DOM gốc; tối ưu đọc code diff, bảng dài và thẻ MCP trên cả Dark & Light theme.
- **Visual AI Cursor Overlay & W3C / Trusted CDP Browser Control (v0.7.0 – v0.11.0):**
  - **Shadow DOM AI Cursor Overlay (`#mcp-ge-ai-cursor-host`):** Con trỏ SVG phát sáng trượt mượt tới phần tử mục tiêu (`Fast 130ms` / `Normal 260ms` / `Off`, tự bỏ qua `requestAnimationFrame` ở tab ẩn để đạt 0ms không kẹt), hỗ trợ đầy đủ `move`, `hover`, `click`, `click_at`, `double_click`, `right_click`, `drag`, React/Vue-safe `fill` và tuỳ chọn **Trusted CDP Input (`isTrusted=true`)** trên Chromium (Firefox MV3 fallback W3C DOM an toàn).
- **Hybrid Parallel Swarm — New-Chat Agents + Async Multi-CLI Pool (v0.7.0 – v0.11.0):**
  - **New-Chat Browser Agent Swarm (tối đa 12 tab, mặc định 8):** Cửa sổ thu nhỏ **Minimized New-Chat Agent Pool** hoặc **Collapsed Tab Group**, giữ nguyên `/home/cid/<cid>` & `/u/<n>/app`, hiển thị trực tiếp trong `Recent`, optional `autoCloseOnDone`, chống ngủ tab, Auto Git Worktree, chọn **Model** từng tác tử và **`swarm_wait`** theo sự kiện.
  - **Async Multi-CLI Agent Pool (`claude` / `codex` / `gemini` / `agy`):** Chạy song song tới **10 CLI agent** với **Auto Git Worktree isolation** (`.worktrees/swarm-<name>-<id>`), log ring buffer 256 KiB che secret, xem diff & merge an toàn (`swarm_cli_spawn`, `swarm_cli_wait`, `swarm_cli_status`, `swarm_cli_logs`, `swarm_cli_cancel`, `swarm_worktree_merge`) và **Unified Hybrid Swarm Console** trên Powertools Dashboard.
- **Multi-OS Standalone `ge-hub` Daemon, Editor-Agnostic Tools & Firefox MV3 (v0.6.0):**
  - Đóng gói trọn bộ MCP Hub thành 1 file ES module duy nhất (`ge-hub.mjs`, 0 `node_modules`) chạy trên **Windows, macOS (arm64/x64) và Linux (x64/arm64)** kèm **`project_diagnostics`** (VS Code → Neovim RPC → CLI `tsc`/`ruff`/`go vet`/`cargo check`), **`editor_open_file`** (VS Code, Cursor, Neovim, JetBrains, Zed, Sublime), **Firefox MV3 + Chromium MV3** (strict MV3 CSP không inline script/style/`innerHTML`).
- **Interactive Terminal Engine, 5-Layer Security Hub & Core 40 Hub Tools (v0.4.0 – v0.11.0):**
  - 6 công cụ terminal (`powershell`/`cmd`/`zsh`/`bash`/`sh`/`tmux` + VS Code Shell Integration, ring buffer `128 KiB`, POSIX process-group `SIGINT`), **5-Layer Security Hub** (Origin Guard `403`, Auto-Paired Bearer Auth `timingSafeEqual` + `429`, Path/File Jail, `atomicWriteFile` + **UndoManager**, Secret Redaction & Audit Log JSONL), **Streamable HTTP `/mcp` + `/sse`**, **Safe-Auto + Diff/Terminal/Editor Approve + 1-Click Undo**, **Async FIFO Jobs (5 tools)**, **`O(N)` Shadow DOM**, **12 Browser Tools** (gồm `browser_parallel_run`), **Multi-MCP Aggregator** và **Strict Per-Account Powertools Dashboard**.

---

## Cấu trúc mã nguồn & Build từ đầu (Build from Source — 3 OS)

```text
.
├── install.ps1                 # Windows one-line installer / updater / uninstaller (SHA256-verified)
├── install.sh                  # macOS & Linux one-line installer / updater / uninstaller (SHA256-verified, zero sudo)
├── .github/workflows/ci.yml    # 3-OS CI matrix (Ubuntu / macOS / Windows) + Chromium & Firefox MV3 builds (7 Hub + 17 Ext test suites)
├── vscode-extension/           # All-in-One VS Code Extension (.vsix) + Standalone ge-hub Daemon (ge-hub.mjs)
├── browser-extension-src/      # Supper Assistant GE MV3 Extension (Chromium & Firefox, business.gemini.google + gemini.google.com)
├── packaging/                  # build-release.mjs (cross-OS), build-team-bundle.ps1, Install.bat, Install.ps1, quick guide
├── LICENSE                     # GPL-3.0-or-later
├── LICENSE-UPSTREAM-MIT        # Upstream MIT license
└── THIRD_PARTY_NOTICES.txt     # Third-party dependency notices
```

```bash
# 1. Build, test (7 suites) & package Hub + Standalone ge-hub Daemon + VS Code Extension (.vsix)
cd vscode-extension
npm ci
npm run type-check
npm run build:daemon
node --experimental-strip-types --test src/hubFastEngine.test.ts src/hubSecurity.test.ts src/hubTerminals.test.ts src/editorAdapters.test.ts src/geHubDaemon.test.ts src/hubSwarmPool.test.ts src/mcpHub.test.ts
npm run package:vsix

# 2. Build & test (17 suites) Browser Extension — Chromium (dist/) & Firefox MV3 (dist-firefox/)
cd ../browser-extension-src
pnpm install --frozen-lockfile
pnpm run type-check
pnpm run test:unit
pnpm run build
CLI_CEB_FIREFOX=true pnpm run build:firefox

# 3. Package Cross-OS Release (.zip, .tar.gz, .vsix, ge-hub-v0.11.0.mjs, .xpi, checksums.sha256)
cd ..
node packaging/build-release.mjs --version 0.11.0
```

*(Trên Windows vẫn hỗ trợ lệnh quen thuộc `powershell -NoProfile -ExecutionPolicy Bypass -File .\packaging\build-team-bundle.ps1 -Version 0.11.0`.)*

---

## Ghi nhận nguồn gốc & Giấy phép (Attribution & License)

- Browser extension (`browser-extension-src/`) được phát triển dựa trên **[andrewngcanton-gif/MCP-SuperAssistant-G](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G)** theo giấy phép **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)** — xem [LICENSE](./LICENSE).
- Kế thừa từ dự án gốc **[srbhptl39/MCP-SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant)** theo giấy phép **MIT** — xem [LICENSE-UPSTREAM-MIT](./LICENSE-UPSTREAM-MIT).
- Toàn bộ thông báo giấy phép thư viện bên thứ ba nằm trong [THIRD_PARTY_NOTICES.txt](./THIRD_PARTY_NOTICES.txt).
