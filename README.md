# Gemini Enterprise IDE

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** với browser extension **`Supper Assistant GE`** (chỉ chạy duy nhất trên `business.gemini.google`, không ảnh hưởng các trang web khác) — không cần Node.js, không cần `npx`, không cần mở terminal, không cần file `mcp-config.json`.

> **All-in-One VS Code + Browser Bridge for Gemini Enterprise (`business.gemini.google`)** — 5-Layer Security Hub, Streamable HTTP `/mcp`, Safe-Auto + Diff Approve + 1-Click Undo, 25 Built-in Tools + Async FIFO Jobs, Hybrid `ripgrep`, `O(N)` Shadow DOM, Multi-MCP Aggregator, 11 Browser Tools, Multi-Agent Swarm, and Per-Account Powertools Dashboard.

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
| `GEMINI_IDE_VERSION` | `latest` | Phiên bản release cần cài (ví dụ `v0.4.0` hoặc `latest`). |
| `GEMINI_IDE_NO_OPEN_BROWSER` | `0` | Đặt `1` để không tự mở `edge://extensions/` và Explorer sau khi cài. |
| `GEMINI_IDE_UNINSTALL` | `0` | Đặt `1` để gỡ cài đặt VS Code extension và thư mục dữ liệu cục bộ. |
| `GEMINI_IDE_DRY_RUN` | `0` | Đặt `1` để tải về, xác thực SHA256 và giải nén kiểm thử mà không thay đổi máy. |
| `GEMINI_IDE_REPO` | `kuratajr/gemini-enterprise-ide` | Ghi đè GitHub repository `owner/repo` nếu fork nội bộ. |
| `GEMINI_IDE_DOWNLOAD_BASE` | *(GitHub Releases)* | Ghi đè URL gốc để tải từ mirror nội bộ. |

---

## Tính năng nổi bật (Highlights — v0.4.0)

- **Bảo mật 5 lớp mặc định (5-Layer Hub Defense):**
  - **Origin Guard (`403`):** Loại bỏ hoàn toàn `Access-Control-Allow-Origin: *`, chỉ phản hồi cho origin extension hợp lệ trên loopback.
  - **Auto-Paired Bearer Auth (`GET /v1/pair`):** Token 64-hex lưu quyền hạn chế trong `~/.gemini-enterprise-ide/hub-token`, kiểm tra hằng thời gian (`crypto.timingSafeEqual`), giới hạn brute-force `429` theo IP, và chỉ gửi Bearer token tới loopback (`localhost` / `127.0.0.1` / `[::1]`). Bật mặc định qua `geminiIde.requireHubAuth`.
  - **Path & File Jail nâng cao:** Chặn NTFS Alternate Data Streams (`:`), symlink/junction, hardlink (`nlink > 1`) và các tệp nhạy cảm (`.env`, `*.pem`, `*.key`, `.git`, `credentials.json`, `.npmrc` — chỉ cho phép đọc khi bật `geminiIde.allowSensitiveRead`, luôn chặn ghi), ghi tệp nguyên tử (`atomicWriteFile`) kèm **UndoManager** (20 snapshot gần nhất).
  - **Secret Redaction & Audit Log:** Tự động che khóa bí mật/PEM/token trên mọi đầu ra tool và ghi nhật ký kiểm toán JSONL sạch secret.
- **Streamable HTTP `/mcp` + Legacy `/sse` & Smart Head/Tail Truncation:**
  - Hub hỗ trợ song song chuẩn mới **`POST /mcp`** (JSON-RPC 2.0 single/batch + SSE framing + `Mcp-Session-Id`) và **`GET /sse` / `POST /message`** tương thích ngược.
  - Cắt gọn thông minh kết quả vượt `24,000` ký tự bằng cách giữ **8,000 ký tự đầu + 15,000 ký tự cuối** để không làm mất stacktrace hay tổng kết lỗi ở cuối log.
- **Safe-Auto (3 mức thực thi) + Diff Approve + 1-Click Undo + Chẩn đoán 1 chạm:**
  - **3 chế độ thực thi (`mcpExecutionMode`):** **`Safe Auto`** (mặc định — tự chạy tool `READ`, chặn và hiện **Inline Diff Preview** + nút `Approve & Run` / `Reject` cho tool `WRITE`/chạy lệnh), **`Thủ công`** (hỏi duyệt mọi tool), và **`Full Auto`** (tự chạy tất cả với cảnh báo amber).
  - Hiển thị nhãn **`READ` / `WRITE`** cho từng công cụ (dựa trên MCP `annotations.readOnlyHint`), chip chế độ & **Shield** trên thanh trạng thái Floating Panel, nút **`Undo`** 1 chạm ngay trên Tool Card (`repo_undo_edit`), và bộ chẩn đoán 1 chạm trong Settings (**Test Hub · Ghép nối Token · Bỏ qua thẻ cũ · Copy Prompt**).
- **25 Built-in Tools + Hybrid `ripgrep` (`rg`) + Async FIFO Jobs:**
  - 12 công cụ mới trên Hub: **`repo_stat`**, **`repo_read_image`** (trả dữ liệu ảnh đa phương thức PNG/JPEG/WebP/GIF ≤ 4 MiB), **`repo_patch_file`** (sửa nguyên tử, từ chối khớp mơ hồ, trả `undoId`), **`repo_move`**, **`repo_delete`** (sao lưu Undo trước khi xoá file đơn/thư mục rỗng), **`repo_undo_edit`**, **`exec_tool`** (allowlist `git`/`rg`/`tsc`/`npm_test`/`pnpm_test`/`bun_test`/`pytest`/`go_test`/`cargo_check`, ống đọc `O(1)`-RAM & `killProcessTree`), cùng 5 công cụ hàng đợi chạy nền **`job_submit` / `job_wait` / `job_status` / `job_list` / `job_cancel`** (FIFO 3 worker, long-poll 1–25s).
  - `repo_search_text` ưu tiên **`ripgrep` (`rg`)** có bộ lọc giới hạn dòng `O(1)`-RAM 32 KiB và tự chuyển về bộ quét 16 luồng `fs.promises` khi máy chưa cài `rg`.
- **Tối ưu hiệu năng `O(N)` Shadow DOM & ProseMirror Native Paste:**
  - `collectShadowRoots` dùng BFS giới hạn kèm micro-cache `120 ms` tự làm mới khi có ShadowRoot mới, kết hợp quét 1 lượt mỗi tick trong `geTelemetry.ts`.
  - Chèn nội dung vào khung chat thử `ClipboardEvent('paste')` gốc của ProseMirror trước rồi mới fallback sang `execCommand('insertText')` / `InputEvent`.
- **Powertools Dashboard v0.4.0 & Strict Per-Account Tracking:**
  - Thêm thẻ **Bảo mật Hub (5-Layer Defense)** (Transport, Auth, bộ đếm `CSRF chặn`, `Đường dẫn mật chặn`, `Secret đã che`, `Snapshot Undo`) và **Async Jobs Queue (FIFO)** (đang chạy, đang chờ, bảng job gần nhất) trong tab **MCP Servers & Connectors**.
  - Tiếp tục tách riêng hoàn toàn lịch sử sử dụng theo từng tài khoản đang đăng nhập (`csesidx` + tên hiển thị), cửa sổ **5 giờ** & **hôm nay**, **Soft Cap** theo từng account, Context Ring + `tok/s`, Heatmap 12 tuần, Multi-MCP Aggregator, 11 Browser Tools (`browser_screenshot_tab` + mở khoá 1 chạm), 6 Multi-Tab Swarm Tools & Safe Business Turn Gate.
- **Browser Extension `Supper Assistant GE` — phạm vi độc quyền `business.gemini.google`:**
  Chỉ cấp quyền và inject duy nhất trên `https://business.gemini.google` (cùng loopback `localhost` / `127.0.0.1` / `[::1]` cho MCP Hub), strict MV3 CSP trên Popup & Dashboard, Lit-safe collapsible `<function_result>` & system prompt pills, First-Turn MCP Auto-Inject, Draggable Floating Orb (`44x44px`), Auto-Snap 65/35 trên Windows, và `install.ps1` bắt buộc xác thực **SHA256** từ `checksums.sha256`.

---

## Cấu trúc mã nguồn & Build từ đầu (Build from Source)

```text
.
├── install.ps1                 # One-line irm installer / updater / uninstaller (SHA256-verified)
├── vscode-extension/           # All-in-One VS Code Extension + 5-Layer Security MCP Hub (.vsix)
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
