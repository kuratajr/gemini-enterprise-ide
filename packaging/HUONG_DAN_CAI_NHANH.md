# Hướng Dẫn Cài Nhanh — Gemini Enterprise IDE v0.3.2

Trọn gói **All-in-One** kết nối **VS Code** trực tiếp tới **Gemini Enterprise (`https://business.gemini.google`)** với browser extension **`Supper Assistant GE`** (chỉ chạy duy nhất trên `business.gemini.google`, không ảnh hưởng các trang web khác) — **không cần cài Node.js**, **không cần `npx`**, **không cần mở terminal**, **không cần file `mcp-config.json`**.

## 1. Cài đặt trong 30 giây

1. **Giải nén** file `GeminiEnterpriseIDE-v0.3.2.zip` (hoặc cài 1 dòng bằng PowerShell `irm https://raw.githubusercontent.com/kuratajr/gemini-enterprise-ide/main/install.ps1 | iex`).
2. Double-click **`Install.bat`**. Script sẽ tự động:
   - Tự tìm và cài file **`gemini-enterprise-ide-*.vsix`** vào VS Code.
   - Sao chép `browser-extension` sang thư mục cố định `%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`.
   - Mở sẵn **`edge://extensions/`** và thư mục `browser-extension` trong Explorer.
3. Trên Microsoft Edge (`edge://extensions/`):
   - Bật **Developer mode** → bấm **Load unpacked** → chọn đúng thư mục **`%LOCALAPPDATA%\GeminiEnterpriseIDE\browser-extension`** vừa mở lên.
   - *(Sau bước này có thể xoá thư mục `.zip` đã giải nén.)*
4. Trong VS Code:
   - Nhấn **`Ctrl+Shift+P`** → chạy **`Developer: Reload Window`**.
   - Thanh Status Bar góc dưới sẽ hiện **`MCP :3006`** (dual-stack `localhost:3006` không lỗi CORS/PNA) và nút **`Gemini Chat`**.
5. Bấm **`Gemini Chat`** để mở `https://business.gemini.google` — trên Windows, VS Code và Gemini Chat tự động **Auto-Snap 65/35** song song ngay trên màn hình hiện tại!

> **Gỡ cài đặt khi cần:** chạy `Install.bat -Uninstall`, sau đó xoá extension **`Supper Assistant GE`** trong `edge://extensions/`.

## 2. Tính năng nổi bật trên v0.3.2

- **Tối ưu hiệu năng toàn diện MCP Hub & Shadow DOM (v0.3.2):**
  Cache thông minh `WorkspaceContext` theo `mtimeMs`/TTL, chuyển toàn bộ `repo_read_file` / `repo_list_files` / `repo_write_file` / `repo_search_text` sang I/O bất đồng bộ song song (`fs.promises`, lọc trước tệp nhị phân & tìm buffer không cấp phát chuỗi UTF-8), tinh chỉnh TCP `noDelay` + Keep-Alive 60s + cache `O(1)` cho Multi-MCP Aggregator (**nhanh gấp 2.2x–6.3x**, đọc/ghi chỉ ~2.1–2.8 ms, burst 10 client song song ~866 req/s), đồng thời giảm mạnh số lượt duyệt 530+ ShadowRoot khi Gemini đang stream trên trình duyệt.

- **Thống kê tách riêng từng tài khoản đang đăng nhập (Strict Per-Account Tracking):**
  Tự động nhận diện tài khoản `business.gemini.google` hiện tại (`csesidx` + tên hiển thị), tách biệt hoàn toàn lịch sử lượt dùng theo cửa sổ **5 giờ** & **hôm nay**, **Soft Cap riêng từng account**, và trần thực tế khi chạm giới hạn — không bao giờ cộng dồn giữa các tài khoản khác nhau (hiển thị trên cả Toolbar Popup, tab **Stats**, và **Powertools Dashboard**).

- **Multi-MCP Aggregator Hub tích hợp trong `.vsix`:**
  Kết nối thêm nhiều MCP Server bên ngoài (stdio / HTTP / SSE) thông qua VS Code Settings `geminiIde.extraMcpServers` hoặc file `~/.gemini-enterprise-ide/mcp-servers.json`. Mỗi server được cô lập lỗi độc lập và tự phân nhóm công cụ theo namespace `<server>.<tool>` trong tab **Tools**.
- **11 Browser Tools + mở khoá 1 chạm:**
  Gồm đầy đủ công cụ đọc/điều khiển tab và chụp ảnh tab (`browser_screenshot_tab`). Vào **Settings → Quyền Trình duyệt (11 Browser Tools)** bấm **Mở cấp quyền Trình duyệt** để mở khoá toàn bộ trong 1 chạm.
- **Multi-Agent Swarm, Git Worktree & Opt-in Shell/CLI:**
  - **6 Swarm Tools** điều phối tối đa 4 tab worker `business.gemini.google` song song (`swarm_spawn_workers`, `swarm_status`, `swarm_read_board`, `swarm_post`, `swarm_focus_worker`, `swarm_close_worker`).
  - **`repo_worktree_manage`** tạo/liệt kê/xoá Git Worktree sạch trong `.worktrees/<name>` cho từng agent.
  - **`repo_run_command`** & **`swarm_dispatch_cli`** (opt-in tắt mặc định; bật trong VS Code Settings `geminiIde.enableShellTool` / `geminiIde.enableCliWorkers`).
- **Business Turn Gate an toàn cho Auto Execute:**
  Tự snapshot các thẻ code lịch sử khi tải trang/F5, đảm bảo **Auto Execute** không bao giờ tự chạy lại thẻ tool cũ và chỉ chạy thẻ mới sinh ra sau lượt gửi thật của bạn.
- **Powertools Usage / Context Dashboard & Tab `Stats`:**
  Vòng đo ngữ cảnh trực tiếp (Context Ring + `tok/s`) ngay cạnh thanh chat, tab **Stats** trong bảng nổi, và trang **Powertools Dashboard** đầy đủ (Heatmap 12 tuần, phân bổ Model, Soft Cap tuỳ chỉnh, Nhật ký Request/Tool, trạng thái Extra MCP Servers & Swarm Monitor — đo cục bộ từ phiên làm việc).
- **Thu gọn `<function_result>` & system prompt, Auto-Snap 65/35, First-Turn Auto-Inject & Floating Orb:**
  Thu gọn kết quả tool và system prompt thành pill **Obsidian Glass**, tự chèn MCP ở lượt chat đầu, **Icon nổi `44x44px`** kéo thả tự do, và 1-click **`Mở VS Code`**.

## 3. Cách thêm nhiều repository tự động

- **Mở trực tiếp trong VS Code (tự động 100%):** Mở nhiều cửa sổ VS Code hoặc **Multi-root Workspace** — các cửa sổ tự bầu leader (`MCP :3006`) và tự chuyển quyền khi đóng cửa sổ chính.
- **Tự quét thư mục mẹ:** Vào VS Code Settings (`Ctrl+,`), tìm **`geminiIde.autoScanRoots`** và thêm các thư mục mẹ chứa code (ví dụ `C:\code`, `D:\work`). Hub tự tìm Git repo (độ sâu ≤ 2) bên trong.

## 4. Mẹo cho IT / Team Lead (Triển khai 1 bước cho cả công ty)

- Đẩy `browser-extension/` lên **Microsoft Edge Add-ons Store** (*Hidden* / *Private*), **Chrome Web Store** (*Private / Org-only*), hoặc phân phối tự động qua **`ExtensionInstallForcelist`** (Group Policy / Intune).
- Khi trình duyệt đã được cấp sẵn extension, mỗi dev chỉ cần cài đúng **1 file `gemini-enterprise-ide-0.3.2.vsix`** (`code --install-extension gemini-enterprise-ide-0.3.2.vsix`)!
