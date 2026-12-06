# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.2.5

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** với browser extension **`Supper Assistant GE`** (chỉ chạy duy nhất trên `business.gemini.google`, không ảnh hưởng các trang web khác) — **không cần cài Node.js**, **không cần `npx`**, **không cần mở terminal**, **không cần file `mcp-config.json`**.

## 1. Cài đặt trong 30 giây

1. **Giải nén** file `GeminiEnterpriseIDE-v0.2.5.zip` (hoặc cài 1 dòng bằng PowerShell `irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex`).
2. Double-click **`Install.bat`**. Script sẽ tự động:
   - Tự tìm và cài file **`gemini-enterprise-ide-*.vsix`** vào VS Code.
   - Sao chép `browser-extension` sang thư mục cố định `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`.
   - Mở sẵn **`edge://extensions/`** và thư mục `browser-extension` trong Explorer.
3. Trên Microsoft Edge (`edge://extensions/`):
   - Bật **Developer mode** → bấm **Load unpacked** → chọn đúng thư mục **`%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`** vừa mở lên.
   - *(Sau bước này có thể xoá thư mục `.zip` đã giải nén.)*
4. Trong VS Code:
   - Nhấn **`Ctrl+Shift+P`** → chạy **`Developer: Reload Window`**.
   - Thanh Status Bar góc dưới sẽ hiện **`MCP :3006`** (kết nối trực tiếp `localhost:3006` không lỗi CORS/PNA) và nút **`Gemini Chat`**.
5. Bấm **`Gemini Chat`** để mở `https://business.gemini.google` — trên Windows, cửa sổ VS Code và Gemini Chat tự động **Auto-Snap 65/35** song song ngay trên màn hình hiện tại!

> **Gỡ cài đặt khi cần:** chạy `Install.bat -Uninstall`, sau đó xoá extension **`Supper Assistant GE`** trong `edge://extensions/`.

## 2. Tính năng nổi bật trên v0.2.5

- **Thu gọn `<function_result>` & system prompt thành Obsidian Glass pill gọn sạch trên `business.gemini.google`:**
  Các khối kết quả trả về `<function_result>`, `[SuperAssistant tools ...]` và `[MCP SuperAssistant reminder]` trong bong bóng chat người dùng tự động thu gọn thành pill tóm tắt ngắn gọn (ví dụ `ok · index.html · 669 lines`), giữ câu hỏi của bạn luôn hiển thị rõ ràng và bấm để mở xem đầy đủ JSON/text bất cứ lúc nào.

- **Kết nối `localhost:3006` mượt mà không vướng CORS/PNA:**
  MCP SSE Hub lắng nghe dual-stack loopback (`127.0.0.1` + `::1`), hỗ trợ đầy đủ CORS preflight (`mcp-protocol-version`, Private Network Access) và browser extension cấp sẵn quyền host loopback (`localhost`, `127.0.0.1`, `[::1]`).
- **Auto-Snap 65/35 song song trên Windows (đa màn hình):**
  Khi bấm **`Gemini Chat`** ở thanh Status Bar VS Code (hoặc chạy lệnh **`Gemini IDE: Snap VS Code & Gemini Side-by-Side`**), VS Code tự căn trái **65%** và cửa sổ Gemini Chat tự căn phải **35%** đúng theo màn hình hiện tại (an toàn với taskbar). Tuỳ chỉnh trong VS Code Settings (`Ctrl+,`):
  - `geminiIde.autoSnapSideBySide` (mặc định `true`): bật/tắt tự căn 2 cửa sổ song song.
  - `geminiIde.chatSplitRatio` (mặc định `0.35`, phạm vi `0.25`–`0.55`): tỷ lệ chiều rộng dành cho cửa sổ Gemini Chat.
- **Tự động chèn MCP ở lượt chat đầu (Zero-Friction First-Turn Auto-Inject):**
  Khi mở đoạn chat mới trên `business.gemini.google` và đã kết nối MCP, extension tự động chèn danh sách tool MCP ở lượt gửi đầu tiên (bật mặc định; tuỳ chỉnh trong Settings → `Tự chèn MCP ở lượt chat đầu`).
- **Draggable Floating Orb (`44x44px`) & 1-Click `Mở VS Code`:**
  Mặc định gọn thành **Icon nổi** kéo thả tự do, bấm để mở bảng điều khiển gọn nhẹ, bấm **`Mở VS Code`** 1 chạm từ Toolbar Popup / thanh Disconnected / header bảng nổi (hoặc bật **`Tự mở VS Code`** khi mở bảng lúc Offline).

## 3. Cách thêm nhiều repository tự động

- **Mở trực tiếp trong VS Code (tự động 100%):** Mở nhiều cửa sổ VS Code hoặc **Multi-root Workspace** — các cửa sổ tự bầu leader (`MCP :3006`) và tự chuyển quyền khi đóng cửa sổ chính.
- **Tự quét thư mục mẹ:** Vào VS Code Settings (`Ctrl+,`), tìm **`geminiIde.autoScanRoots`** và thêm các thư mục mẹ chứa code (ví dụ `C:\code`, `D:\work`). Hub tự tìm Git repo (độ sâu ≤ 2) bên trong.

## 4. Mẹo cho IT / Team Lead (Triển khai 1 bước cho cả công ty)

- Đẩy `browser-extension/` lên **Microsoft Edge Add-ons Store** (*Hidden* / *Private*), **Chrome Web Store** (*Private / Org-only*), hoặc phân phối tự động qua **`ExtensionInstallForcelist`** (Group Policy / Intune).
- Khi trình duyệt đã được cấp sẵn extension, mỗi dev chỉ cần cài đúng **1 file `gemini-enterprise-ide-0.2.5.vsix`** (`code --install-extension gemini-enterprise-ide-0.2.5.vsix`)!
