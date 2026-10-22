# Rà soát luồng kho — 13/10/2026

Phạm vi: mã nguồn hiện tại của backend và các màn hình kho liên quan trong frontend, bao gồm các thay đổi chưa commit. Đây là rà soát mã và kiểm chứng bằng dữ liệu giả lập, chưa kiểm tra dữ liệu hoặc bản triển khai thực tế. Không thay đổi mã nghiệp vụ hay dữ liệu.

## Cách hệ thống đang vận hành

Hệ thống có ba lớp số liệu cần phân biệt:

- **Kho thực tế:** sổ `InventoryLedgerEntry`, số dư theo kho × mặt hàng × chủ hàng × lô trong `StockBalance`.
- **Khả dụng:** `InventoryAvailabilityBalance` theo kho × mặt hàng × chủ hàng; lượng có thể bán = tồn thực tế − đang giữ − chờ giải phóng − bị khóa. Nhập, xuất và đảo bút toán cập nhật cả sổ và số dư trong transaction.
- **Kho kế toán:** `AccountingInventoryEntry`, tăng theo hóa đơn mua, giảm theo hóa đơn bán. Việc xuất hóa đơn không tự làm hàng rời kho thực tế. Chênh lệch hai lớp có thể là chênh lệch thời điểm hoặc vị trí ghi hóa đơn, không mặc nhiên là lỗi tồn.

| Nghiệp vụ | Luồng hiện tại | Thời điểm thay đổi tồn thực tế |
|---|---|---|
| Mua thông thường | Đơn mua được duyệt → yêu cầu nhận hàng nháp → kho xác nhận → tạo lô, ghi nhập → chờ hóa đơn NCC → giải phóng khi hóa đơn được ghi sổ | Khi kho xác nhận nhận hàng |
| Mua đối ứng | Kho xác nhận hàng cho đơn DAY_TRADE đã được duyệt → không treo chờ hóa đơn NCC → thử giữ cho đơn bán và tạo công việc xuất khi đủ hàng | Khi xác nhận nhập/xuất |
| Mua lô thương mại | Lượng mua/đã có hóa đơn được theo dõi ở vị thế lô → tạo phiếu rút → kho xác nhận rút → tạo phiếu nhập và lô kho; không giữ chờ hóa đơn lần nữa | Khi xác nhận phiếu rút |
| Mua TERM | Phiếu nhận hàng → xác nhận ghi nhập; có nhánh hủy/đảo nhập | Khi xác nhận hoặc đảo phiếu nhận |
| Bán hàng | Duyệt → giữ hàng theo nguồn TP/NCC, NCC và FIFO → lệnh xuất theo kho → kho xác nhận số thực xuất/lô → tiêu thụ hàng giữ trước, trừ tồn sau → ghi giá vốn và đối soát bán | Khi xác nhận lệnh xuất |
| Bán lô | Có vị thế hàng khách; lượng đã rút chỉ tăng khi kho xác nhận lần giao | Khi xác nhận lần giao |
| Hàng bán trả lại | Phiếu trả gắn chứng từ xuất → kho xác nhận → nhập về các lô đã xuất, hoàn giá vốn theo nguồn xuất | Khi xác nhận phiếu trả |
| Chuyển kho | Nháp → xác nhận → đang chuyển → hoàn tất; trừ kho đi khi xuất chuyển, cộng kho đến khi nhận | Ở hai bước xuất và nhận; giữa hai bước là hàng đang chuyển |
| Đối chiếu hằng ngày | Nhập file NCC → ánh xạ → so chứng từ nhận/xuất theo ngày, số phiếu/xe, mặt hàng và lượng ACTUAL/V15 → giải trình → chốt | Không tự điều chỉnh tồn |

Đối chiếu hằng ngày hiện là **đối chiếu chứng từ**. Parser có đọc `closingQty` ở một mẫu file nhưng thuật toán chưa đối chiếu số dư cuối ngày với sổ kho. Vì vậy chốt phiên không chứng minh được tồn đo bồn hoặc tồn cuối ngày đã khớp.

## Các điểm cần sửa trước

### 1. P1 — Chuyển kho thông thường không lưu được dù đủ hàng

`warehouse-operations.service.ts:1774,1799` dùng `remaining.isPositive()` để kiểm tra lượng còn thiếu. Với `Prisma.Decimal`, `Decimal(0).isPositive()` trả `true`. Khi phân bổ vừa đủ, lượng còn lại bằng 0 vẫn bị ném `STOCK_LOT_ALLOCATION_FAILED`; vòng lặp cũng có thể tạo thêm dòng 0.

Đã chạy lại phương thức thật với mock: yêu cầu 50, tồn 200, khả dụng 100 vẫn bị lỗi sau khi đã phân bổ đủ 50. Transaction thực tế sẽ rollback.

Điều chỉnh: dùng `greaterThan(0)` / `lessThanOrEqualTo(0)` cho kiểm tra lượng, không dùng dấu của Decimal. Cùng mẫu lỗi có ở `purchase-term-cost-layer.service.ts:128,154` trong API preview giá vốn riêng; nhánh `previewConsumeInTx` dùng khi xuất bán đã dùng phép so sánh đúng.

### 2. P1 — Chuyển kho gắn đơn bán bị kẹt khi nhận hàng

`dispatchMovement` giải phóng hàng giữ tại kho đi (`warehouse-operations.service.ts:1880`). Khi hết dòng giữ, `releaseReservationLine` đổi phiếu cha thành `CONSUMED` (`inventory-core.service.ts:670–682`). Khi nhận chuyển, `arriveMovement` tạo dòng giữ mới trên cùng phiếu cha rồi gọi kích hoạt (`warehouse-operations.service.ts:1996`); kích hoạt chỉ nhận phiếu `DRAFT` hoặc `ACTIVE` (`inventory-core.service.ts:500–507`).

Đã tái hiện: giải phóng toàn bộ 100 → phiếu `CONSUMED` → kích hoạt tại kho đến báo `RESERVATION_NOT_ACTIVATABLE`. Khi luồng này được dùng trên DB, bước nhận rollback, phiếu còn đang chuyển.

Ngoài ra, nhánh nhận chỉ đổi `SalesOrderLine.issueWarehouseId` (`warehouse-operations.service.ts:2007`), chưa đồng bộ hoặc thay thế `SalesDelivery` đang chờ ở kho cũ. Đây là điểm cần xử lý cùng bản sửa để lệnh xuất tiếp theo dùng đúng kho mới.

Điều chỉnh: tách rõ giải phóng, tiêu thụ và chuyển hàng giữ; không đóng phiếu như đã xuất bán trong khi chuyển. Đồng bộ lệnh xuất, hàng đợi, thông báo và kiểm tra đơn vẫn còn hiệu lực khi nhận. Khóa chứng từ/kiểm tra phiên bản khi đổi trạng thái chuyển để tránh hai người cùng xuất/nhận.

### 3. P1 — Tính khả dụng theo lô thiếu kho và chủ hàng

`sales-reservation.service.ts:149–195` và `warehouse-operations.service.ts:281–385` gom hàng giữ/chờ/khóa chỉ theo `inventoryLotId`. Nhánh chọn lại lô lúc xác nhận xuất cũng dùng cách này (`sales-reservation.service.ts:836–917`). Một lô có thể nằm ở nhiều kho sau chuyển kho, nên các khoản hạn chế ở kho B đang bị trừ cả vào kho A.

Đã tái hiện: cùng lô có A=100, B=100; B giữ 30. FIFO trả A=70 và B=70, trong khi đúng là A=100 và B=70. Tổng bị hụt 30 giả; khi xuất/chọn NCC có thể báo thiếu hàng không đúng.

Phiếu giữ thủ công được tạo không gắn lô (`warehouse-operations.service.ts:1260–1267`), nên cách tính theo lô cũng chưa phân bổ phần giữ này. Số tổng có thể đúng trong khi ma trận theo lô vẫn hiển thị cao hơn lượng thực sự có thể bán.

Điều chỉnh: thống nhất khóa số liệu kho × mặt hàng × chủ hàng × lô cho mọi chỗ tính khả dụng, và có quy tắc phân bổ phiếu giữ không gắn lô. Dùng chung phép tính cho FIFO, ma trận, chuyển kho và xác nhận xuất.

### 4. P1 — Sau khi sửa lỗi 0, chuyển kho thường có thể chọn lô bị hạn chế

`saveTransfer` kiểm tra khả dụng tổng, nhưng khi chia lô lại lấy `stock.actualQty` theo FIFO, không trừ hạn chế riêng lô (`warehouse-operations.service.ts:1743–1797`). Lõi ghi sổ kiểm tra tồn lô không âm và bất biến khả dụng tổng, chưa kiểm tra hạn chế còn bám lô nào.

Trong mock ở mục 1, lô cũ có 100 đang chờ hóa đơn, lô mới có 100 tự do; yêu cầu chuyển 50 được phân bổ từ lô đang chờ. Hiện lỗi kiểm tra 0 ngăn lưu. Sau khi sửa riêng lỗi 0, phép kiểm tra tổng vẫn cho qua: tồn còn 150 − chờ 100 = khả dụng 50, dù lô chờ chỉ còn 50 nhưng hạn chế vẫn là 100 ở kho đi.

Điều chỉnh: nếu chuyển chỉ dùng hàng tự do, phải lấy khả dụng từng lô. Nếu cho phép chuyển hàng chờ/khóa, phải chuyển cả hạn chế đến kho mới bằng nghiệp vụ riêng. Kiểm tra lại ngay lúc xuất chuyển, vì phân bổ lúc tạo nháp chưa bảo đảm hàng còn rảnh lúc xuất.

### 5. P1 — Hóa đơn một phần giải phóng toàn bộ phiếu nhập

Tạo hóa đơn cho phép lượng nhỏ hơn lượng nhận (`supplier-invoices.service.ts:406–422`). Khi post hóa đơn, hệ thống lấy các phiếu nhập liên quan rồi giải phóng toàn bộ hạn chế còn hoạt động của phiếu (`supplier-invoices.service.ts:741–748`, `goods-receipt-posting.service.ts:216–237`).

Ví dụ nhận 100 đang chờ hóa đơn, post hóa đơn 60: mã hiện tại giải phóng cả 100. Điều này không khớp quy tắc đang thể hiện trong code là hàng chờ hóa đơn chưa được bán. Nhánh hủy hóa đơn lại khôi phục theo lượng gốc của hạn chế, chưa trừ các hóa đơn khác vẫn còn hiệu lực; đồng thời bỏ qua `v15Qty` khi khôi phục (`goods-receipt-posting.service.ts:279–299`).

Điều chỉnh: tính lượng đã được bảo đảm bởi tổng hóa đơn còn hiệu lực cho từng dòng nhận, chỉ giải phóng/khôi phục phần chênh lệch ACTUAL và V15. Nếu nghiệp vụ thực sự cho phép một chứng từ mở toàn bộ lô, phải thể hiện đó là quyết định giải phóng riêng, không suy ra tự động từ hóa đơn một phần.

### 6. P1 nếu dùng phân quyền theo kho — Kiểm tra phạm vi chưa đồng nhất

Xuất bán và đối chiếu hằng ngày dùng `SalesWarehouseScopeService.assertCanAct`. API vận hành kho và xác nhận nhập thương mại chỉ kiểm tra quyền chức năng, chưa nhận actor có phạm vi kho để kiểm tra kho đi/kho đến. Các route đọc và tạo yêu cầu tại `goods-receipts.controller.ts:24–40` cũng chưa có `RequirePermissions`; `PermissionsGuard` cho qua khi không có khai báo quyền.

Màn frontend đã ẩn thao tác giải phóng phiếu giữ gắn đơn bán, nhưng backend `changeReservation` vẫn chấp nhận thay đổi trực tiếp cho các phiếu đó (`warehouse-operations.service.ts:1285–1335`). Ẩn nút không bảo vệ được API.

Điều chỉnh: dùng kiểm tra quyền/phạm vi chung ở service cho cả nhập, xuất, giữ, chuyển, thẻ kho và báo cáo; bảo vệ phiếu giữ thuộc luồng bán ở backend. Mức ảnh hưởng phụ thuộc việc tổ chức đã dùng quyền theo site/kho hay chưa.

## Hoàn thiện sau các lỗi trên

1. **Nhận chuyển theo số thực nhận:** hiện API hoàn tất chỉ nhận ngày, số nhập kho đến sao chép số đã xuất. Chưa xử lý thực nhận thiếu, nhận nhiều lần, V15 thay đổi hoặc hao hụt. Cần nhập lượng nhận từng dòng; giữ phần chưa nhận ở trạng thái đang chuyển và xử lý hao hụt có chứng từ/duyệt.
2. **Thẻ kho đúng kỳ:** `goods-receipts.service.ts:240–241` dùng mốc UTC cho ngày, trong khi đối chiếu hằng ngày dùng +07:00. Ngày 13/10 ở VN bắt đầu từ 12/10 17:00 UTC, nên lọc hiện tại có thể bỏ 7 giờ đầu ngày và lấy thêm 7 giờ ngày kế tiếp. Thẻ kho giới hạn 1.000 dòng, có cờ `truncated`, nhưng `endingActualQty` chỉ là số dư đến dòng cuối được tải, chưa phải cuối kỳ nếu vượt giới hạn. Cần số dư cuối kỳ tính riêng, phân trang chi tiết và thống nhất múi giờ nghiệp vụ.
3. **Tồn dự kiến:** phân bổ thủ công chưa buộc phiếu nhập đã xác nhận và chưa trừ tổng lượng cùng dòng nhận đã phân bổ sang các nguồn dự kiến khác (`warehouse-operations.service.ts:1068–1127`). Đảo nhập cũng chưa hoàn tác các phân bổ dự kiến ở `reverseReceipt`. Cần cân bằng cả hai chiều và khóa/kiểm tra phiên bản khi phân bổ đồng thời.
4. **Phiếu giữ hết hạn:** có `expiresAt` nhưng chưa thấy job hết hạn hoặc lọc hết hạn trong tính khả dụng. Nếu hết hạn mang nghĩa tự giải phóng, cần thêm luồng và lịch sử sự kiện; nếu chỉ nhắc việc thì hiển thị rõ.
5. **Kiểm kê/điều chỉnh:** schema có chứng từ điều chỉnh và đổi chủ hàng, nhưng chưa thấy luồng API đầy đủ tạo/duyệt/ghi sổ cho các nghiệp vụ này. Đối soát file hằng ngày không thay thế kiểm kê. Nên có đối chiếu tồn đầu + nhập − xuất = tồn cuối và chứng từ điều chỉnh được duyệt cho chênh lệch thực tế.

## Kiểm chứng và thứ tự triển khai

Đã chạy 7 bộ kiểm thử hiện có: **53/53 qua**, gồm inventory core, trả hàng, giữ hàng theo đơn lô, đồng bộ/hủy lệnh xuất và logic đối chiếu hằng ngày. Các test đó chưa bao phủ các tình huống chuyển kho vừa tái hiện.

Đã chạy script `tmp/warehouse-flow-review-20261013.ts`: **3/3 tình huống lỗi xác nhận được** bằng phương thức thật và mock, gồm kiểm tra 0 khi tạo chuyển, vòng đời giữ hàng khi chuyển và FIFO cùng lô ở nhiều kho. Script cũng xác nhận lựa chọn lô chờ hóa đơn tại nhánh chuyển thường; đây là rủi ro sẽ lộ sau khi sửa lỗi 0. Không kết nối DB.

Ưu tiên sửa theo gói:

1. Sửa chuyển kho thường và chuyển kho gắn đơn, đồng bộ lệnh xuất; thêm kiểm thử chuyển hoàn chỉnh, nhập thiếu/nhận hai lần và thao tác đồng thời.
2. Chuẩn hóa khả dụng từng kho/chủ hàng/lô và hạn chế; sửa giải phóng theo hóa đơn một phần, V15 và hủy chứng từ.
3. Đồng nhất quyền theo kho, quyền API đọc/ghi, và bảo vệ phiếu giữ thuộc đơn bán.
4. Hoàn thiện thẻ kho, tồn dự kiến, hết hạn giữ và kiểm kê/điều chỉnh.

Sau khi sửa, cần đối chiếu dữ liệu thực tế: tổng sổ cái với số dư lô, tổng số dư lô với khả dụng tổng, hàng giữ/chờ/khóa với các bucket, hàng đang chuyển với xuất trừ nhận, và số dư giá vốn với lượng lô. Chưa có kết luận dữ liệu đang chạy có sai lệch hay không từ lần rà soát này.
