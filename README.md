# Twitch Video & Clip Downloader Studio - Chuẩn CapCut 🎮🎬⚡

Ứng dụng desktop Windows, Web Studio và CLI dùng để tìm kiếm, lọc và tải **Twitch VOD** và **Twitch Clip**. Có thể giữ chất lượng gốc, xuất MP4 2K và gom nhiều video vào một thư mục.

Bộ tải và máy chủ dùng Node.js tiêu chuẩn, không có thư viện npm bên ngoài. Bản desktop đóng gói Electron cùng FFmpeg để chạy độc lập, không cần cài runtime trên máy sử dụng.

---

## 📁 Cấu trúc dự án

```text
twitch-video-downloader/
├── server.js              # Máy chủ HTTP & SSE phục vụ Web Studio, Search & REST API (Port: 3080)
├── cli.js                 # Giao diện dòng lệnh (CLI) tải nhanh video bằng Terminal (hỗ trợ 1-30 luồng)
├── start.bat              # Script 1-click khởi động trên Windows & tự mở trình duyệt tại port 3080
├── start.sh               # Script 1-click khởi động trên Linux / macOS
├── package.json           # Cấu hình dự án & kịch bản kiểm thử (test scripts)
├── public/
│   ├── index.html         # Bố cục Web Studio
│   ├── studio.css         # Giao diện responsive
│   └── studio.js          # Tìm kiếm, tải video và theo dõi hàng đợi
├── lib/
│   ├── twitch.js          # GraphQL Search & Filter theo Quốc gia / Giờ, Token CloudFront, Usher HLS Master CDN
│   ├── hls-downloader.js  # Bộ tải đa luồng song song (tối đa 30 luồng) các phân đoạn .ts + khôi phục Checkpoint
│   ├── ffmpeg.js          # Bộ điều khiển FFmpeg ghép nối (Remuxing) chuẩn CapCut (1080p & 2K Lanczos)
│   ├── task-manager.js    # Quản lý tác vụ nền, tải hàng loạt vào folder, phát SSE realtime
│   └── network.js         # HTTP/HTTPS Keep-Alive Connection Pool & Resilient Fetch
├── tests/                 # Bộ kiểm thử đơn vị và tích hợp (Unit & Integration Tests)
│   ├── twitch.test.js
│   ├── task-manager.test.js
│   ├── ffmpeg.test.js
│   └── server.test.js
└── README.md              # Tài liệu hướng dẫn sử dụng chi tiết
```

---

## ✨ Các tính năng nổi bật

### 1. 🔍 Tìm kiếm & Bộ lọc nâng cao:
- **Lọc theo Category (Game / Chủ đề):** Minecraft, VALORANT, GTA V, Just Chatting, League of Legends, Dota 2, Counter-Strike, Fortnite, Apex Legends, v.v.
- **Lọc theo Quốc gia / Khu vực (Ưu tiên Views cao):**
  - 🇻🇳 Việt Nam (Ưu tiên các streamer & video xem nhiều nhất VN)
  - 🇺🇸 Mỹ / Quốc tế (US/EN)
  - 🇯🇵 Nhật Bản (JP)
  - 🇰🇷 Hàn Quốc (KR)
  - 🇪🇸 Tây Ban Nha (ES)
  - 🇫🇷 Pháp (FR)
  - 🇩🇪 Đức (DE)
  - 🇧🇷 Brazil / Bồ Đào Nha (PT/BR)
  - 🇷🇺 Nga (RU)
  - 🇹🇭 Thái Lan (TH)
- **Lọc theo khoảng thời lượng (Between Từ ... Đến ...):**
  - Cho phép chọn chính xác khoảng thời gian video (Từ Min đến Max, ví dụ: 0 - 30p, 30p - 1h, 1h - 2h, 2h - 4h, > 4h...).
- **Sắp xếp thông minh:** Tự động ưu tiên **Lượt xem nhiều nhất (Views cao nhất)**, hoặc sắp xếp theo Mới phát sóng nhất, Thời lượng dài nhất / ngắn nhất.

### 2. Tải song song fMP4 và MPEG-TS

- Studio mặc định tải tối đa **30 phân đoạn HLS song song cho mỗi VOD**. CLI cho phép chọn từ 1 đến 30 luồng bằng `--threads`.
- Với fMP4, Studio tải phần khởi tạo song song với dữ liệu video và đưa các phân đoạn thẳng vào FFmpeg. MPEG-TS được ghép theo thứ tự playlist.
- Tiến độ hiển thị số phân đoạn, tốc độ tải, dung lượng và thời gian ước tính còn lại.
- Bộ đếm **Đã chạy** cập nhật theo phút/giây từ lúc video bắt đầu xử lý, không tính thời gian chờ. Khi hoàn tất, hàng đợi hiển thị tổng thời gian tải, ghép và chỉnh sửa.
- Khi chỉnh sửa, hiển thị phần trăm mã hóa/ghép đoạn trong bảng tiến độ và hàng đợi.

### 3. Thư mục lưu trên máy

- Windows mặc định lưu tại **`F:\Video donwload`**. Trên Linux và macOS, mặc định là `public/outputs`.
- Đặt biến môi trường `TWITCH_DOWNLOAD_DIR` trước khi khởi chạy để chọn vị trí khác. Ví dụ trong PowerShell, chạy `$env:TWITCH_DOWNLOAD_DIR = 'D:\Twitch'` rồi chạy `npm start`.
- Nhấn **Đổi thư mục** ở mục **Lưu vào máy**, nhập đường dẫn tuyệt đối rồi lưu. Cấu hình được nhớ sau khi khởi động lại với cùng `TWITCH_DOWNLOAD_DIR`; lượt tải mới dùng vị trí mới, các lượt đã xếp hàng giữ vị trí ban đầu. Video đã tải vẫn xem trước được sau khi đổi thư mục.
- Tải đơn có thể lưu ở thư mục gốc hoặc thư mục con đã nhập. Tải hàng loạt dùng chung thư mục con, mặc định là `CapCut_Batch`.

### 4. Hàng đợi tải video

- Các lượt tải chạy lần lượt và mỗi video được lưu thành một tệp riêng.
- Lọc hàng đợi theo trạng thái, tạm dừng hoặc tiếp tục, thử lại lượt tải có lỗi hoặc đã hủy và xem trước video đã tải xong.
- Danh sách kết quả tìm kiếm có vùng cuộn riêng và tự ẩn video vừa tải xong. Danh sách nhận diện video đã tải được giữ riêng khi xóa lịch sử, giúp bộ lọc tiếp tục loại các video này.

### 5. Cấu hình xuất MP4

- **Giữ chất lượng gốc** là mặc định của Web Studio. Clip MP4 được lưu trực tiếp. VOD được ghép bằng stream copy. Độ phân giải tùy theo nguồn Twitch.
- **Nâng lên 2K**, giữ giây chẵn/lẻ và xáo trộn đoạn cần mã hóa lại. Studio hỗ trợ NVIDIA NVENC và tự chuyển sang CPU khi GPU không dùng được.
- Bật **Tối ưu MP4 để xem trước khi tệp chưa tải hết** trong tùy chọn nâng cao nếu cần metadata MP4 ở đầu tệp. Tùy chọn này tăng thời gian xử lý.

---

## 🚀 Hướng dẫn khởi chạy

### Bản `.exe` portable cho Windows

Mở thư mục `dist/TwitchVideoDownloader` rồi nhấp đúp **`TwitchVideoDownloader.exe`**.
App mở trong **cửa sổ ứng dụng riêng**, có nút thu nhỏ, phóng to và đóng; không mở tab trình duyệt hay cửa sổ terminal.
Hỗ trợ Windows 10/11 64-bit. Máy sử dụng **không cần cài Node.js, Chrome, WebView2 hoặc FFmpeg**.
Giữ nguyên các tệp DLL, thư mục `resources`, `locales` và `ffmpeg.exe` cạnh EXE.
Khi chuyển máy, giải nén toàn bộ ZIP hoặc sao chép cả thư mục; riêng EXE không chứa hết bộ chạy.
Đóng cửa sổ là thoát app; app hỏi trước nếu đang xử lý video. Mở EXE lần nữa sẽ đưa cửa sổ hiện tại lên trước.

Mặc định dùng `F:\Video donwload` nếu có ổ F:, nếu không dùng `Downloads\TwitchVideoDownloader`
trong thư mục người dùng. Có thể đổi vị trí trong Studio hoặc đặt `TWITCH_DOWNLOAD_DIR`.
`FFMPEG_PATH` vẫn cho phép dùng FFmpeg khác. Bản desktop dùng một cổng nội bộ ngẫu nhiên trên `127.0.0.1`
cho API/SSE; giao diện và vòng đời đều nằm trong app. `PORT` chỉ áp dụng cho bản web chạy bằng `npm start`.

Để tự build: dùng **Windows x64 và Node.js >= 22**, cài FFmpeg (có tệp `LICENSE` ở thư mục cha của `bin`), rồi chạy:

```powershell
npm run build:exe
npm run test:exe
# Chép cả bộ chạy và EXE ra thư mục gốc dự án:
npm run build:exe -- --copy-to-root
```

Build dùng [bản Electron chính thức](https://www.electronjs.org/docs/latest/tutorial/application-distribution),
ghim phiên bản và SHA-256 trong `package.json`. Lần đầu tải runtime từ GitHub Electron;
các lần sau dùng cache đã kiểm tra checksum. Không chạy npm install hooks.
Chỉ đóng gói mã ứng dụng và giao diện; không đóng gói lịch sử hay video.
Kết quả nằm trong `dist/TwitchVideoDownloader`, kèm giấy phép Electron/Chromium/Node.js và FFmpeg.
`npm run test:exe` chép bản portable sang thư mục khác, chạy với `PATH` rỗng,
kiểm tra giao diện thật qua cổng debug chỉ bật trong kiểm thử, và lưu ảnh vào `build/desktop-qa`.
Tệp EXE hiện chưa ký số. Khi phân phối FFmpeg, cần tuân thủ giấy phép của bản build đi kèm.

### 1. Khởi chạy 1-Click trên Windows:
Chỉ cần nhấp đúp chuột vào file:
```cmd
start.bat
```
Script sẽ tự động tìm kiếm Node.js, khởi động máy chủ và mở trình duyệt tại địa chỉ:
👉 **`http://localhost:3080`**

### 2. Khởi chạy bằng dòng lệnh Node.js

```bash
npm start
```

Truy cập [http://localhost:3080](http://localhost:3080). Nếu cổng đang bận, máy chủ sẽ thử cổng tiếp theo và hiển thị URL trong terminal.

---

## 📡 Các API RESTful chính

- `POST /api/search`: Tìm kiếm & lọc video/clip (`query`, `category`, `country`, `hoursFilter`, `sortBy`).
- `POST /api/batch-download`: Tải nhiều video vào 1 folder chung (`items`, `targetFolder`, `resolution`, `concurrency`).
- `POST /api/info`: Phân tích URL Twitch đơn lẻ.
- `POST /api/download`: Đưa một video vào hàng đợi, hỗ trợ tham số concurrency.
- `GET /api/tasks/:id/events`: Nhận sự kiện tiến độ realtime qua SSE.
- `POST /api/tasks/:id/retry`: Tạo lượt tải mới từ nguồn Twitch và cấu hình của lượt tải lỗi hoặc đã hủy.
- `GET /api/history`: Lấy lịch sử video đã tải.

---

## 🧪 Kiểm thử tự động (100% PASS)
Chạy bộ kiểm thử toàn diện:
```bash
npm test
```
Kiểm thử bao gồm:
- URL Twitch & Category Search.
- Serialize ghi đĩa & Batch Folder Task Manager.
- FFmpeg CapCut Presets (1080p / 2K).
- Server API Search và Batch Download.
