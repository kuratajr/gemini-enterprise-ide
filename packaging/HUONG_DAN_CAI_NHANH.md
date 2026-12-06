# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.2.0

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** — **không cần cài Node.js**, **không cần `npx`**, **không cần mở terminal**, **không cần file `mcp-config.json`**.

## 1. Cài đặt trong 30 giây

1. **Giải nén** file `GeminiEnterpriseIDE-v0.2.0.zip` ra một thư mục bất kỳ.
2. Double-click **`Install.bat`**. Script sẽ tự động:
   - Cài đặt extension **`gemini-enterprise-ide-0.2.0.vsix`** vào VS Code.
   - Sao chép `browser-extension` sang thư mục cố định `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`.
   - Tự mở trang **`edge://extensions/`** trên Microsoft Edge và mở sẵn cửa sổ Explorer tại thư mục `browser-extension`.
3. Trên Microsoft Edge (`edge://extensions/`):
   - Bật **Developer mode** (Chế độ nhà phát triển).
   - Bấm **Load unpacked** → chọn đúng thư mục **`%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`** vừa mở lên.
   - *(Sau bước này bạn có thể xoá thư mục `.zip` đã giải nén.)*
4. Trong VS Code:
   - Nhấn **`Ctrl+Shift+P`** → gõ và chọn **`Developer: Reload Window`**.
   - Nhìn góc dưới thanh Status Bar sẽ thấy nút **`Gemini Chat`** và trạng thái **`MCP :3006`** (hoặc `MCP Worker`).
5. Bấm nút **`Gemini Chat`** ở thanh Status Bar VS Code để mở cửa sổ `https://business.gemini.google` và sử dụng ngay!

> **Gỡ cài đặt khi cần:** chạy `Install.bat -Uninstall` (hoặc `powershell -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1 -Uninstall`), sau đó xoá extension trong `edge://extensions/`.

## 2. Cách thêm nhiều repository tự động

Bạn có 2 cách (có thể dùng kết hợp):

- **Cách 1 — Mở trực tiếp trong VS Code (tự động 100%):**
  Cứ mở nhiều cửa sổ VS Code hoặc mở **Multi-root Workspace** (*File → Add Folder to Workspace...*). Mọi cửa sổ tự động kết nối về cùng 1 MCP SSE Hub ở cổng `3006` và tự chuyển quyền leader khi bạn đóng cửa sổ chính.
- **Cách 2 — Tự quét thư mục mẹ chứa nhiều repo:**
  Mở VS Code Settings (**`Ctrl+,`**), tìm **`geminiIde.autoScanRoots`** và thêm đường dẫn các thư mục mẹ chứa code (ví dụ `C:\code`, `D:\work`). Hub sẽ tự tìm các Git repo (độ sâu ≤ 2) ngay cả khi chưa mở cửa sổ VS Code cho repo đó.

Các cài đặt khác trong VS Code Settings (`Ctrl+,` → tìm `geminiIde`):
- `geminiIde.enableEmbeddedMcpServer`: bật/tắt MCP SSE Hub tích hợp (mặc định `true`).
- `geminiIde.ssePort`: cổng SSE cục bộ (mặc định `3006`).
- `geminiIde.chatUrl`: URL mở khi bấm nút `Gemini Chat` (mặc định `https://business.gemini.google`).

## 3. Mẹo cho IT / Team Lead (Triển khai 1 bước duy nhất cho cả công ty)

Hiện tại dev chỉ cần thêm thao tác *Load unpacked* một lần vì trình duyệt chưa lấy extension từ Store. Để rút gọn xuống **đúng 1 bước cài duy nhất (chỉ cài 1 file `.vsix`)** cho toàn team:

- **Phương án A (Store nội bộ / ẩn):** Đẩy thư mục `browser-extension/` lên **Microsoft Edge Add-ons Store** (chế độ *Hidden* / chỉ người có link) hoặc **Chrome Web Store** (chế độ *Private / Org-only*).
- **Phương án B (Triển khai tự động qua IT Policy):** Cấu hình Group Policy / Microsoft Intune **`ExtensionInstallForcelist`** (Edge/Chrome Enterprise Policy) để trình duyệt tự động cài và tự động cập nhật `browser-extension` cho mọi máy trong tổ chức.

Khi `browser-extension` đã được phân phối qua Store hoặc Policy, mỗi developer chỉ cần cài đúng **1 file `gemini-enterprise-ide-0.2.0.vsix`** (`code --install-extension gemini-enterprise-ide-0.2.0.vsix`) — không cần bật Developer mode, không cần Load unpacked!
