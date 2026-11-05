# Thiết kế báo cáo tồn hằng ngày sau khi tham khảo hệ thống và Excel

Ngày nghiên cứu: 02/11/2026.

## 1. Phạm vi

Thiết kế cho doanh nghiệp kinh doanh xăng dầu có hàng ở nhiều nguồn/kho và khách đã mua nhưng chưa rút. Hai câu hỏi chính là **công ty còn bao nhiêu** và **khách còn bao nhiêu chưa rút**. Giữ cách xem đơn giản, nhưng có thể so với đầu ngày.

Đã đọc tài liệu công khai của các nhà cung cấp và mở trực tiếp hai workbook tải từ trang nhà cung cấp. Đây là tham khảo báo cáo và thiết kế mới, không phải đánh giá mua phần mềm hoặc tuyên bố đã truy cập phiên bản thương mại của từng hệ thống.

## 2. Nguồn tham khảo và điều rút ra

### SAP Oil & Gas / S/4HANA

Tài liệu Stock Projection Worksheet mô tả các chiều địa điểm, mặt hàng, chủ hàng, lô và bồn. Trang Basis phân biệt tồn theo sổ với tồn vật lý và việc tính theo đầu/cuối ngày. Đây là căn cứ để giữ riêng **địa điểm chứa hàng**, **mặt hàng**, **phần hàng của ai** và **mốc thời gian**. Không lấy cơ chế dự báo/phân bổ của SAP làm yêu cầu cho báo cáo đơn giản này.

Nguồn:
- https://help.sap.com/docs/SAP_S4HANA_ON-PREMISE/0f4ab800d01c4366b0c9aaff06a64320/55a1cf535b804808e10000000a174cb4.html
- https://help.sap.com/docs/SAP_ERP/3f42f39c7e59483b9095d75f5145ec23/3da0cf535b804808e10000000a174cb4.html?version=6.17.latest

### Petrosoft CStoreOffice

Daily Fuel Inventory xem tồn theo loại nhiên liệu và ngày được chọn. Consolidated Fuel Inventory có tồn đầu, mua, bán, đo bồn và chênh lệch; người xem có thể chuyển giữa tổng và chi tiết, mở theo từng loại nhiên liệu. Tài liệu Reports hỗ trợ xuất Excel. Áp dụng: nhóm theo mặt hàng, xem tổng trước, mở chi tiết khi cần, giữ liên hệ với đầu ngày.

Nguồn:
- https://help.petrosoftinc.com/Content/Reports/Fuel_Reports/daily_fuel_inventory_report.htm
- https://help.petrosoftinc.com/Content/Reports/Fuel_Reports/consolidated_fuel_inventory_report.htm
- https://help.petrosoftinc.com/Content/Reports/b_reports.htm

### Titan Cloud

Tài liệu Inventory Overview phân biệt màn tổng nhiều địa điểm và màn một địa điểm. Màn tổng không có đồ thị bồn; có thể mở địa điểm để xem chi tiết. Hệ thống ghi thời điểm cập nhật dữ liệu; thư viện còn phân biệt đọc cuối ngày, tồn theo ca và lịch sử. Áp dụng: ngày/giờ dữ liệu rõ ràng, tổng quan gọn, chi tiết kho ở lớp sau. Không đưa đồ thị bồn vào trang quản lý khi không có dữ liệu đo bồn.

Nguồn:
- https://titancloud.helpjuice.com/inventory-overview
- https://titancloud.helpjuice.com/standard-fuel-reports
- https://titancloud.helpjuice.com/en_US/reports/reports-page

### MISA AMIS

Tài liệu Tổng hợp tồn kho có đầu kỳ, nhập, xuất, cuối kỳ; cho chọn kho, kỳ và đơn vị, tùy chỉnh cột và xuất Excel/PDF. Áp dụng: cấu trúc thời gian quen thuộc với người dùng Việt Nam, chỉ giữ trường cần đọc, đơn vị được ghi rõ. Không bê toàn bộ cột kế toán/giá trị vào trang sếp chỉ cần số lượng.

Nguồn: https://helpact.misa.vn/kb/bao-cao-tong-hop-ton-kho/

### Odoo

Tài liệu consignment phân biệt nơi giữ với chủ sở hữu; báo cáo tồn có Owner và Locations. Áp dụng nguyên tắc tách vị trí với phần hàng của ai. Không đồng nhất hàng nhà cung cấp ký gửi trong Odoo với nghĩa vụ khách mua chưa rút của doanh nghiệp này: phải tiếp tục tính theo sổ hàng gửi của hệ thống hiện tại.

Nguồn: https://www.odoo.com/documentation/18.0/applications/inventory_and_mrp/inventory/shipping_receiving/daily_operations/owned_stock.html

### File Excel xăng dầu PumpDesk — đã mở trực tiếp

Workbook tải từ trang mẫu gồm 5 sheet nghiệp vụ và một Read me. Sheet `3 Stock!A4:H6` có Tank, Fuel, Opening, Delivered, Dispensed, Book stock, Dip, Variance. `F5` tính tồn sổ từ đầu + giao vào − xuất; `H5` đối chiếu Dip − Book stock. Phần Reconciliation tham chiếu các sheet khác. Các số lượng trên một số sheet vẫn là đầu vào mẫu, không mặc nhiên tất cả tự kết nối.

Áp dụng: số dư phải truy được về phát sinh; tách kiểm tra số đo khỏi tính tồn theo sổ. Mẫu này phục vụ cây xăng, không có phần khách mua chưa rút nên không dùng nguyên xi.

Trang: https://pumpdesk.in/templates/petrol-pump-daily-sales-report

File gốc: https://pumpdesk.in/templates/petrol-pump-daily-sales-report.xlsx

Bản đã đọc: `tmp/stock-report-research/pumpdesk-daily-sales.xlsx`.

### File Excel Smartsheet — đã mở trực tiếp

Sheet `Basic Inventory Control!B4:N8` là bảng danh mục, số tồn, giá trị và mức đặt lại. `I5` lấy giá nhân lượng; `B5` so lượng với mức đặt lại. Mẫu phù hợp minh họa bảng có cấu trúc và cột tính toán, nhưng không có chu trình tồn ngày hoặc phân chia công ty/khách. Không dùng các cảnh báo đặt hàng của mẫu cho xăng dầu khi doanh nghiệp chưa có ngưỡng.

Trang: https://www.smartsheet.com/free-excel-inventory-templates

File: https://www.smartsheet.com/sites/default/files/2025-03/IC-Excel-Basic-Inventory-Control-Template-Example-8566.xlsx

Bản đã đọc: `tmp/stock-report-research/smartsheet-basic-inventory.xlsx`.

## 3. Kết luận thiết kế cho doanh nghiệp

Đề xuất **báo cáo tồn theo ngày, nhóm theo mặt hàng**, kết hợp cách xem tổng/chi tiết với đối chiếu đầu ngày.

Không có một mẫu được khảo sát nào khớp hoàn toàn với công thức và nguồn hàng gửi của doanh nghiệp này. Bố cục sau là lựa chọn thiết kế rút ra từ các nguồn, không phải tuyên bố đây là một chuẩn ngành bắt buộc.

### Một mặt hàng là một khối, không chia sang hai bảng khác trục

Ví dụ cấu trúc cho Dầu DO 0.05S:

| Phần hàng | Đầu ngày | Thay đổi trong ngày | Còn lại |
| --- | ---: | ---: | ---: |
| **Công ty** | Số đầu ngày | Cuối − đầu | **Số hiện tại/cuối ngày** |
| **Khách chưa rút** | Tổng khách đầu ngày | Cuối − đầu | **Tổng khách chưa rút** |
| ↳ Giang Nam Hà Tĩnh | Đầu | Chênh lệch | Còn lại |
| ↳ Sơn Hải | Đầu | Chênh lệch | Còn lại |
| **Tổng tại kho theo sổ** | Tổng | Tổng | **Tổng** |

- Mỗi khối có tên mặt hàng đầy đủ, đúng phẩm cấp, không chỉ mã khó nhớ.
- Nhìn mặc định chỉ có Công ty, Khách chưa rút và Tổng tại kho. Nút có chữ **Xem 2 khách** mở các dòng khách ngay trong khối đó.
- Chỉ hiện khách có số đầu/cuối hoặc phát sinh trong ngày; giữ trường hợp đã rút hết hôm nay để thấy biến động khi bật so sánh. Khi chỉ xem số dư, có thể ẩn khách đã hết hàng.
- Cột Còn lại là điểm nhìn chính. Tăng/giảm là thông tin giải thích, không tự đánh đỏ/đánh xanh như tốt/xấu.
- Mặc định chỉ hiện Phần hàng/Còn lại. Bật **So với đầu ngày** khi cần xem đầu ngày và thay đổi. Đây là hai mức chi tiết của cùng một báo cáo.
- Các mặt hàng xếp dọc để dùng được trên điện thoại và in Excel. Không cộng tất cả xăng và dầu thành một số lớn làm chỉ tiêu chính.
- Điện thoại giữ Phần hàng và Còn lại; nếu bật so sánh thì đặt đầu ngày dưới tên, thay đổi dưới số hiện tại.

### Phía trên

Tên báo cáo, ngày, thời điểm dữ liệu và đơn vị. Hôm nay ghi **Đến 16:00**; ngày đã kết thúc ghi **Đến hết ngày**. Không gắn nhãn đã chốt nếu chưa có quy trình chốt. Có nút tải Excel, làm mới và lựa chọn xem so với đầu ngày.

### Chi tiết nguồn và bất thường

Kho, nhà cung cấp, TP/NCC và lô mở từ số dư khi cần. Không đặt tất cả thành cột trên màn đầu. Ghi chú chưa phân loại nguồn đặt gần mặt hàng liên quan. Thiếu hàng trả khách theo mã, số âm và lệch đối soát phải hiện rõ, kể cả khi tổng các mã còn dương.

Khi khách gửi chưa có phân bổ theo kho, giữ số khách ở phạm vi công ty. Không ghép giả khách với kho để tạo một bảng trông đầy đủ.

## 4. Định nghĩa để báo cáo không gây hiểu nhầm

Ký hiệu tại cùng mặt hàng/phạm vi/mốc thời gian:

- G: tổng nguồn hàng tại kho theo sổ.
- C: khách đã mua còn chưa rút theo sổ hàng gửi.
- M = G − C: phần còn lại của công ty theo cách quản lý hiện tại.

Chênh lệch trong ngày = số tại thời điểm báo cáo − số đầu ngày. Tính riêng cho G, C và M; kiểm tra `ΔM = ΔG − ΔC`.

**Không gọi mọi chênh lệch này là nhập/xuất vật lý.** Khi khách mua thêm nhưng chưa rút, G chưa đổi, C tăng và M giảm. Khi khách rút đúng lượng đã mua, G và C cùng giảm, M có thể không đổi. Bởi vậy cột chung “Thay đổi” phù hợp để xem cả công ty và khách mà không lẫn với báo cáo bơm/bồn.

Khi mở chi tiết khách, dùng các nhãn Mua thêm, Đã rút, Điều chỉnh/trả. Khi mở chi tiết kho, dùng đúng loại nhập/xuất/điều chuyển/điều chỉnh của chứng từ. Không lấy `stockStates.sellableQty` thay cho M, và không trừ khách lần nữa khỏi quyền bán đã tính.

Tồn theo sổ khác số đo bồn. Nếu có số đo, trình bày phần đối chiếu riêng, cùng mốc và cùng cơ sở đo. Không cộng lít thực tế với V15; chưa có dữ liệu thì ghi rõ chưa có, không thay bằng 0.

## 5. Thiết kế Excel

Một workbook cho một ngày báo cáo, gồm hai sheet hữu ích:

### TON_NGAY

Một báo cáo nhóm theo từng mặt hàng, mỗi nhóm gồm các cột:

**Phần hàng/khách | Đầu ngày | Thay đổi | Còn lại**

Tên mặt hàng nằm ở tiêu đề nhóm. Các dòng khách được nhóm/thu gọn dưới tổng Khách chưa rút. Công ty và số cuối ngày được nhấn vừa phải. Tránh cộng trùng tổng khách với từng khách khi tính tổng tại kho.

Có ngày, giờ và đơn vị ở phần đầu; cố định tiêu đề khi cuộn, lặp tiêu đề khi in. In vừa chiều ngang, cho phép nhiều trang dọc. Không tạo sheet riêng cho mỗi đối tác, không ép chữ nhỏ để vừa một trang.

### PHAT_SINH

Bảng chi tiết chuẩn dạng Excel Table, lọc được:

**Ngày nghiệp vụ | Chứng từ | Mặt hàng | Khách nếu có | Kho | Nguồn TP/NCC | Loại phát sinh | Số lượng có dấu**

Giữ số dư đầu ngày và nguồn phát sinh đủ để truy ngược. Mọi dòng chi tiết phải có định danh ổn định; nếu một nghiệp vụ ảnh hưởng cả tổng kho và nghĩa vụ khách thì phân biệt rõ hai loại ảnh hưởng, không cộng thành hai lần xuất vật lý.

Số tổng/biến động có công thức hoặc liên kết từ số chi tiết tương ứng; báo cáo xuất từ cùng ảnh chụp dữ liệu với màn hình. Không dùng cột nhập tay để điều chỉnh cho khớp.

## 6. Dữ liệu của bản xem trước

Số cuối lấy theo ảnh người dùng gửi: tổng DO 5.271.621, khách DO 690.945, công ty DO 4.580.676; tổng E10 3.291.155, khách E10 1.111.155, công ty E10 2.180.000.

**Số đầu ngày trong bản xem trước là giả lập để minh họa cách đọc; chênh lệch tính từ số giả lập đó.** Không phải số đối soát hoặc số thực tế lấy từ cơ sở dữ liệu.

DO đầu ngày minh họa: tổng 5.600.000, khách 850.000, công ty 4.750.000. E10: tổng 3.400.000, khách 1.250.000, công ty 2.150.000. Các dòng khách và tổng trong ví dụ phải cộng khớp.

Phạm vi lần này là nghiên cứu và thiết kế. Chưa áp dụng bố cục mới vào ứng dụng hoặc thay đổi bộ xuất Excel đang chạy.
