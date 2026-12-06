# Gemini Enterprise IDE

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** với browser extension **`Supper Assistant GE`** (chỉ chạy duy nhất trên `business.gemini.google`, không ảnh hưởng các trang web khác) — không cần Node.js, không cần `npx`, không cần mở terminal, không cần file `mcp-config.json`.

> **All-in-One VS Code + Browser Bridge for Gemini Enterprise (`business.gemini.google`)** — zero Node.js runtime setup, zero terminal proxy windows, zero manual repo configuration.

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
| `GEMINI_IDE_VERSION` | `latest` | Phiên bản release cần cài (ví dụ `v0.2.5` hoặc `latest`). |
| `GEMINI_IDE_NO_OPEN_BROWSER` | `0` | Đặt `1` để không tự mở `edge://extensions/` và Explorer sau khi cài. |
| `GEMINI_IDE_UNINSTALL` | `0` | Đặt `1` để gỡ cài đặt VS Code extension và thư mục dữ liệu cục bộ. |
| `GEMINI_IDE_DRY_RUN` | `0` | Đặt `1` để tải về, xác thực SHA256 và giải nén kiểm thử mà không thay đổi máy. |
| `GEMINI_IDE_REPO` | `kuratajr/gemini-enterprise-ide` | Ghi đè GitHub repository `owner/repo` nếu fork nội bộ. |
| `GEMINI_IDE_DOWNLOAD_BASE` | *(GitHub Releases)* | Ghi đè URL gốc để tải từ mirror nội bộ. |

---

## Tính năng nổi bật (Highlights — v0.2.5)

- **Browser Extension `Supper Assistant GE` — phạm vi độc quyền `business.gemini.google`:**
  Chỉ cấp quyền và inject duy nhất trên `https://business.gemini.google` (cùng loopback `localhost` / `127.0.0.1` / `[::1]` cho MCP Hub), hoàn toàn không chạy trên GitHub, X, ChatGPT hay các tab khác.
- **Luxury Collapsible `<function_result>` & System Prompt Pills (`business.gemini.google`):**
  Tự động thu gọn `<function_result>`, `[SuperAssistant tools ...]` và `[MCP SuperAssistant reminder]` trong tin nhắn người dùng thành pill **Obsidian Glass** gọn sạch kèm tóm tắt kết quả (giữ nguyên câu hỏi của bạn hiển thị rõ ràng, bấm để mở xem đầy đủ JSON/text, hoàn toàn không phá DOM của Lit).

- **Kết nối `localhost:3006` không vướng CORS / Private Network Access:**
  Embedded MCP SSE Hub lắng nghe dual-stack loopback (`127.0.0.1:3006` + `[::1]:3006`), hỗ trợ đầy đủ CORS preflight (`mcp-protocol-version`, `Access-Control-Allow-Private-Network`), và browser extension cấp sẵn host permission cho `http://localhost/*`, `http://127.0.0.1/*`, `http://[::1]/*` — kết nối ngay không cần Node.js hay proxy ngoài.
- **Auto-Snap 65/35 song song trên Windows (Multi-Monitor):**
  Bấm **`Gemini Chat`** trên thanh Status Bar VS Code (hoặc chạy **`Gemini IDE: Snap VS Code & Gemini Side-by-Side`**) để tự động căn VS Code bên trái (**65%**) và cửa sổ Gemini Chat bên phải (**35%**) đúng trên màn hình đang làm việc (tự trừ taskbar). Tuỳ chỉnh qua VS Code Settings:
  - `geminiIde.autoSnapSideBySide` (`boolean`, mặc định `true`)
  - `geminiIde.chatSplitRatio` (`number`, mặc định `0.35`, từ `0.25` đến `0.55`)
- **Zero-Friction First-Turn MCP Auto-Inject:**
  Tự động chèn hướng dẫn công cụ MCP ở lượt chat đầu tiên trên `business.gemini.google` khi đã kết nối (mặc định bật, cấu hình trong Settings → `Tự chèn MCP ở lượt chat đầu`) — không cần bấm Insert thủ công trước khi hỏi!
- **Draggable Floating Orb (`44x44px`) & Compact Floating Panel:**
  Giao diện **Luxury Obsidian Glass** gọn sạch — mặc định thu gọn thành **Icon nổi** kéo thả tự do, ghi nhớ vị trí, bấm để mở bảng điều khiển nổi không che khung chat, và đặt lại vị trí 1 chạm từ Toolbar Popup hoặc Settings.
- **1-Click `Mở VS Code` & `Tự mở VS Code`:**
  Bấm **`Mở VS Code`** trực tiếp từ Toolbar Popup, header bảng nổi, hoặc thanh trạng thái khi Disconnected (và tuỳ chọn bật **`Tự mở VS Code`** để tự khởi chạy VS Code + tự kết nối lại khi mở bảng lúc Offline).
- **10 Multi-Repo MCP Tools & Multi-Window Leader Failover:**
  - `vscode_list_workspaces`, `vscode_get_active_selection`, `vscode_get_diagnostics`, `vscode_get_open_tabs`, `vscode_open_file`, `vscode_apply_edit` (qua `vscode.WorkspaceEdit`, hỗ trợ **`Ctrl+Z` Undo** ngay trong VS Code).
  - `repo_list_files`, `repo_read_file`, `repo_search_text`, `repo_write_file`.
  - Hỗ trợ nhiều cửa sổ VS Code / Multi-root Workspace (`MCP :3006` leader tự chuyển quyền sang `MCP Worker` khi đóng cửa sổ chính) + `geminiIde.autoScanRoots` tự quét Git repo (độ sâu ≤ 2).
- **Bảo mật mặc định (Local-Only Security):**
  - Chỉ lắng nghe trên loopback (`127.0.0.1` / `::1`), xác thực Bearer token (`crypto.timingSafeEqual`), chặn request có header `Origin` (`403`), khoá đường dẫn trong phạm vi workspace/repo hợp lệ (symlink-safe & case-insensitive Windows path jail), và `install.ps1` bắt buộc xác thực **SHA256** từ `checksums.sha256`.

---

## Cấu trúc mã nguồn & Build từ đầu (Build from Source)

```text
.
├── install.ps1                 # One-line irm installer / updater / uninstaller (SHA256-verified)
├── vscode-extension/           # All-in-One VS Code Extension + embedded dual-stack MCP SSE Hub (.vsix)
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
