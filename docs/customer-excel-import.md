# Nhập khách hàng / nhà cung cấp từ Excel

Vào màn **Khách hàng** hoặc **Nhà cung cấp**, chọn **Nhập Excel → Tải mẫu**. Điền sheet `Nhập liệu`, giữ nguyên tiêu đề dòng 1. Sheet `Hướng dẫn` giải thích các cột và chứa ví dụ tham khảo, không tự nhập ví dụ vào danh mục.

- Mọi đối tác bắt buộc có **tên, mã số thuế, địa chỉ xuất hóa đơn**. Nhập tay và API áp dụng cùng yêu cầu; hồ sơ cũ thiếu thông tin phải bổ sung khi sửa hồ sơ.
- Mã đối tác có thể để trống trong Excel để hệ thống tự sinh. Kiểm tra trùng mã không phân biệt hoa/thường; MST so sánh sau khi bỏ khoảng trắng và dấu gạch nối. Kiểm tra trên toàn bộ danh mục đối tác, bao gồm hồ sơ đã xóa. Không tự gộp, khôi phục hoặc ghi đè hồ sơ cũ.
- Các dòng trùng trong cùng file đều được báo lỗi. Lỗi kèm số dòng thực tế trong Excel, kể cả khi file có dòng trống. Có thể tải danh sách lỗi CSV để đối chiếu với file gốc.
- Mã, MST, điện thoại, số tài khoản phải là ô văn bản để giữ nguyên số 0 đầu. Không nhận công thức. Có email thì kiểm tra định dạng; khai tài khoản ngân hàng thì phải đủ ngân hàng, số tài khoản và chủ tài khoản.
- TNPP suy ra cả khách hàng và NCC; TNDL dành cho khách hàng, TNDM dành cho NCC. Đối tác dịch vụ để trống loại thương nhân và có thể chọn thêm vai trò dịch vụ. Ngày phân loại nhận `dd/mm/yyyy`, `yyyy-mm-dd` hoặc ngày Excel; bỏ trống áp dụng ngày nhập theo cơ chế phân loại hiện tại.
- Nhóm đối tác và người phụ trách dùng mã danh mục có sẵn, không tự tạo danh mục từ tên. Bỏ trống nếu chưa cần phân công.
- Tối đa **500 dòng**, **5 MB**, hỗ trợ `.xlsx` và `.xls`.

## Lưu toàn bộ hoặc hủy toàn bộ

Preview chỉ kiểm tra file và danh mục hiện tại. Nút nhập bị khóa nếu còn dòng lỗi. Khi nhập, backend đọc lại file gốc và kiểm tra lại trong giao dịch PostgreSQL. Tất cả dòng dùng chung giao dịch; bất kỳ lỗi ghi nào cũng rollback toàn bộ. Lỗi ghi trả lại báo cáo dòng lỗi để người dùng xem và sửa.

Thêm/sửa thủ công và nhập Excel cùng dùng transaction-scoped advisory lock để tránh hai request đồng thời vượt qua kiểm tra trùng. Mã tự sinh được cấp sau khi giữ chỗ các mã đã khai trong file. Không thay đổi schema hay tự xử lý dữ liệu trùng đã tồn tại trước đó.

## API

Các endpoint yêu cầu đăng nhập và quyền `customers.create` (hoặc `system.rbac.admin`):

| Endpoint | Nội dung |
| --- | --- |
| `GET /customers/import/template?kind=CUSTOMER` | Tải mẫu khách hàng; đổi `kind=SUPPLIER` để lấy mẫu NCC |
| `POST /customers/import/preview` | Multipart `file` và `kind`; trả tổng số dòng, số dòng lỗi và lỗi từng dòng |
| `POST /customers/import` | Multipart cùng file và `kind`; kiểm tra lại rồi nhập toàn bộ |

## Kiểm tra

```powershell
node node_modules/jest/bin/jest.js customer-import --runInBand
node node_modules/typescript/bin/tsc -p tsconfig.build.json --noEmit
```

Kiểm tra thực tế PostgreSQL bằng cấu hình môi trường hiện tại:

```powershell
node scripts/check-customer-import.cjs
```

Script cuối kiểm tra lưu đối tác, vai trò, tài khoản ngân hàng, tự sinh mã, chống trùng và rollback khi dòng sau bị lỗi. Tất cả bản ghi thử nằm trong giao dịch bị rollback; script kiểm tra không còn bản ghi thử sau đó.
