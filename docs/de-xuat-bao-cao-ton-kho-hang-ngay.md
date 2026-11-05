# Báo cáo tồn kho hằng ngày

Thiết kế rút gọn ngày 02/11/2026, chỉ tập trung vào **tồn của khách** và **tồn của mình**.

## 1. Nội dung màn hình

Phía trên chỉ cần **Ngày báo cáo**, **giờ cập nhật** và **Tải Excel**.

### Tổng hợp theo mặt hàng

| Mặt hàng | Tổng tại kho | Của khách | Của mình |
| --- | ---: | ---: | ---: |
| DO | Số lượng | Số lượng | Số lượng |
| DO 01 | Số lượng | Số lượng | Số lượng |
| E5 | Số lượng | Số lượng | Số lượng |
| E10 | Số lượng | Số lượng | Số lượng |
| Tổng cộng | Tổng | Tổng | Tổng |

**Của mình = Tổng tại kho − Của khách.**

- **Tổng tại kho:** tồn theo sổ kho tại ngày xem, trong phạm vi hàng đang quản lý của báo cáo.
- **Của khách:** khách đã mua nhưng chưa rút hết, đã tính điều chỉnh và trả hàng theo nghiệp vụ.
- **Của mình:** phần còn lại sau khi trừ lượng của khách. Đây là tồn còn lại, không mặc nhiên là lượng được phép nhận bán mới.

Hai cột **Của khách** và **Của mình** in đậm. Ghi đơn vị một lần phía trên. Mặt hàng không còn tồn và không có nghĩa vụ với khách có thể ẩn mặc định. Chỉ cộng tổng khi cùng đơn vị và cơ sở đo.

Không mở sẵn các cột TP/NCC. Bấm vào mặt hàng khi cần xem chi tiết mã và kho. Nếu thiếu một mã nguồn thì ghi chú ngay tại dòng mặt hàng, dù tổng còn dương.

### Khách còn hàng chưa rút

Đặt ngay dưới bảng tổng hợp, không cần chuyển tab.

| Khách hàng | DO | DO 01 | E5 | E10 |
| --- | ---: | ---: | ---: | ---: |
| Mỗi khách một dòng | Còn lại | Còn lại | Còn lại | Còn lại |
| Tổng của khách | Tổng | Tổng | Tổng | Tổng |

Chỉ hiện khách còn số dư, giữ cả số dư âm để đối soát. Sắp khách có lượng còn lại lớn lên trước. Bấm vào số để xem phát sinh mua/rút nếu cần. Tổng từng mặt hàng phải khớp cột **Của khách** ở bảng trên.

Không cần bảng nhập–xuất theo ngày, biểu đồ, dự báo, số ngày đủ bán, KPI hoặc danh sách giao việc trên màn chính. Chi tiết kho/nguồn chỉ mở khi cần tìm hàng đang nằm ở đâu.

## 2. Minh họa bằng số đang lưu trong file

**Đây là số lưu để minh họa cách trình bày, chưa phải số chốt đúng ngày 01/11 hoặc tồn hiện tại.** Giữ nguyên nhãn mặt hàng của file. Đơn vị lít theo ngữ cảnh hệ thống.

| Mặt hàng | Tổng tại kho | Của khách | Của mình |
| --- | ---: | ---: | ---: |
| DO | 7.696.208 | 5.642.425 | **2.053.783** |
| DO 01 | 204.940 | 122.518 | **82.422** |
| E5 | 0 | 0 | **0** |
| E10 | 1.421.458 | 64.244 | **1.357.214** |
| Tổng cộng | 9.322.606 | 5.829.187 | **3.493.419** |

Nguồn: `docs/Tồn kho 1.6.2026.xlsx`, sheet `TỔNG HỢP`, các vùng `C20:F20` và `C54:F55`. Đã cộng độc lập các dòng và kiểm tra phép trừ, số học khớp.

Hai việc cần làm rõ trước khi dùng làm số chốt:

1. Trang tổng hợp ghi 01/11/2026 nhưng Thành Long, Quang Minh và Hoàng Hưng đã lấy số sau phát sinh 02/11. Riêng ba khách giảm tổng cộng 51.115 lít. Phải lấy mọi số về cùng ngày xem.
2. Ô `F57` nhập thêm 550.000 E10, làm `F58` thành 1.907.214, khác `F55` là 1.357.214. Cần xác định chứng từ và trạng thái khoản này trước khi cộng vào tổng tại kho. Không có hai kết quả cùng gọi là tồn cuối.

## 3. Áp dụng vào màn đang làm

Giữ các nguồn tính hiện có:

- `stockQty`: **Tổng tại kho**.
- `consignedQty`: **Của khách**.
- `remainingQty`: **Của mình**.
- `consignment.customers`: bảng khách còn hàng, đã gộp các mã nguồn theo khách và mặt hàng. `consignment.rows` giữ chi tiết nguồn khi mở số.

Rút bảng tổng quan về bốn cột. Bỏ Được bán, Được xuất và các cột mã mở sẵn khỏi màn chính. Bảng khách đặt ngay dưới. Chi tiết kho mở theo nhu cầu.

Trên điện thoại, mỗi mặt hàng là một dòng với **của mình** và **của khách**, mở ra mới thấy tổng tại kho/nguồn. Dùng lại MobileList hiện có.

Excel tải xuống chỉ cần hai sheet: **Tổng hợp** và **Khách còn hàng**. Cùng ngày, phạm vi và số liệu với màn hình.

## 4. Quy tắc tối thiểu

- Chọn ngày nào, cả hai bảng lấy cùng ngày đó. Hôm nay ghi Đến HH:mm; ngày đã qua ghi Đến hết ngày. Không gọi là đã chốt nếu chưa có bước chốt.
- Tồn theo sổ không tự đổi tên thành tồn đo bồn. Dùng cùng đơn vị cho tồn và hàng khách.
- Của khách đã nằm trong tổng tại kho thì chỉ trừ một lần để ra của mình.
- Không tự gán hàng khách gửi cho một kho nếu chưa có dữ liệu phân bổ.
- Số âm giữ nguyên, hiện đỏ và ghi lý do cần kiểm tra. Thiếu dữ liệu hiện Chưa có dữ liệu, không đổi thành 0.
- Không cộng hàng sắp về hoặc số bổ sung chưa rõ nguồn vào tồn đã ghi nhận.
- Tổng của khách ở hai bảng phải khớp. Mỗi mặt hàng phải thỏa: **Của khách + Của mình = Tổng tại kho**.

Đã triển khai màn ứng dụng và bộ xuất Excel theo bố cục hai bảng trên. File Excel gốc được giữ nguyên. Đã kiểm tra số học, bản xuất và hiển thị bằng dữ liệu kiểm thử; chưa xác nhận số tồn thực tế với cơ sở dữ liệu hoặc số đo kho.
