# Tra cứu thử hóa đơn mua vào

Chạy `npm run gdt:preview` tại thư mục backend với Node.js 22 trở lên. Mở liên kết 127.0.0.1 in trong terminal trên cùng máy. Mỗi lần chạy phục vụ một người và một lượt tải. Trang đóng dịch vụ sau khi hiển thị kết quả hoặc sau 30 phút không hoạt động. Có thể dừng bằng Ctrl+C.

1. Chọn một khoảng ngày ngắn có hóa đơn đã biết. Nhập MST, mật khẩu và CAPTCHA trên trang cục bộ. Tải lại trang đăng nhập để đổi CAPTCHA.
2. Số mẫu mặc định là 3 hóa đơn mới nhất. Chọn 0 nếu chỉ cần danh sách. Có thể chọn tối đa 50 mẫu. Nếu bật hóa đơn máy tính tiền, nhập thêm CAPTCHA cho mỗi trang của nguồn đó.
3. Đợi báo cáo. Đối chiếu tổng số với Cổng Thuế cho cùng khoảng ngày, cùng nguồn. Kiểm tra MST bên mua, MST bên bán, mẫu số, ký hiệu, số hóa đơn, các dòng hàng, thuế và tổng tiền trên mẫu. Nếu có cảnh báo, kiểm tra các dòng tương ứng trước khi dùng dữ liệu.

Mỗi thư mục `outputs/gdt/run-*` chứa `list.json`, `report.json` và các mẫu theo vị trí trong danh sách tính từ 1. Ví dụ `0001.json` và `0001.xml` ứng với dòng đầu tiên. Lỗi tải từng tệp được ghi riêng. Khi hết phiên, chạy lại để đăng nhập. Phạm vi tối đa 366 ngày, chia từng đợt 30 ngày.

Thông tin đăng nhập chỉ dùng trong bộ nhớ. Tệp hóa đơn lưu trên đĩa ở dạng chưa mã hóa, đã được Git bỏ qua. Chỉ chạy trên máy tin cậy, giới hạn người truy cập và xóa mẫu khi không cần. Không chia sẻ URL phiên, mật khẩu hay dữ liệu thật qua chat.

Đây là công cụ kiểm tra kết nối độc lập. Công cụ chưa xác thực chữ ký số XML, chưa đối soát tự động và không ghi cơ sở dữ liệu TPOIL. Tham khảo [mô tả giao tiếp của cộng đồng](https://github.com/buigiathanh/gdt-invoice-fetch-skill/blob/main/reference.md). Chạy kiểm thử ngoại tuyến bằng `npm test -- --runInBand src/infra/gdt`.
