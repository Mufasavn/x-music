# X music

Trình nghe nhạc offline cá nhân cho iPhone, dạng web app (PWA). Không cần App Store, miễn phí, dùng vĩnh viễn.

**Địa chỉ app:** https://mufasavn.github.io/x-music/

> Dự án dùng cho mục đích cá nhân. Chỉ tải những nội dung bạn có quyền sử dụng.

## Tính năng
- Chuyển âm thanh sang MP3 **256 / 320 kbps** ngay trên iPhone, hoặc giữ bản gốc (M4A).
- Tự lấy tên bài, ca sĩ và ảnh bìa.
- Folder theo thể loại, kéo thả bài vào folder, tìm kiếm.
- Sắp xếp: mới thêm, cũ trước, tên A–Z, hoặc tự kéo ≡ để xếp thứ tự trong từng folder.
- Trình phát: phát ngầm, điều khiển ở màn hình khoá, ngẫu nhiên, lặp lại, hẹn giờ tắt.
- Nghe hoàn toàn offline.

## Cài lên iPhone
1. Mở https://mufasavn.github.io/x-music/ bằng **Safari**, bấm **Chia sẻ**, chọn **Thêm vào MH chính**.
2. Cài app **a-Shell** (miễn phí) từ App Store.
3. Mở a-Shell, chạy lần lượt 2 lệnh sau. Chờ lệnh 2 chạy đến khi hiện chữ `DA CAI XONG`:
   ```
   curl -L -o ~/Documents/ytdl.py https://mufasavn.github.io/x-music/ashell/ytdl.py
   ```
   ```
   python ~/Documents/ytdl.py --setup
   ```
4. Tạo phím tắt tên **X music** trong app **Phím tắt**:
   - **Tác vụ 1, Thay thế văn bản:** bật Biểu thức chính quy. Ô "Tìm" dán `[^A-Za-z0-9_:/.?=&% -]`. Ô "Thay bằng" để trống. Ô "trong" chọn **Đầu vào phím tắt**.
   - **Tác vụ 2, a-Shell › Execute Command:** gõ `python ~/Documents/ytdl.py "[Văn bản đã thay thế]"`. Nếu có lựa chọn In App / In Extension thì chọn **In App**.
   - Bấm ⓘ, bật **Hiển thị trong Bảng chia sẻ** cho loại đầu vào **URL** và **Văn bản**.

## Dùng
- Dán link vào tab **Tải về**, bấm **Tải về**. Hoặc trong app YouTube bấm **Chia sẻ** rồi chọn **X music**.
- Tải xong, bấm **Nhập bài đã tải**, mở **a-Shell › XMusic**, chọn file. Hãy nhập trong vòng 7 ngày, vì a-Shell tự dọn file cũ. Nhạc đã nhập vào app không bị ảnh hưởng.
- Nếu tải bị lỗi, chạy lại `python ~/Documents/ytdl.py --setup` để cập nhật.

## Bảo mật
- Link được dựng lại từ mã video/playlist, nên không chèn được lệnh qua link.
- Chính sách CSP: app chỉ chạy mã của chính nó và chỉ được kết nối tới YouTube và i.ytimg.com.
- Bộ hỗ trợ yt-dlp-ios được khoá ở một phiên bản cố định và kiểm tra SHA-256 từng file.

## Thành phần bên thứ ba
- [lamejs](https://github.com/zhuker/lamejs): bộ mã hoá MP3 (LGPL, xem `lame.LICENSE.txt`).
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) và [yt-dlp-ios](https://github.com/yousif-toama/yt-dlp-ios): được cài trong a-Shell trên máy người dùng, không nằm trong repo này.
