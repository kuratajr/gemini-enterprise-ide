# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.2.2

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** — **không cần cài Node.js**, **không cần `npx`**, **không cần mở terminal**, **không cần file `mcp-config.json`**.

## 1. Cài đặt trong 30 giây

1. **Giải nén** file `GeminiEnterpriseIDE-v0.2.2.zip` (hoặc cài 1 dòng bằng PowerShell `irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex`).
2. Double-click **`Install.bat`**. Script sẽ tự động:
   - Tự tìm và cài file **`gemini-enterprise-ide-*.vsix`** vào VS Code.
   - Sao chép `browser-extension` sang thư mục cố định `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`.
   - Mở sẵn **`edge://extensions/`** và thư mục `browser-extension` trong Explorer.
3. Trên Microsoft Edge (`edge://extensions/`):
   - Bật **Developer mode** → bấm **Load unpacked** → chọn đúng thư mục **`%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`** vừa mở lên.
   - *(Sau bước này có thể xoá thư mục `.zip` đã giải nén.)*
4. Trong VS Code:
   - Nhấn **`Ctrl+Shift+P`** → chạy **`Developer: Reload Window`**.
   - Thanh Status Bar góc dưới sẽ hiện **`MCP :3006`** (hỗ trợ đồng thời IPv4 `127.0.0.1` + IPv6 `::1` cho `localhost`) và nút **`Gemini Chat`**.
5. Bấm **`Gemini Chat`** để mở `https://business.gemini.google` và dùng ngay!

> **Gỡ cài đặt khi cần:** chạy `Install.bat -Uninstall`, sau đó xoá extension trong `edge://extensions/`.

## 2. Tính năng nổi bật trên v0.2.2

- **Tự động chèn MCP ở lượt chat đầu (Zero-Friction First-Turn Auto-Inject):**
  Khi mở đoạn chat mới trên `business.gemini.google` và đã kết nối MCP, extension tự động chèn danh sách tool MCP ở lượt gửi đầu tiên — chỉ cần gõ yêu cầu và bấm Gửi/Enter (bật mặc định; tắt/bật trong Settings → `Tự chèn MCP ở lượt chat đầu`).
- **Dual-Stack `localhost` (`127.0.0.1` + `::1`):**
  MCP SSE Hub lắng nghe đồng thời cả IPv4 và IPv6 loopback trên Windows, giúp Edge/Chrome kết nối ngay lập tức tới `http://localhost:3006/sse` không bị timeout.
- **Draggable Floating Orb (`44x44px`) & Compact Floating Panel:**
  Mặc định khởi động gọn gàng thành một **Icon nổi** kéo thả tự do quanh màn hình, không che khung chat; bấm để mở bảng điều khiển gọn nhẹ, bấm `Esc` để thu gọn, và bấm **`Đặt lại vị trí`** 1 chạm trong Toolbar Popup hoặc Settings.
- **1-Click `Mở VS Code` & `Tự mở VS Code`:**
  Chưa mở VS Code? Bấm **`Mở VS Code`** ngay trên Toolbar Popup, thanh trạng thái khi Disconnected, hoặc header bảng nổi — hoặc bật **`Tự mở VS Code`** để tự khởi chạy VS Code và tự kết nối lại mỗi khi bạn bấm mở bảng lúc đang Offline.

## 3. Cách thêm nhiều repository tự động

- **Mở trực tiếp trong VS Code (tự động 100%):** Mở nhiều cửa sổ VS Code hoặc **Multi-root Workspace** — các cửa sổ tự bầu leader (`MCP :3006`) và tự chuyển quyền khi đóng cửa sổ chính.
- **Tự quét thư mục mẹ:** Vào VS Code Settings (`Ctrl+,`), tìm **`geminiIde.autoScanRoots`** và thêm các thư mục mẹ chứa code (ví dụ `C:\code`, `D:\work`). Hub tự tìm Git repo (độ sâu ≤ 2) bên trong.

## 4. Mẹo cho IT / Team Lead (Triển khai 1 bước cho cả công ty)

- Đẩy `browser-extension/` lên **Microsoft Edge Add-ons Store** (*Hidden* / *Private*), **Chrome Web Store** (*Private / Org-only*), hoặc phân phối tự động qua **`ExtensionInstallForcelist`** (Group Policy / Intune).
- Khi trình duyệt đã được cấp sẵn extension, mỗi dev chỉ cần cài đúng **1 file `gemini-enterprise-ide-0.2.2.vsix`** (`code --install-extension gemini-enterprise-ide-0.2.2.vsix`)!
