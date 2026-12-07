# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.4.0

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** với browser extension **`Supper Assistant GE`** (chỉ chạy duy nhất trên `business.gemini.google`, không ảnh hưởng các trang web khác) — **không cần cài Node.js**, **không cần `npx`**, **không cần mở terminal**, **không cần file `mcp-config.json`**.

## 1. Cài đặt trong 30 giây

1. **Giải nén** file `GeminiEnterpriseIDE-v0.4.0.zip` (hoặc cài 1 dòng bằng PowerShell `irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex`).
2. Double-click **`Install.bat`**. Script sẽ tự động:
   - Tự tìm và cài file **`gemini-enterprise-ide-*.vsix`** vào VS Code.
   - Sao chép `browser-extension` sang thư mục cố định `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`.
   - Mở sẵn **`edge://extensions/`** và thư mục `browser-extension` trong Explorer.
3. Trên Microsoft Edge (`edge://extensions/`):
   - Bật **Developer mode** → bấm **Load unpacked** → chọn đúng thư mục **`%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`** vừa mở lên.
   - *(Sau bước này có thể xoá thư mục `.zip` đã giải nén.)*
4. Trong VS Code:
   - Nhấn **`Ctrl+Shift+P`** → chạy **`Developer: Reload Window`**.
   - Thanh Status Bar góc dưới sẽ hiện **`MCP :3006`** (hỗ trợ song song **Streamable HTTP `/mcp`** & **`/sse`**, tự bảo vệ loopback) và nút **`Gemini Chat`**.
5. Bấm **`Gemini Chat`** để mở `https://business.gemini.google` — trên Windows, VS Code và Gemini Chat tự động **Auto-Snap 65/35** song song ngay trên màn hình hiện tại!

> **Gỡ cài đặt khi cần:** chạy `Install.bat -Uninstall`, sau đó xoá extension **`Supper Assistant GE`** trong `edge://extensions/`.

## 2. Tính năng nổi bật trên v0.4.0

- **Bảo mật 5 lớp mặc định (5-Layer Hub Defense):**
  - Chặn mọi request web cross-origin (`403`, không còn wildcard `*`), chỉ cho phép extension origin hợp lệ trên loopback.
  - Tự ghép nối Bearer Token qua `GET /v1/pair` (`crypto.timingSafeEqual`, chặn brute-force `429`, chỉ gửi token tới `localhost`/`127.0.0.1`/`[::1]`, bật mặc định qua `geminiIde.requireHubAuth`).
  - Bảo vệ file nâng cao: chặn NTFS ADS, symlink/junction/hardlink và tệp nhạy cảm (`.env`, `*.pem`, `*.key`, `.git`, `credentials.json`; đọc nhạy cảm tắt mặc định qua `geminiIde.allowSensitiveRead`), ghi tệp nguyên tử (`atomicWriteFile`) kèm lưu **Snapshot Undo**.
  - Tự động che secret (PEM / API key / token) trên mọi đầu ra tool & nhật ký kiểm toán JSONL.
- **Streamable HTTP `/mcp` + Smart Head/Tail Context Truncation:**
  Giao thức **Streamable HTTP (`POST /mcp`)** là transport chính (giữ nguyên `/sse` tương thích ngược), kèm cắt gọn thông minh kết quả dài >24 KB (giữ 8 KB đầu + 15 KB cuối để không bao giờ mất stacktrace hoặc tóm tắt lỗi).
- **Safe-Auto (3 mức thực thi) + Diff Approve + 1-Click Undo:**
  - Chọn nhanh trong **Settings → Chế độ thực thi Tool**: **`Safe Auto`** (mặc định — tự chạy tool `READ`, hỏi duyệt kèm **Inline Diff Preview** cho tool `WRITE` / chạy lệnh), **`Thủ công`**, hoặc **`Full Auto`**.
  - Gắn nhãn **`READ`** / **`WRITE`** rõ ràng trong danh sách Tools, thanh trạng thái chế độ + **Shield** trên Floating Panel, nút **Undo** 1 chạm ngay trên thẻ Tool Card (`repo_undo_edit`), và bộ nút chẩn đoán 1 chạm (**Test Hub · Ghép nối Token · Bỏ qua thẻ cũ · Copy Prompt**).
- **25 Built-in Tools + Hybrid `ripgrep` (`rg`) + Async FIFO Jobs:**
  - Bổ sung 12 công cụ mới: **`repo_stat`**, **`repo_read_image`** (đọc ảnh PNG/JPEG/WebP/GIF đa phương thức), **`repo_patch_file`** (sửa file nguyên tử kiểm tra trùng khớp + trả `undoId`), **`repo_move`**, **`repo_delete`** (tự sao lưu Undo), **`repo_undo_edit`**, **`exec_tool`** (allowlist `git`/`rg`/`tsc`/`npm_test`/`pnpm_test`/`bun_test`/`pytest`/`go_test`/`cargo_check` với ống `O(1)`-RAM), và 5 công cụ hàng đợi chạy nền **`job_submit` / `job_wait` / `job_status` / `job_list` / `job_cancel`**.
  - `repo_search_text` tự ưu tiên **`ripgrep` (`rg`)** `O(1)`-RAM và tự chuyển về bộ quét `fs.promises` 16 luồng nếu máy chưa cài `rg`.
- **Tối ưu trình duyệt `O(N)` Shadow DOM & ProseMirror Native Paste:**
  `collectShadowRoots` có micro-cache `120 ms` kết hợp quét 1 lượt trong `geTelemetry` giúp giảm mạnh CPU khi Gemini đang stream; chèn văn bản ưu tiên `ClipboardEvent('paste')` gốc của ProseMirror.
- **Powertools Dashboard v0.4.0 (Bảo mật Hub, Async Jobs & Strict Per-Account Tracking):**
  - Thêm thẻ **Bảo mật Hub (5-Layer Defense)** (Transport, Auth, bộ đếm CSRF / đường dẫn mật / secret đã che / Snapshot Undo) và **Async Jobs Queue (FIFO)** ngay trong tab Servers.
  - Tiếp tục tách riêng hoàn toàn số liệu từng tài khoản đang đăng nhập (`csesidx` + tên hiển thị), cửa sổ **5 giờ** & **hôm nay**, **Soft Cap riêng từng account**, Heatmap 12 tuần, 11 Browser Tools (`browser_screenshot_tab` + mở khoá 1 chạm), Multi-MCP Aggregator, 6 Multi-Tab Swarm Tools & Safe Business Turn Gate.

## 3. Cách thêm nhiều repository tự động

- **Mở trực tiếp trong VS Code (tự động 100%):** Mở nhiều cửa sổ VS Code hoặc **Multi-root Workspace** — các cửa sổ tự bầu leader (`MCP :3006`) và tự chuyển quyền khi đóng cửa sổ chính.
- **Tự quét thư mục mẹ:** Vào VS Code Settings (`Ctrl+,`), tìm **`geminiIde.autoScanRoots`** và thêm các thư mục mẹ chứa code (ví dụ `C:\code`, `D:\work`). Hub tự tìm Git repo (độ sâu ≤ 2) bên trong.

## 4. Mẹo cho IT / Team Lead (Triển khai 1 bước cho cả công ty)

- Đẩy `browser-extension/` lên **Microsoft Edge Add-ons Store** (*Hidden* / *Private*), **Chrome Web Store** (*Private / Org-only*), hoặc phân phối tự động qua **`ExtensionInstallForcelist`** (Group Policy / Intune).
- Khi trình duyệt đã được cấp sẵn extension, mỗi dev chỉ cần cài đúng **1 file `gemini-enterprise-ide-0.4.0.vsix`** (`code --install-extension gemini-enterprise-ide-0.4.0.vsix`)!
