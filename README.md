# Gemini Enterprise IDE

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** — không cần Node.js, không cần `npx`, không cần mở terminal, không cần file `mcp-config.json`.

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
3. Bấm nút **`Gemini Chat`** ở góc dưới thanh Status Bar VS Code để mở cửa sổ `https://business.gemini.google` và sử dụng ngay!

## Gỡ cài đặt 1 dòng (One-Line Uninstall)

```powershell
$env:GEMINI_IDE_UNINSTALL='1'; irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex
```

### Biến môi trường tuỳ chọn (`install.ps1`)

| Biến môi trường | Mặc định | Mô tả |
| --- | --- | --- |
| `GEMINI_IDE_VERSION` | `latest` | Phiên bản release cần cài (ví dụ `v0.2.0` hoặc `latest`). |
| `GEMINI_IDE_NO_OPEN_BROWSER` | `0` | Đặt `1` để không tự mở `edge://extensions/` và Explorer sau khi cài. |
| `GEMINI_IDE_UNINSTALL` | `0` | Đặt `1` để gỡ cài đặt VS Code extension và thư mục dữ liệu cục bộ. |
| `GEMINI_IDE_DRY_RUN` | `0` | Đặt `1` để tải về, xác thực SHA256 và giải nén kiểm thử mà không thay đổi máy. |
| `GEMINI_IDE_REPO` | `kuratajr/gemini-enterprise-ide` | Ghi đè GitHub repository `owner/repo` nếu fork nội bộ. |
| `GEMINI_IDE_DOWNLOAD_BASE` | *(GitHub Releases)* | Ghi đè URL gốc để tải từ mirror nội bộ. |

---

## Tính năng nổi bật (Highlights)

- **All-in-One `.vsix` tích hợp sẵn MCP SSE Hub (`127.0.0.1:3006`):**
  Không cần cài Node.js hay chạy proxy ngoài; mở VS Code là MCP Hub tự khởi chạy.
- **10 Multi-Repo MCP Tools tích hợp sẵn:**
  - `vscode_list_workspaces`, `vscode_get_active_selection`, `vscode_get_diagnostics`, `vscode_get_open_tabs`, `vscode_open_file`, `vscode_apply_edit` (sửa trực tiếp qua `vscode.WorkspaceEdit`, hỗ trợ **`Ctrl+Z` Undo** ngay trong VS Code).
  - `repo_list_files`, `repo_read_file`, `repo_search_text`, `repo_write_file`.
- **Đa cửa sổ & Multi-Repo tự động (Multi-Window Leader Failover):**
  - Mở nhiều cửa sổ VS Code hoặc Multi-root Workspace cùng lúc: cửa sổ đầu tiên giữ vai trò **Leader** (`MCP :3006`), các cửa sổ còn lại ở chế độ **Standby** (`MCP Worker`) và tự động tiếp quản cổng `3006` khi cửa sổ Leader đóng.
  - Hỗ trợ `geminiIde.autoScanRoots` trong VS Code Settings để tự quét thêm Git repo (độ sâu ≤ 2) ngay cả khi chưa mở trong VS Code.
- **Luxury Obsidian Glass Browser Extension cho `business.gemini.google`:**
  - Hỗ trợ đầy đủ Shadow DOM lồng nhiều tầng của Gemini Enterprise Business (`ucs-standalone-app >> ucs-conversation >> ucs-fast-markdown >> ucs-code-block`).
  - **Toolbar Popup** hiện đại (Obsidian Glass): bật/tắt nhanh Sidebar, chọn chế độ hiển thị **`Luôn hiện` (`always`)** hoặc **`Chỉ khi bấm` (`on-click`)**, chuyển nhanh bố cục **`Push` / `Overlay`**.
- **Bảo mật mặc định (Local-Only Security):**
  - Chỉ lắng nghe trên `127.0.0.1`, xác thực Bearer token (`crypto.timingSafeEqual`), chặn request có header `Origin` (`403`), khoá đường dẫn trong phạm vi workspace/repo hợp lệ (symlink-safe & case-insensitive Windows path jail), và `install.ps1` bắt buộc kiểm tra **SHA256** từ `checksums.sha256` trước khi giải nén.

---

## Cấu trúc mã nguồn & Build từ đầu (Build from Source)

```text
.
├── install.ps1                 # One-line irm installer / updater / uninstaller (SHA256-verified)
├── vscode-extension/           # All-in-One VS Code Extension + embedded MCP SSE Hub (.vsix)
├── browser-extension-src/      # Edge/Chrome MV3 Extension (Shadow DOM + Obsidian Glass UI)
├── packaging/                  # Install.bat, Install.ps1, build-team-bundle.ps1, quick guide
├── LICENSE                     # GPL-3.0-or-later
├── LICENSE-UPSTREAM-MIT        # Upstream MIT license
└── THIRD_PARTY_NOTICES.txt     # Third-party dependency notices
```

```powershell
# 1. Build & package VS Code Extension (.vsix -> release/gemini-enterprise-ide-0.2.0.vsix)
Set-Location vscode-extension
npm ci
npm run type-check
npm run package:vsix

# 2. Build Browser Extension (dist/)
Set-Location ..\browser-extension-src
pnpm install
pnpm run build

# 3. Stage & package team release ZIP + checksums.sha256
Set-Location ..
powershell -NoProfile -ExecutionPolicy Bypass -File .\packaging\build-team-bundle.ps1
```

---

## Ghi nhận nguồn gốc & Giấy phép (Attribution & License)

- Browser extension (`browser-extension-src/`) được phát triển dựa trên **[andrewngcanton-gif/MCP-SuperAssistant-G](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G)** theo giấy phép **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)** — xem [LICENSE](./LICENSE).
- Kế thừa từ dự án gốc **[srbhptl39/MCP-SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant)** theo giấy phép **MIT** — xem [LICENSE-UPSTREAM-MIT](./LICENSE-UPSTREAM-MIT).
- Toàn bộ thông báo giấy phép thư viện bên thứ ba nằm trong [THIRD_PARTY_NOTICES.txt](./THIRD_PARTY_NOTICES.txt).
