# Trung tâm sao lưu

Màn hình **Quản trị → Sao lưu dữ liệu**, đường dẫn `/settings/backups`, yêu cầu quyền `system.rbac.admin` ở cả route và API. Các thao tác tạo, tải, kiểm tra, xóa và đổi lịch ghi vào nhật ký hệ thống.

## Vận hành

- Chạy web, Redis và worker hiện có. Worker xử lý hàng đợi `system-backups`; concurrency toàn hàng đợi là 1. Lịch hằng ngày dùng BullMQ Job Scheduler, múi giờ `Asia/Ho_Chi_Minh`; không cần thêm cron của OS.
- Worker phải có PostgreSQL client với `pg_dump` tương thích phiên bản server. Có thể đặt `PG_DUMP_PATH` thành đường dẫn tuyệt đối của executable. Khi không đặt biến này, worker thử `pg_dump` trên PATH; trên Windows còn tự tìm bản client mới nhất đã cài trong `Program Files/PostgreSQL/<version>/bin`. Ví dụ cấu hình riêng: `PG_DUMP_PATH="C:/Program Files/PostgreSQL/17/bin/pg_dump.exe"` trong `.env`; khởi động lại worker sau khi đổi cấu hình môi trường. Kết nối lấy từ `DATABASE_URL`; mật khẩu chuyển qua biến môi trường của tiến trình con, không đưa vào tham số dòng lệnh hay lịch sử sao lưu.
- Trong **Cấu hình → Nơi lưu sao lưu**, nhập đường dẫn tuyệt đối trên máy chạy worker, ví dụ `D:\Backups\TPOIL` hoặc `/srv/backups/tpoil`. Hệ thống tạo thư mục nếu chưa có, kiểm tra quyền ghi khi lưu cấu hình và kiểm tra lại bằng tài khoản worker trước khi sao lưu. Không chọn thư mục public/uploads, mã nguồn hoặc gốc ổ đĩa. Thư mục qua symlink tới vị trí bị cấm cũng bị từ chối.
- Đổi nơi lưu chỉ áp dụng cho bản sao lưu mới. Bản cũ không tự di chuyển; tải, kiểm tra và xóa vẫn dùng vị trí riêng của từng bản. Tác vụ đã xếp hàng giữ nguyên nơi lưu lúc tạo.
- `BACKUP_DIR` mặc định là `storage/backups` trong thư mục làm việc: đây là vị trí cố định giữ lịch sử JSON và `policy.json`, đồng thời là nơi lưu gói mặc định khi chưa chọn thư mục khác. Web và worker phải dùng **cùng một volume bền vững**, cùng `BACKUP_DIR`, và cùng truy cập được đường dẫn lưu đã chọn. Không di chuyển index hay thay `BACKUP_DIR` sau khi có dữ liệu nếu chưa có kế hoạch chuyển lịch sử. Thư mục lưu không được đưa qua static server.
- Gói ZIP chứa `database.dump` (PostgreSQL custom), `manifest.json`, `RESTORE.txt`. Phạm vi `DATABASE_FILES` thêm các tệp thường trong `uploads` và `storage` của worker, bỏ symlink, thư mục index và tất cả nơi lưu backup đã ghi trong lịch sử để tránh đóng gói lại các bản backup. Tệp ngoài hai thư mục này, Google Drive, Redis, source và secrets môi trường không được bao gồm.
- Đây là bản sao lưu online: PostgreSQL dump có snapshot giao dịch riêng; các tệp được đọc sau đó và **không có tính nhất quán nguyên tử với database**. Cần backup nhất quán toàn hệ thống thì dùng quy trình bảo trì/script VPS có dừng các tiến trình ghi.
- Gói hiện **chưa mã hóa**, lưu cục bộ, chưa tự đồng bộ ngoài máy chủ. Phải bảo vệ volume ở cấp hạ tầng và có bản ngoài máy chủ cho phục hồi thảm họa. UI hiển thị đúng các giới hạn này.
- Lịch mặc định tắt, lưu giữ 30 ngày. Dọn bản quá hạn chỉ sau một lần sao lưu thành công và luôn giữ bản thành công mới nhất. Không chạy script backup VPS từ API; lịch/script VPS hiện có độc lập với lịch trong màn hình này.
- Mã SHA-256 được tính sau khi tạo ZIP; nút kiểm tra đọc lại toàn bộ tệp và đối chiếu. Nó không phải phép thử phục hồi database.
- Khi worker ngừng, các job đã xếp hàng vẫn ở Redis. BullMQ xử lý stalled job khi worker trở lại. Trạng thái UI tự làm mới 10 giây. Không xóa Redis để "làm sạch" hàng đợi đang vận hành.

## Phục hồi

1. Chọn bản thành công, kiểm tra SHA-256, tải gói ZIP và giải nén vào nơi hạn chế truy cập.
2. Trên môi trường cách ly, tạo database trống, dùng PostgreSQL cùng major và chạy `pg_restore --no-owner --no-acl --exit-on-error --dbname=<database-test> database.dump`. Không chạy vào database production đang hoạt động.
3. Khôi phục các tệp nội bộ nếu gói có, kiểm tra liên kết giữa tệp và database. Tắt scheduler/worker/tích hợp gửi thật trong môi trường thử.
4. Đối chiếu số lượng và số tiền đơn hàng, công nợ, số dư, hóa đơn; thử đăng nhập và mở tệp.
5. Khi nghiệm thu, lên lịch bảo trì, backup trạng thái hiện tại, dừng tất cả tiến trình ghi và thực hiện phương án chuyển đổi đã kiểm thử. Màn hình không cung cấp nút ghi đè database production.

## Triển khai Docker

Image worker cần `postgresql-client` đúng major, không chỉ có thư viện `pg`. Cấu hình mount thư mục backup bền vững dùng chung web/worker, dung lượng đủ và quyền ghi phù hợp trước khi bật lịch. Tệp được tạo với mode 0600, thư mục mới với mode 0700 trên hệ thống hỗ trợ POSIX. Không bật lịch trong UI nếu đang chạy một lịch VPS trùng giờ mà chưa tính đến tải hệ thống.
