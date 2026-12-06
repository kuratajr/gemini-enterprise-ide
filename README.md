# Gemini Enterprise IDE

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** với browser extension **`Supper Assistant GE`** (chỉ chạy duy nhất trên `business.gemini.google`, không ảnh hưởng các trang web khác) — không cần Node.js, không cần `npx`, không cần mở terminal, không cần file `mcp-config.json`.

> **All-in-One VS Code + Browser Bridge for Gemini Enterprise (`business.gemini.google`)** — Multi-MCP Aggregator Hub, 11 Browser Tools, Multi-Agent Swarm + Git Worktrees, Business Turn Gate, and Powertools Usage/Context Dashboard.

---

## Cài đặt / Cập nhật 1 dòng (One-Line Install / Update)

Mở **PowerShell** trên Windows và chạy:

```powershell
irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex
```

Sau khi script hoàn tất:
1. Trong **Microsoft Edge** (`edge://extensions/` vừa tự mở): bật **Developer mode** → bấm **Load unpacked** → chọn đúng thư mục `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension` vừa mở trong Explorer.
2. Trong **VS Code**: nhấn `Ctrl+Shift+P` → chạy **`Developer: Reload Window`**.
3. Bấm nút **`Gemini Chat`** ở góc dưới thanh Status Bar VS Code để mở cửa sổ `https://business.gemini.google` — trên Windows, VS Code và Gemini Chat tự động **Auto-Snap 65/35** song song ngay trên màn hình hiện tại!

## Gỡ cài đặt 1 dòng (One-Line Uninstall)

```powershell
$env:GEMINI_IDE_UNINSTALL='1'; irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex
```

### Biến môi trường tuỳ chọn (`install.ps1`)

| Biến môi trường | Mặc định | Mô tả |
| --- | --- | --- |
| `GEMINI_IDE_VERSION` | `latest` | Phiên bản release cần cài (ví dụ `v0.3.2` hoặc `latest`). |
| `GEMINI_IDE_NO_OPEN_BROWSER` | `0` | Đặt `1` để không tự mở `edge://extensions/` và Explorer sau khi cài. |
| `GEMINI_IDE_UNINSTALL` | `0` | Đặt `1` để gỡ cài đặt VS Code extension và thư mục dữ liệu cục bộ. |
| `GEMINI_IDE_DRY_RUN` | `0` | Đặt `1` để tải về, xác thực SHA256 và giải nén kiểm thử mà không thay đổi máy. |
| `GEMINI_IDE_REPO` | `kuratajr/gemini-enterprise-ide` | Ghi đè GitHub repository `owner/repo` nếu fork nội bộ. |
| `GEMINI_IDE_DOWNLOAD_BASE` | *(GitHub Releases)* | Ghi đè URL gốc để tải từ mirror nội bộ. |

---

## Tính năng nổi bật (Highlights — v0.3.2)

- **Tối ưu hiệu năng MCP Hub & Extension (v0.3.2):**
  Cache `WorkspaceContext` theo `mtimeMs`/TTL (tự vô hiệu hoá tức thì khi `registry.json` đổi), toàn bộ `repo_*` chạy non-blocking `fs.promises` (`repo_search_text` quét song song 16 luồng, lọc trước phần mở rộng nhị phân và so khớp buffer trước khi giải mã UTF-8), TCP `noDelay` + Keep-Alive 60s + `O(1)` tool index trong Multi-MCP Aggregator (benchmark loopback Windows: `repo_read_file` **2.2x**, `repo_write_file` **3.3x**, `repo_search_text` **3.6x**, burst 10 SSE client **6.3x** lên ~866 req/s), cùng tối ưu bỏ qua nút lá trong `shadowDomTraversal.ts` và gom chu kỳ quét DOM khi stream trong `geTelemetry.ts`.

- **Strict Per-Account Usage Tracking (`csesidx` + Account Label):**
  Tự động nhận diện tài khoản `business.gemini.google` đang đăng nhập, tách biệt hoàn toàn số lượt **5 giờ** & **hôm nay**, **Soft Cap** theo từng tài khoản, và trần thực tế 5h khi chạm giới hạn — **không bao giờ cộng dồn chéo giữa các tài khoản khác nhau** trên Toolbar Popup, tab **Stats** và **Powertools Dashboard**.

- **Multi-MCP Aggregator Hub trong `.vsix`:**
  Kết nối thêm nhiều MCP Server bên ngoài (`stdio`, `http`, `streamable-http`, `sse`) qua VS Code Setting `geminiIde.extraMcpServers` hoặc file `~/.gemini-enterprise-ide/mcp-servers.json`. Cô lập lỗi từng server (timeout 10s), tự gắn namespace `<server>.<tool>` để gom nhóm gọn trong tab **Tools**, và hiển thị trạng thái trực tiếp qua `/health` & Dashboard.
- **11 Browser Tools + Mở khoá 1 chạm:**
  Gồm đầy đủ công cụ đọc/điều khiển tab và chụp ảnh tab (`browser_screenshot_tab`), mở khoá nhanh 1 chạm ngay trong **Settings → Quyền Trình duyệt (11 Browser Tools)**.
- **Multi-Agent Swarm, Git Worktree & Opt-in Shell/CLI:**
  - **6 Swarm Virtual Tools** mở tối đa 4 tab worker `business.gemini.google` song song (`swarm_spawn_workers`, `swarm_status`, `swarm_read_board`, `swarm_post`, `swarm_focus_worker`, `swarm_close_worker`) với bảng tin chung & theo dõi live trên Dashboard.
  - **`repo_worktree_manage`** tạo/liệt kê/xoá Git Worktree an toàn trong `.worktrees/<name>` (strict input validation, zero shell interpolation).
  - **`repo_run_command`** & **`swarm_dispatch_cli`** (`claude` / `codex` / `agy`) — tắt mặc định, bật opt-in qua `geminiIde.enableShellTool` / `geminiIde.enableCliWorkers`.
- **Safe Business Turn Gate:**
  Snapshot toàn bộ thẻ code lịch sử khi tải trang/F5 trên `business.gemini.google`, đảm bảo **Auto Execute** không bao giờ chạy lại các thẻ tool cũ trong lịch sử và chỉ thực thi thẻ sinh ra sau lượt gửi thật của người dùng.
- **Powertools Usage / Context Dashboard & Live Telemetry:**
  - **Context Ring + Speed Pill** (`%` ngữ cảnh ước lượng + `tok/s`) ngay cạnh thanh chat.
  - Tab **Stats** trong Floating Panel + trang **Powertools Dashboard** toàn màn hình: KPI 7 ngày / hôm nay, Heatmap 12 tuần, phân bổ Model, Soft Cap tuỳ chỉnh, Nhật ký Request & Tool (Export JSON / Copy lỗi), trạng thái Extra MCP Servers, và Swarm Monitor (đo cục bộ từ phiên làm việc).
- **Browser Extension `Supper Assistant GE` — phạm vi độc quyền `business.gemini.google`:**
  Chỉ cấp quyền và inject duy nhất trên `https://business.gemini.google` (cùng loopback `localhost` / `127.0.0.1` / `[::1]` cho MCP Hub), kèm Lit-safe collapsible `<function_result>` & system prompt pills, First-Turn MCP Auto-Inject, Draggable Floating Orb (`44x44px`), Auto-Snap 65/35 trên Windows, và 1-click **`Mở VS Code`**.
- **Bảo mật mặc định (Local-Only Security):**
  - Dual-stack loopback (`127.0.0.1:3006` + `[::1]:3006`), Bearer token (`crypto.timingSafeEqual`), chặn header `Origin` (`403`), symlink-safe & case-insensitive Windows path jail, strict MV3 CSP trên Popup & Dashboard, và `install.ps1` bắt buộc xác thực **SHA256** từ `checksums.sha256`.

---

## Cấu trúc mã nguồn & Build từ đầu (Build from Source)

```text
.
├── install.ps1                 # One-line irm installer / updater / uninstaller (SHA256-verified)
├── vscode-extension/           # All-in-One VS Code Extension + Multi-MCP Aggregator Hub (.vsix)
├── browser-extension-src/      # Supper Assistant GE MV3 Extension (scoped strictly to business.gemini.google)
├── packaging/                  # Install.bat, Install.ps1, build-team-bundle.ps1, quick guide
├── LICENSE                     # GPL-3.0-or-later
├── LICENSE-UPSTREAM-MIT        # Upstream MIT license
└── THIRD_PARTY_NOTICES.txt     # Third-party dependency notices
```

```powershell
# 1. Build & package VS Code Extension (.vsix -> release/gemini-enterprise-ide-<version>.vsix)
Set-Location vscode-extension
npm ci
npm run type-check
npm run package:vsix

# 2. Build Browser Extension (dist/)
Set-Location ..\browser-extension-src
pnpm install
pnpm run build

# 3. Stage & package team release ZIP + latest ZIP + checksums.sha256 (auto-reads version)
Set-Location ..
powershell -NoProfile -ExecutionPolicy Bypass -File .\packaging\build-team-bundle.ps1
```

---

## Ghi nhận nguồn gốc & Giấy phép (Attribution & License)

- Browser extension (`browser-extension-src/`) được phát triển dựa trên **[andrewngcanton-gif/MCP-SuperAssistant-G](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G)** theo giấy phép **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)** — xem [LICENSE](./LICENSE).
- Kế thừa từ dự án gốc **[srbhptl39/MCP-SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant)** theo giấy phép **MIT** — xem [LICENSE-UPSTREAM-MIT](./LICENSE-UPSTREAM-MIT).
- Toàn bộ thông báo giấy phép thư viện bên thứ ba nằm trong [THIRD_PARTY_NOTICES.txt](./THIRD_PARTY_NOTICES.txt).
