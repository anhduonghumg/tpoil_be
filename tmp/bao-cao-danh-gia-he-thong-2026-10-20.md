# Đánh giá chất lượng hệ thống TPOIL — 20/10/2026

Đánh giá theo góc nhìn QA cho hệ thống nhiều phân hệ, ưu tiên tính đúng của nghiệp vụ, quyền truy cập, khả năng phục hồi và hiệu quả thao tác. Kết luận: hệ thống đã có nhiều thành phần nghiệp vụ tốt và kiểm thử hồi quy cho backend, nhưng cần xử lý các khoảng trống về bảo vệ API, kiểm soát chất lượng frontend và tính đầy đủ của báo cáo trước khi mở rộng sử dụng. Mobile và giao diện nên cải tiến theo luồng công việc, đồng thời dùng lại bộ thành phần chung đang có.

Đây là đánh giá mã nguồn tại workspace hiện tại và kết quả chạy kiểm tra tự động; không phải biên bản nghiệm thu toàn bộ chức năng trên môi trường triển khai. Workspace có nhiều thay đổi chưa commit từ trước; báo cáo phản ánh cả các thay đổi đó. Không sửa mã nghiệp vụ, không thao tác ghi lên dữ liệu kinh doanh trong đợt đánh giá.

**Phạm vi và giới hạn**

- Lập danh mục 32 thư mục phân hệ frontend, 34 thư mục module backend, 115 khai báo đường dẫn giao diện, 74 lớp controller và 626 khai báo endpoint. Đây là số khai báo trong mã nguồn, có thể gồm mã không đăng ký chạy; không phải số màn hình hoặc endpoint đã kiểm thử trực tiếp.
- Rà soát xuyên suốt các nhóm bán hàng, giữ/chuyển/bù hàng, rút/xuất kho, hóa đơn, công nợ, ngân hàng, mua TERM, danh mục, hợp đồng, tệp đính kèm, đăng nhập và phân quyền. Đọc sâu các điểm có rủi ro; không tuyên bố đã đọc từng dòng của mọi module.
- Công cụ phiên này không có trình duyệt khả dụng: chưa kiểm thử trực quan ở viewport mobile, chưa đo thời gian tải thực tế hoặc chạy thiết bị thật.
- Chưa thực hiện tải đồng thời trên cơ sở dữ liệu thật, khôi phục bản sao lưu, hoặc gọi phát hành hóa đơn/chuyển tiền bên ngoài.
- Nhãn bằng chứng: **Xác nhận** = quan sát trực tiếp từ code hoặc kết quả lệnh; **Rủi ro** = có đường đi trong thiết kế cần kiểm thử tích hợp; **Đề xuất** = nâng cấp sản phẩm, chưa phải lỗi được tái hiện.
- Ưu tiên: **P0** cần xử lý trước khi mở rộng triển khai; **P1** đưa vào đợt sửa gần nhất; **P2** cải tiến có kế hoạch. Mức ưu tiên là đánh giá dựa trên phạm vi ảnh hưởng, không phải điểm CVSS hay thống kê sự cố sản xuất.

**Các kiểm tra đã thực hiện**

| Kiểm tra | Kết quả | Diễn giải |
|---|---|---|
| Backend `npm.cmd test -- --runInBand` | Đạt 32 suite, 226 test | Các tình huống tự động hiện có; không chứng minh đầy đủ luồng tích hợp |
| Backend `npm.cmd run build` | Đạt | Biên dịch backend thành công |
| Frontend `npm.cmd run build` | Đạt, có cảnh báo gói lớn | Vite đóng gói được dù TypeScript còn lỗi |
| Frontend `npm.cmd run typecheck` | Không đạt | Lỗi tại banking, contracts, customers, cron, purchase-term, purchases, rbac, sales và supplierLocations |
| Frontend `npm.cmd run lint` | Đạt trong phạm vi cấu hình | Cấu hình chỉ áp dụng JS/JSX, bỏ qua phần lớn TS/TSX |
| Frontend `npm.cmd run test:menu` | Đạt 192 assertion | Kiểm tra hàm điều hướng/quyền/đường dẫn; không phải bấm thử UI trên trình duyệt |

**Những phần đang làm tốt**

- Đã có khung làm việc theo phòng ban, lọc menu theo quyền, nhãn số việc chờ và menu Drawer trên mobile: `frontend/src/shared/components/Layout/AppLayout.tsx`.
- Đã có PageHeader, FilterButton/FilterTags, data-grid, CommonModal và CommonDrawer. Có thể chuẩn hóa trên nền này thay vì thay toàn bộ giao diện.
- Backend dùng Decimal, giao dịch, khóa đồng thời và khóa idempotency ở nhiều luồng kho/công nợ/giá vốn. Không kết luận mọi endpoint đều đã được bảo vệ đồng thời chỉ từ những mẫu này.
- Chuyển hàng đang giữ từ đơn A sang B có kiểm tra điều kiện nguồn, khóa đơn nguồn khi thực hiện và theo dõi lượng phải bù. Bộ test chuyển và bù có 8 trường hợp đạt.
- Phát hành hóa đơn MISA có mã giao dịch ổn định, truy vấn trạng thái trước khi thử lại và ghi nhận trạng thái thất bại: `src/modules/sales/sales-invoices.service.ts:1735`.
- Hàng khách gửi kho được phân biệt với hàng công ty khi tính tồn bán được. Không nên gộp các khái niệm này chỉ để giản lược giao diện.

**Danh sách ưu tiên**

| Mã | Ưu tiên | Phát hiện / đề xuất | Bằng chứng |
|---|---|---|---|
| QA01 | P0 | Bảo vệ API nghiệp vụ chưa đồng đều | Xác nhận từ code |
| QA02 | P0 | API tệp thiếu xác thực và kiểm tra quyền trên chứng từ | Xác nhận từ code |
| QA03 | P1 | Module upload thử nghiệm được đăng ký trong WebModule | Xác nhận từ code |
| QA04 | P1 | Frontend build/lint đạt nhưng kiểm tra kiểu không đạt | Xác nhận bằng lệnh |
| QA05 | P1 | Chờ bù bị giới hạn 200 dòng mà không thể xem tiếp | Xác nhận từ code |
| QA06 | P1 | Lỗi tải dữ liệu dễ bị trình bày thành danh sách rỗng | Xác nhận từ code |
| QA07 | P1 | Phạm vi kho có thể bị mở rộng khi gộp nhiều vai trò | Rủi ro cần kiểm thử |
| QA08 | P1 | Kích thước modal/drawer chung chưa thích ứng mobile | Xác nhận cấu hình; cần kiểm thử UI |
| QA09 | P1 | Các luồng tác nghiệp mobile còn phụ thuộc bảng rộng | Rủi ro UX và đề xuất |
| QA10 | P2 | Chuẩn giao diện dùng chưa đồng đều giữa phân hệ | Xác nhận từ code |
| QA11 | P1 | Bảo vệ dữ liệu nhập dở chưa thành cơ chế dùng chung | Xác nhận ở form mẫu; cần test UI |
| QA12 | P1 | Gói khởi động frontend lớn | Xác nhận bản build |
| QA13 | P2 | Báo cáo tồn khách có mẫu truy vấn N+1 | Xác nhận mẫu code; chưa đo tải |
| QA14 | P2 | Luồng lấy hàng A bán B thiếu quản trị hạn phải bù | Đề xuất sản phẩm |
| QA15 | P1 | Cần bộ kiểm thử tích hợp, phân quyền và mobile theo hành trình | Khoảng trống kiểm thử |
| QA16 | P1 | Cấu hình triển khai cần tách theo môi trường | Xác nhận cấu hình; rủi ro tùy triển khai |

**QA01 — Bảo vệ API nghiệp vụ chưa đồng đều**

Một số controller có thao tác ghi nhưng không có `UseGuards` ở lớp hoặc phương thức; không thấy `APP_GUARD` hay `useGlobalGuards` trong cấu hình hiện có. Middleware chung tìm thấy là request ID, không thay thế xác thực. Các ví dụ đã đối chiếu được đăng ký trong module ứng dụng:

- `src/modules/bank-accounts/bank-accounts.controller.ts:7`: đọc, tạo và sửa tài khoản ngân hàng; service gọi Prisma mà không nhận actor để kiểm tra quyền.
- `src/modules/purchases/purchase-term/purchase-term-receipts.controller.ts:8`: tạo/sửa/xác nhận/void phiếu nhập TERM.
- `src/modules/purchases/purchase-term/purchase-term-cost-layer.controller.ts:19`: commit tiêu thụ lớp giá vốn.
- `src/web-app.module.ts:81`, `src/web-app.module.ts:94` và `src/modules/purchases/purchase-term/purchase-term.module.ts:31`: các module/controller liên quan được đăng ký.

Ẩn menu frontend không bảo vệ lời gọi trực tiếp tới API. Không có bằng chứng trong đợt rà soát về gateway triển khai đang chặn các route này; cũng chưa thử khai thác trên hệ thống chạy thật. Bộ quét tìm 117 khai báo endpoint không có guard trực tiếp, gồm cả route công khai hợp lệ và controller có thể không đăng ký chạy. Đây là danh sách sàng lọc, không phải 117 lỗ hổng đã xác nhận.

Đề xuất: mặc định yêu cầu đăng nhập, chỉ đánh dấu công khai cho các route cần thiết; phân quyền theo hành động và kiểm tra trạng thái/phạm vi tài nguyên ở service. Nghiệm thu: gọi API nhạy cảm khi chưa đăng nhập trả 401; đăng nhập thiếu quyền trả 403; có quyền đúng nhưng sai kho/pháp nhân không được đọc hoặc sửa; không có thay đổi cơ sở dữ liệu sau các yêu cầu bị chặn.

Tham chiếu nguyên tắc kiểm tra quyền trên mọi request và mặc định từ chối: [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html).

**QA02 — Quyền trên tệp phải theo chứng từ**

`src/modules/uploads/uploads.controller.ts:15` có upload ảnh, upload tài liệu, đọc tệp theo file ID và xóa theo URL nhưng không gắn guard. `src/modules/uploads/document-storage.service.ts:41` đọc theo ID và `:56` xóa theo ID trích từ URL; chưa đối chiếu người dùng với chứng từ sở hữu tệp. UploadModule được đăng ký trong WebModule.

Đề xuất: gắn tệp vào bản ghi chứng từ có quyền truy cập, không lấy việc biết URL/ID làm quyền; xác thực cả xem/tải/xóa, kiểm tra loại và kích thước tệp, audit người xóa. Cần kiểm kê phần `/static` đang phục vụ công khai để xác định tài liệu nào thực sự cần bảo vệ. Nghiệm thu: người không có quyền chứng từ không xem/xóa được tệp dù biết ID; tệp còn được chứng từ khác tham chiếu không bị xóa tùy tiện. Không thực hiện xóa thử trong đợt này.

**QA03 — Tách endpoint thử nghiệm khỏi ứng dụng triển khai**

`src/web-app.module.ts:110` luôn import DevDriveTestModule; `src/modules/test/dev-drive-test.controller.ts:5` đăng ký upload thử nghiệm không có guard. Đề xuất loại khỏi cấu hình triển khai hoặc chỉ đăng ký rõ ràng trong môi trường phát triển. Nghiệm thu: endpoint không tồn tại trong bản triển khai chính; kiểm thử không tạo hoặc ghi tệp vào Drive thật.

**QA04 — Cổng kiểm soát chất lượng frontend đang cho kết quả dễ hiểu nhầm**

`frontend/package.json:8` build bằng Vite; typecheck là lệnh riêng tại dòng 11. `frontend/eslint.config.js:9` chỉ chọn JS/JSX. Trong 409 file mã frontend đã thống kê có 407 file TS/TSX.

Lỗi typecheck gồm kiểu dữ liệu response không khớp ở hợp đồng/cron, tên hook không còn export trong một số component khách hàng, dùng `isLoading` trên mutation React Query, và payload/type không khớp trong TERM. Ví dụ đang được giao diện tham chiếu: `CustomerContractsModal.tsx:111` dùng `unassignMutation.isLoading`; với React Query hiện tại cần đối chiếu sang `isPending` để khóa nút khi đang gỡ hợp đồng. Một số lỗi nằm trong component có thể đã không dùng; không coi mọi lỗi compiler là sự cố runtime.

Đề xuất: sửa theo luồng đang chạy trước; xóa mã cũ sau khi kiểm tra tham chiếu; mở lint cho TS/TSX; chuỗi nghiệm thu bắt buộc gồm typecheck, lint, build và test. Chuẩn hóa hợp đồng dữ liệu API, giảm ép kiểu hoặc unwrap nhiều dạng response trong từng phân hệ. Nghiệm thu: các lệnh đạt và lỗi kiểu cố ý thêm vào file TS phải làm kiểm tra thất bại.

**QA05 — Báo cáo chờ bù thiếu khả năng xem đủ dữ liệu**

`src/modules/sales/sales-hold-reallocation.service.ts:1008` cố định `take: 200`, trả `{ items }` mà không có total/cursor; giao diện `HoldReallocationsPanel.tsx:226` tắt pagination. Khi số phiếu khớp điều kiện vượt 200, người dùng không có đường xem phần còn lại. Nếu số liệu tổng được tính bằng danh sách này, cần kiểm tra thêm nguy cơ tính trên dữ liệu bị cắt.

Đề xuất: phân trang phía server, tổng số phiếu và tổng số lượng chờ bù độc lập với trang đang xem; có bộ lọc khách/kho/mặt hàng/thời gian. Nghiệm thu: bộ dữ liệu 201, 500 và 1.000 phiếu xem được đầy đủ, không trùng/mất dòng khi đổi trang; tổng không thay đổi khi chuyển trang.

**QA06 — Phân biệt không có dữ liệu với tải dữ liệu thất bại**

`HoldReallocationsPanel.tsx` mặc định items rỗng khi query chưa có data và hiển thị “Không có đơn nào đang chờ bù hàng”; chưa có nhánh `query.isError`. `CustomerStockPage.tsx:239` và `:254` cũng đưa mảng rỗng vào bảng khi không có dữ liệu. Trường hợp request thất bại lần đầu có thể bị trình bày như không còn nghĩa vụ/hàng tồn.

Đề xuất dùng chung bốn trạng thái: đang tải, có dữ liệu, rỗng hợp lệ, lỗi; thêm thời điểm cập nhật và nút thử lại. Nếu giữ dữ liệu cũ khi làm mới thất bại, ghi rõ dữ liệu cũ. Nghiệm thu: mô phỏng 403, 500 và timeout không hiển thị thông điệp “không có” hoặc số 0 như dữ liệu xác nhận.

**QA07 — Kiểm tra quyền gắn với phạm vi của chính vai trò cấp quyền**

`src/modules/rbac/rbac.service.ts` gom permissions và scopes thành hai tập riêng; `src/modules/sales/sales-warehouse-scope.service.ts:27` cho phép mọi kho khi thấy bất kỳ scope global hoặc không có scope. Cần kiểm thử người có vai trò xem global và vai trò xuất hàng chỉ ở kho K01: scope global của quyền xem có thể làm quyền xuất được hiểu là global.

Đề xuất lưu/đánh giá cặp quyền và phạm vi theo từng binding; thiếu phạm vi không tự mở tất cả kho khi nghiệp vụ yêu cầu giới hạn. Nghiệm thu: người trên vẫn xem được dữ liệu được cấp quyền, nhưng không xác nhận/xuất hàng tại K02. Đây là rủi ro từ thiết kế được đọc, chưa được tái hiện qua API có cơ sở dữ liệu thật.

**QA08 — Modal và Drawer cần chính sách kích thước mobile riêng**

`frontend/src/shared/ui/sizes.ts:17` đặt modal md = 50%; drawer md = 70% tại dòng 3. Modal md dùng mặc định trong CommonModal. Với viewport rộng 390px, giá trị width 50% tương ứng khoảng 195px trước các ràng buộc CSS khác; cấu hình không có breakpoint riêng cho mobile. Chưa đo kích thước render thực tế.

Đề xuất mobile dùng gần toàn chiều ngang hoặc toàn màn hình cho form dài; desktop giữ max-width thích hợp. Đổi hàng form sang một cột, hỗ trợ bàn phím ảo, nút lưu luôn tiếp cận được. Nghiệm thu tại 360/390/430/768px, chữ phóng 200%, mở bàn phím và xoay màn hình: không mất trường/nút hoặc bị ép nhiều cột quá hẹp.

**QA09 — Thiết kế mobile theo nhiệm vụ thay vì chỉ thu nhỏ bảng**

Màn tồn khách có bảng rộng 900/1.250px; chờ bù 1.180px. Form số dư đầu kỳ có nhiều Col span cố định 6/8/12; form đơn bán dùng modal rộng 1.180px với bảng nhập dòng. Cuộn ngang trong bảng báo cáo không tự động là lỗi, nhưng là cách thao tác khó cho những nhiệm vụ cần làm thường xuyên trên điện thoại.

Đề xuất ưu tiên ba hành trình: Sale xem/nhập đơn; quản lý duyệt và chọn nguồn A→B; kho xác nhận rút/xuất. Mobile hiển thị thẻ tóm tắt gồm số đơn, đối tác, hàng/số lượng, trạng thái và một thao tác chính; chi tiết mở toàn màn hình; bảng đầy đủ vẫn dành cho desktop và báo cáo. Tooltip chỉ bổ sung thông tin, thông tin thiết yếu phải có đường xem khi chạm/bàn phím. Không mở rộng tự động thao tác tài chính chỉ để giảm số lần bấm.

Nghiệm thu: hoàn thành các nhiệm vụ trên ở 390px mà không phải dò ngang qua nhiều cột để tìm nút. Đặt mục tiêu nội bộ vùng chạm thao tác chính 44px; đối chiếu WCAG 2.2 AA về target tối thiểu 24×24 CSS px hoặc khoảng cách/ngoại lệ tương ứng, không đánh đồng hai mức: [W3C Target Size Minimum](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum).

**QA10 — Chuẩn giao diện nên dùng đồng đều hơn**

Thống kê tĩnh thấy PageHeader dùng trực tiếp trong 8 file tính năng, FilterButton trong 26 file, trong khi có 110 file tính năng chứa Table. Số liệu này không phải phần trăm tuân thủ vì một wrapper có thể phục vụ nhiều màn. Tuy nhiên, có ví dụ rõ: danh sách TERM dùng PageHeader/data-grid, tồn khách tự dựng đầu trang, danh mục tài khoản ngân hàng dùng bộ lọc và khung riêng. Cùng hệ thống có các kiểu tiêu đề, độ dày nội dung, nút lọc và cách hiển thị bảng khác nhau.

Đề xuất bộ chuẩn gồm: PageHeader, FilterToolbar, bảng/thẻ mobile, StatusTag, thanh tác vụ, biểu mẫu, lỗi/rỗng/tải, định dạng tiền/số lượng/ngày. Mỗi trang có một thao tác chính; trạng thái dùng chung nhãn và màu theo ý nghĩa. Giữ độ chính xác số lượng/V15/tiền trong dữ liệu, chỉ định dạng hiển thị theo ngữ cảnh. Chuẩn hóa dần theo màn dùng thường xuyên; không yêu cầu viết lại toàn bộ giao diện.

Nghiệm thu: chọn 5 màn đại diện bán hàng, mua TERM, ngân hàng, kho và danh mục làm mẫu; kiểm tra cùng quy ước bộ lọc, khoảng cách, nhãn nút, số âm, số 0, chưa có dữ liệu và đơn vị đo.

**QA11 — Giữ dữ liệu nhập dở và cảnh báo rời form**

CommonDrawer mặc định `confirmClose = false`; CommonModal gọi thẳng onCancel. `InternalSalesOrderModal.tsx:714` gọi onClose trực tiếp. Không tìm thấy cơ chế dùng chung useBlocker/beforeunload/isDirty trong các nhóm bán hàng/TERM/ngân hàng đã rà. Một vài luồng có thể giữ state cục bộ, nên cần test cụ thể trước khi kết luận dữ liệu bị mất ở mọi form.

Đề xuất xác định dirty state; cảnh báo khi đã sửa rồi đóng/rời trang; lưu nháp cho biểu mẫu dài và bảng nhập nhanh theo người dùng. Không lưu tùy tiện chứng từ nhạy cảm vào localStorage. Nghiệm thu: đóng, Escape, Back, chuyển menu, hết phiên và lỗi mạng đều có hành vi rõ ràng; tải lại nháp không tự gửi đơn hoặc phát sinh chứng từ.

**QA12 — Giảm tải lúc mở ứng dụng**

Bản build thực tế: JavaScript chính 4.849,46 kB, gzip 1.390,86 kB; ảnh `bg_new.webp` 3.406,66 kB; ảnh này được import ở màn Login. Router import trực tiếp nhiều phân hệ, chưa thấy chia route bằng lazy import. Vite cũng cảnh báo chunk lớn. Đây là kích thước build, chưa phải số đo độ trễ của người dùng; cách server nén/cache ảnh hưởng tải thực tế.

Đề xuất tải theo route/phân hệ; chỉ nạp thư viện Excel khi export/import; giảm kích thước ảnh nền login, có phiên bản phù hợp mobile; đo trước/sau trên cùng thiết bị và mạng. Nghiệm thu: người chỉ mở bán hàng không phải tải mã nặng của toàn bộ vận hành/Excel ngay lúc đầu; đặt ngân sách bundle sau khi có baseline thực tế, không chỉ tăng ngưỡng cảnh báo để làm build im lặng.

**QA13 — Chuẩn bị báo cáo cho dữ liệu lớn**

`src/modules/sales/sales-lot.service.ts:154` lấy positions không có phân trang; `:184` gọi heldQty cho từng position, hàm này truy vấn reservation lines. Đây là mẫu 1 truy vấn danh sách cộng N truy vấn số giữ. Danh sách chờ bù còn gọi withEstimate tuần tự từng phiếu. Chưa có phép đo để kết luận đang chậm ở mức sử dụng hiện tại.

Đề xuất gộp số giữ theo salesOrderLineId bằng aggregate/groupBy, phân trang chi tiết phía server, tổng hợp báo cáo riêng; lấy chung dữ liệu ước tính khi nhiều dòng cùng kho/mặt hàng. Nghiệm thu bằng dữ liệu 1.000/10.000 dòng: số truy vấn không tăng tuyến tính theo số dòng hiển thị và tổng số liệu khớp truy vấn đối soát độc lập; báo cáo thời gian p95 sau phép đo.

**QA14 — Nâng cấp quản trị lấy hàng A bán B**

Luồng hiện đã có phiếu, lượng lấy/bù/còn thiếu, giá vốn, cảnh báo nguồn và thông báo sự kiện. Không đề xuất xây lại chức năng đã tồn tại. Chưa thấy trường hạn phải bù hoặc người chịu trách nhiệm xử lý trong model SalesHoldReallocation.

Đề xuất thêm: hạn bù theo cam kết giao cho A; người phụ trách; tuổi khoản chờ bù; cảnh báo trước hạn/quá hạn; dự kiến nguồn bù và thời điểm; tác động tới lệnh xuất của A; màn so sánh trước khi duyệt gồm lượng lấy, còn lại cho A, khả năng bù và chênh giá vốn. Danh sách chờ bù cần tách ưu tiên theo mức ảnh hưởng, đồng thời giữ rõ quy tắc cấp hàng thực tế để không âm thầm thay FIFO hiện có.

Nghiệm thu: A sắp đến ngày giao nhưng bị lấy hàng phải hiện rõ cho người duyệt; mỗi lượng phải bù truy được phiếu nguồn, đơn nhận, người thực hiện và các đợt bù; hoàn/hủy đơn xử lý nghĩa vụ bù theo quy tắc được thống nhất.

**QA15 — Bộ hồi quy cần mở rộng từ hàm nghiệp vụ tới hành trình người dùng**

Có 32 file unit test backend và script 192 assertion menu, chưa thấy file test/spec frontend theo quy ước trong src. `test/app.e2e-spec.ts` hiện là mẫu kiểm tra Hello World; không đại diện cho hành trình nghiệp vụ hiện tại. Không đồng nhất “226 test đạt” với “hệ thống đã nghiệm thu”.

Đề xuất ưu tiên kiểm thử HTTP/phân quyền, tích hợp PostgreSQL thật trên môi trường riêng, kiểm thử hợp đồng dữ liệu API và một tập E2E trình duyệt nhỏ nhưng có giá trị. Bổ sung kiểm tra giao diện với fixture ổn định tại desktop/mobile. Tích hợp MISA/ngân hàng/Drive dùng stub hoặc sandbox; không tự động tạo giao dịch thật.

Các kịch bản nghiệm thu tối thiểu:

| Nhóm | Tình huống ưu tiên |
|---|---|
| Phân quyền | Chưa login; thiếu quyền; sai kho/pháp nhân; nhiều vai trò; URL trực tiếp; quyền vừa bị thu hồi |
| Tệp | Biết file ID nhưng không có quyền; xóa tệp đang tham chiếu; sai loại/quá kích thước; upload thất bại |
| Bán hàng | Nháp→gửi→duyệt→giữ→xuất→hóa đơn→thu; trả về sửa; hủy đúng/sai trạng thái |
| A→B | Hai người lấy cùng nguồn; nguồn đã xuất/hóa đơn sau khi chọn; bù thiếu/nhiều đợt; hủy A/B; chênh giá vốn |
| Kho | Ghi sổ lặp; đảo phiếu; đổi kho; sai owner; thực tế/V15; tồn khả dụng và ledger khớp |
| Hóa đơn | Timeout sau khi bên ngoài đã thành công; thử lại; điều chỉnh; hủy; không tạo công nợ hai lần |
| Ngân hàng | Nhập trùng sao kê; phân bổ quá số dư; thu nhầm khách rồi đảo; bấm hai lần; lỗi giữa giao dịch |
| Mua TERM | Phê duyệt→thanh toán→nhập→hóa đơn NCC→mở tồn; giá tạm/chốt; tỷ giá/thuế/V15; đảo nhập |
| Hợp đồng | Bắt đầu/hết hạn đúng ngày; phụ lục theo ngày; gán/gỡ hợp đồng; tệp và báo cáo |
| Báo cáo | 0/1/201/1.000 dòng; bộ lọc; phân trang; export cùng điều kiện; lỗi API; tổng không lệch |
| Mobile | 360/390/430/768px; bàn phím ảo; phóng chữ; tooltip/thao tác chạm; Back; hết phiên khi nhập |
| Vận hành | Worker dừng/chạy lại; job lỗi/thử lại; mất Redis/DB; phục hồi bản sao lưu trên môi trường riêng |

**QA16 — Cấu hình triển khai theo môi trường và khả năng chẩn đoán**

`src/main.ts:21` cố định origin CORS theo địa chỉ phát triển; `:53` đặt session cookie `secure: false`. Điều này không chứng minh môi trường hiện tại có sự cố hoặc HTTP đang được dùng, nhưng cần tách cấu hình khi triển khai HTTPS/domain khác. API Axios chung chưa đặt timeout; cần phân loại tác vụ nhanh và tác vụ export/import dài để tránh màn hình chờ vô hạn, không đặt một timeout ngắn cho mọi nghiệp vụ.

Đề xuất cấu hình origin, secure cookie và trust proxy theo môi trường; kiểm tra secrets bắt buộc khi khởi động; thông báo lỗi có request ID; tách thông điệp nghiệp vụ khỏi lỗi kỹ thuật. Có health/readiness cho web/worker/DB/queue và cảnh báo job treo. Nghiệm thu trên staging có topology tương tự triển khai thật: login, cookie, logout/hết phiên, CORS, timeout và restart đều hoạt động; không công bố lỗi nội bộ hoặc secrets ra người dùng.

**Thứ tự triển khai đề xuất**

1. Đợt kiểm soát chất lượng và truy cập: QA01–QA04, QA07, phần cấu hình triển khai của QA16; bổ sung test quyền ngay cùng sửa lỗi.
2. Đợt độ tin cậy dữ liệu và thao tác: QA05–QA06, QA11, QA15; bảo đảm danh sách/tổng đầy đủ và không hiểu nhầm lỗi mạng thành hết nghĩa vụ.
3. Đợt mobile và đồng bộ giao diện: QA08–QA10, QA12; chọn bán hàng/duyệt/kho làm mẫu trước, nhân rộng sang ngân hàng và TERM.
4. Đợt hiệu năng và quản trị công việc: QA13–QA14, phần theo dõi vận hành của QA16; đo tải, quản trị hạn bù và tối ưu báo cáo theo dữ liệu đo.

Mỗi đợt nên nghiệm thu được theo hành trình và số liệu đối soát cụ thể. Chưa nên cấp nhãn “mobile hoàn chỉnh” hoặc “sẵn sàng hệ thống lớn” chỉ dựa trên build/test hiện có; cần hoàn tất những kiểm tra tích hợp, thiết bị thật và tải đã nêu.

Tài liệu kèm theo: `system-audit-inventory.json` là danh mục thô tạo bằng script đọc mã nguồn; không phải kết quả quét bảo mật hay bằng chứng mọi endpoint đang được mở trên môi trường triển khai.
