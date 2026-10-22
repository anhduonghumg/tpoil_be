const fs = require('node:fs');
const path = require('node:path');
const pages = JSON.parse(fs.readFileSync(path.join(__dirname,'ui-standard-review.json'),'utf8'));
const plans = new Map();
function group(status,batch,work,entries) {
  for(const [component,name,override] of entries) {
    if(plans.has(component))throw new Error('Duplicate '+component);
    plans.set(component,{name,status,batch,work:override||work});
  }
}
group('A — Cần chuẩn hóa khung',1,'Chuẩn hóa đầu trang, thanh công cụ và biểu mẫu; giữ phần bảng đã dùng data-grid.',[
['BankAccountsPage','Tài khoản ngân hàng','Bổ sung đầu trang; thay thanh tìm kiếm/trạng thái dựng riêng bằng bộ công cụ chung. Bảng con đã dùng data-grid, giữ lại.'],
['BankImportTemplatesPage','Mẫu import ngân hàng','Chuẩn đầu trang và bộ lọc; bố trí khối mẫu chuẩn và modal cấu hình. Không cần viết lại bảng đã chuẩn.'],
['BankPurposesPage','Mục đích giao dịch ngân hàng','Thêm đầu trang rõ ràng; gom tìm kiếm và nút thêm vào thanh công cụ chung; căn bảng/modal.'],
['CustomerStockPage','Tồn kho thương mại của khách','Đổi khung đầu trang và bảng sang bộ chung; giữ FilterButton/FilterTags; thêm bố cục mobile và trạng thái tải/lỗi.'],
['PurchaseSourceProfitPage','Lãi theo nguồn mua','Chuẩn đầu trang, bộ chọn đơn mua, cụm KPI và hai bảng đang bọc Card; giữ cảnh báo giá tạm và trạng thái lỗi hiện có.'],
['ExpectedInventoryPage','Hàng dự kiến','Thay PageTitle cấp 3 và bảng mặc định bằng khung danh sách chung; chuẩn bộ lọc, cột thao tác và modal.'],
['WarehouseReservationPage','Giữ hàng / Đặt giữ hàng','Thay PageTitle cấp 3 và Table mặc định; chuẩn thao tác giải phóng/mở đơn; giữ nguyên quy tắc không giải phóng trực tiếp giữ hàng của đơn bán.'],
['OpeningBalancesPage','Số dư đầu kỳ','Chuẩn tiêu đề cấp 3, thanh tác vụ, bảng và Drawer; form nhiều cột span cố định cần breakpoint; giữ đầy đủ bước kiểm tra/ghi sổ/đảo.'],
]);
group('B — Đã chuẩn một phần',2,'Chuẩn khung đầu trang và công cụ; giữ kiểu bảng đã dùng chung; đồng bộ form/modal và cách dùng trên mobile.',[
['PlattsPricesPage','Giá Platts','Khung platts-page-card/platts-toolbar riêng; thống nhất đầu trang, bộ chọn kỳ và thao tác cập nhật/import. Giữ đặc thù bảng giá.'],
['VcbRatesPage','Tỷ giá VCB','Thanh master-rate-toolbar riêng; thống nhất đầu trang và thao tác cập nhật, giữ bảng tỷ giá.'],
['EnvironmentTaxesPage','Phí bảo vệ môi trường','Bảng đã dùng data-grid; chuẩn khung, bộ lọc và biểu mẫu hiệu lực theo ngày.'],
['TaxRatesPage','Thuế GTGT','Bảng đã dùng data-grid; đầu trang đang mượn commercial-lot-header cấp 3, cần dùng chuẩn danh mục.'],
['ProductsPage','Sản phẩm','Có data-grid trong bảng con và FilterTags; khung products-toolbar riêng, cần căn đầu trang, công cụ và modal.'],
['SupplierLocationsPage','Kho / địa điểm cung cấp','Có bộ lọc và bảng dùng chung; còn warehouse-toolbar riêng. Chuẩn đầu trang và các modal kho/hợp đồng/hao hụt.'],
['WarehouseRentalContractsPage','Hợp đồng thuê kho','Có FilterButton/FilterTags/data-grid; đồng bộ warehouse-toolbar, nhãn nút và form lịch sử/gia hạn.'],
['ContractsPage','Danh sách hợp đồng','Bộ lọc con đã dùng FilterToolbar/FilterButton/FilterTags và bảng đã có kiểu chung; cần khung đầu trang/tab, vị trí nút thêm/import và modal.'],
['ContractsExpiryReportPage','Báo cáo hợp đồng hết hạn','Bảng đã dùng data-grid nhưng tiêu đề cấp 5 và bộ chọn ngày/trạng thái tự bố trí; chuẩn đầu trang và nhóm export/email.'],
['ContractTypesPage','Loại hợp đồng','Giữ toolbar/bảng con hiện có, rà khung trang, thanh chọn nhiều và form thêm/sửa theo mẫu danh mục.'],
['CustomerGroupsPage','Nhóm khách hàng','FilterToolbar và data-grid đã có; bổ sung khung đầu trang và chuẩn overlay/mobile, không làm lại bảng.'],
['DepartmentsPage','Phòng ban','FilterToolbar đã có; thống nhất đầu trang, tab danh sách/cây và form. Giữ chế độ cây riêng.'],
['UsersPage','Tài khoản người dùng','UsersFilters đã dùng FilterToolbar; căn khung đầu trang, nhóm tạo mới, drawer thông tin và các modal gán quyền/nhân viên.'],
['RolesPage','Vai trò / phân quyền','RoleFilters dùng FilterToolbar, RoleTable có data-grid; chỉ căn khung, drawer chi tiết và bảng quyền, không viết lại danh sách.'],
['UsersList','Danh sách nhân viên','Bảng đã dùng data-grid; chuẩn khung đầu trang, bộ lọc, nút xuất/thêm và hành vi cuộn trên mobile.'],
['UserDetail','Chi tiết nhân viên','Chuẩn đầu trang/quay lại, tab và footer form; giữ cấu trúc hồ sơ theo nhóm thông tin.'],
['CustomerPage','Khách hàng / Nhà cung cấp','Bộ lọc và bảng đã chuẩn một phần, có Drawer full-width trên mobile; giữ mẫu danh sách–chi tiết, căn header, khoảng cách và các overlay.'],
['CronJobsPage','Công việc định kỳ','Bảng đã dùng data-grid; bổ sung khung đầu trang, bộ công cụ làm mới và modal lịch sử chạy nhất quán.'],
]);
group('B — Đã chuẩn một phần',1,'Nhóm bán hàng đã thống nhất nội bộ bằng sales-grid và bộ lọc chung. Chỉ căn khung trang, thanh thao tác và mobile; không thay lại luồng nghiệp vụ.',[
['SalesOrdersPage','Đơn bán hàng'],
['SalesApprovalsPage','Phê duyệt đơn bán','Trang bọc ApprovalQueue; hàng đợi dùng sales-grid. Chuẩn khung và thao tác duyệt/chọn nguồn trên mobile; chỉnh tại ApprovalQueue để các nơi nhúng cùng hưởng.'],
['SalesWithdrawalsPage','Phiếu rút hàng'],
['SalesDeliveriesPage','Lệnh xuất kho'],
['SalesInvoicesPage','Hóa đơn bán hàng'],
['ReceivablesPage','Công nợ phải thu'],
['ReceivableInterestPage','Lãi công nợ','Dùng sales-grid; chuẩn bộ lọc thời gian, toolbar và Drawer chi tiết theo mẫu báo cáo.'],
['CreditConfigPage','Hạn mức tín dụng','Có FilterToolbar/FilterButton/FilterTags; căn đầu trang, bảng chỉnh hạn mức và form duyệt.'],
['SalesAliasesPage','Cách viết / bí danh bán hàng','Có bộ lọc chung; căn đầu trang, bảng, modal và nhãn thao tác theo mẫu danh mục.'],
['DailyStockReconciliationPage','Đối chiếu kho với NCC','Bảng đã là data-grid nhưng khung đang mượn sales-orders-page; chuẩn khung kho, nút upload, tabs và Drawer kết quả.'],
['InventoryReceiptsPage','Nhập kho mua hàng','Có bộ lọc/data-grid; đồng bộ đầu trang, chọn nhiều và Drawer phiếu nhập với khung danh sách chung.'],
['StockCardPage','Thẻ kho','Có FilterToolbar/FilterButton/FilterTags/data-grid; căn khung và nhóm lọc kho–hàng–ngày, giữ cấu trúc báo cáo thẻ kho.'],
]);
group('B — Đã chuẩn một phần',3,'Giữ cấu trúc biểu mẫu/chi tiết nghiệp vụ; thống nhất đầu trang, bước xử lý, trạng thái, khoảng cách, footer và bố cục mobile.',[
['CommercialLotPurchasesPage','Danh sách mua thương mại lô','Đã có data-grid và FilterButton; đổi đầu trang cấp 3 commercial-lot-header, căn toolbar và thẻ lọc theo mẫu danh sách.'],
['PurchaseOrdersPage','Danh sách mua thương mại lẻ','Đã có data-grid và FilterButton; chuẩn đầu trang cấp 3 và toolbar, giữ tab đơn bán chờ đối ứng.'],
['CommercialLotPurchaseCreatePage','Tạo / sửa mua thương mại lô'],
['CommercialLotPurchaseDetailPage','Chi tiết mua thương mại lô'],
['RetailPurchaseCreatePage','Tạo / sửa mua thương mại lẻ'],
['RetailPurchaseDetailPage','Chi tiết mua thương mại lẻ'],
['TermPurchaseOrderCreatePage','Tạo đơn mua TERM'],
['TermPurchaseOrderDetailPage','Chi tiết đơn mua TERM'],
['PurchaseInvoiceUpsertPage','Lập hóa đơn nhà cung cấp','Chuẩn đầu trang (đang dùng tiêu đề cấp 5 có font riêng), chia nhóm form/tệp/bảng hàng và thanh lưu; giữ quy tắc đối chiếu hóa đơn.'],
['PurchaseInvoiceDetailPage','Chi tiết hóa đơn nhà cung cấp'],
['SalesOrderDetailPage','Chi tiết đơn bán','Mẫu so-detail đã có thiết kế riêng khá đầy đủ; chỉ thống nhất phần đầu, nút và trạng thái với mẫu chi tiết toàn hệ thống. Không ép về mẫu trang danh sách.'],
]);
group('B — Đã chuẩn theo bộ riêng',4,'Nhóm đường thủy đã có thành phần dùng chung nội bộ. Hợp nhất thiết kế của MasterHeader/WorkflowPageHeader (hiện tiêu đề cấp 2), toolbar, bộ lọc riêng và bảng với bộ chung; giữ workflow chuyên biệt.',[
['ShipOwnerListPage','Chủ tàu'],['VesselListPage','Danh mục tàu'],['VesselDocumentListPage','Hồ sơ tàu'],['VesselDetailPage','Chi tiết tàu'],
['ShipCharterOrderListPage','Danh sách đơn thuê tàu'],['ShipCharterOrderFormPage','Tạo / sửa đơn thuê tàu'],['ShipCharterOrderDetailPage','Chi tiết đơn thuê tàu'],
['ShipCharterContractListPage','Hợp đồng thuê tàu'],['ShipCharterContractDetailPage','Chi tiết hợp đồng thuê tàu'],
['ShipCharterAppendixListPage','Phụ lục thuê tàu'],['ShipCharterAppendixDetailPage','Chi tiết phụ lục thuê tàu'],
['ShipFreightRatePage','Giá cước tàu'],['ShipCharterInsuranceListPage','Bảo hiểm chuyến tàu'],['ShipCharterInspectionListPage','Giám định chuyến tàu'],['ShippingAgentRegistrationListPage','Đăng ký đại lý tàu'],
]);
group('C — Khung đã dùng bộ chung',0,'Không đưa vào đợt làm lại khung. Kiểm tra phần nhúng/modal và nghiệm thu mobile theo checklist chung; trạng thái này không có nghĩa đã nghiệm thu toàn bộ UI.',[
['TermPurchaseOrdersPage','Danh sách mua TERM'],
['WarehouseTransferListPage','Danh sách chuyển kho'],['WarehouseTransferFormPage','Tạo / sửa chuyển kho'],['WarehouseTransferDetailPage','Chi tiết chuyển kho'],
['VehicleListPage','Danh mục xe'],['VehicleDocumentPage','Hồ sơ xe'],['DriverListPage','Danh mục lái xe'],['DriverDocumentPage','Hồ sơ lái xe'],
['SalesTransportRequestListPage','Đơn có cước vận chuyển'],['SalesTransportRequestDetailPage','Chi tiết đơn có cước'],
['TransportVehicleSettingPage','Định mức xe và nhiên liệu'],['VehicleFuelLogPage','Nhật ký đổ dầu xe'],['VehicleMaintenanceExpensePage','Sửa chữa và thay thế xe'],['VehicleMonthlyFixedCostPage','Khấu hao và lương lái xe'],
['VehicleEfficiencyReportPage','Hiệu quả xe theo tháng'],['VehicleDispatchOrderListPage','Danh sách điều xe / chuyến xe'],['VehicleDispatchOrderFormPage','Tạo / sửa chuyến xe'],['VehicleDispatchOrderDetailPage','Chi tiết chuyến xe'],
['BankingPaymentsPage','Chi tiền / Duyệt chi / Đợt chi TERM','Trang Chi tiền đã có PageHeader/page-shell; các URL duyệt chi và đợt TERM dùng chung component. Rà các panel con và form, không tính thành ba màn cần viết lại.'],
['BankingStatementsPage','Sao kê & đối soát'],['BankingReportsPage','Báo cáo ngân hàng','Trang bao dùng page-shell, panel báo cáo có PageHeader/data-grid. Rà tính nhất quán giữa các tab, không kết luận chưa chuẩn vì trang bao không dùng trực tiếp PageHeader.'],
['SalesReceiptsPage','Thu tiền bán hàng'],['BankingReceiptsPage','Thu tiền ngân hàng','Dùng chung SalesReceiptsPanel với màn thu tiền bán hàng; panel đã có PageHeader/page-shell/data-grid, chỉ cần nghiệm thu nơi nhúng.'],
]);
group('D — Thiết kế chuyên biệt',0,'Giữ kiểu trang chuyên biệt; chỉ thống nhất token màu/chữ/khoảng cách, thao tác và mobile. Chưa đánh dấu là không đạt chuẩn chỉ vì không dùng khung trang danh sách.',[
['Login','Đăng nhập'],['Dashboard','Tổng quan'],['ProfilePage','Hồ sơ cá nhân'],['NotificationsCenterPage','Trung tâm thông báo'],
['OperationsDashboardPage','Dashboard vận hành'],['ShipCharterDashboardPage','Dashboard thuê tàu'],['WarehouseDashboardPage','Dashboard kho'],['BankingDashboardPage','Dashboard ngân hàng'],
['InventoryAvailabilityPage','Tồn kho kinh doanh'],['InventoryAccountingPage','Tồn kho kế toán'],['InventoryMatrixReportPage','Báo cáo tồn kho ma trận'],
['InvoiceSettingsPage','Cấu hình hóa đơn MISA'],['SalesManagementReportPage','Báo cáo điều hành bán hàng'],['PriceDiscountPage','Giá bán & chiết khấu'],
]);
const missing=pages.filter(p=>!plans.has(p.component));
const extra=[...plans.keys()].filter(k=>!pages.some(p=>p.component===k));
if(missing.length||extra.length)throw new Error(JSON.stringify({missing:missing.map(p=>p.component),extra}));
const annotated=pages.map(p=>({...p,...plans.get(p.component)}));
const counts={};for(const p of annotated)counts[p.status]=(counts[p.status]||0)+1;
const esc=t=>String(t).replaceAll('|','／').replaceAll('\n',' ');
let md='# Danh sách lập kế hoạch chuẩn hóa giao diện TPOIL — 20/10/2026\n\n';
md+='Đối chiếu từng component trang được router sử dụng và các wrapper liên quan. Bản này chỉ phục vụ kế hoạch giao diện; không đổi mã ứng dụng.\n\n';
md+='**Chuẩn tham chiếu:** khung PageHeader + page-shell + data-grid + bộ công cụ TableFilter đang được danh sách TERM, nhóm xe và chuyển kho áp dụng. Đây là chuẩn triển khai hiện có dùng để lập kế hoạch, chưa phải một tài liệu design system được nghiệm thu. Màn chi tiết, dashboard, ma trận và cấu hình được đánh giá theo mẫu tương ứng; không ép mọi màn thành một bảng danh sách.\n\n';
md+='Không coi thiếu import PageHeader là không đạt: đã kiểm tra kế thừa RoadListPage, DocumentManagerPage, SalesReceiptsPanel và các panel ngân hàng. Các màn A/B có phần cần chuẩn hóa; C chỉ xác nhận khung dùng chung; D chưa đưa vào danh sách làm lại. Chưa kiểm chứng trực quan từng màn trên trình duyệt/thiết bị thật.\n\n';
md+='**Phạm vi đếm:** '+pages.length+' component trang, đã gộp URL alias và tạo/sửa dùng chung component; không phải số màn giao diện độc lập hoặc tỷ lệ tuân thủ.\n\n';
md+='| Nhóm | Số component | Ý nghĩa |\n|---|---:|---|\n';
for(const [status,n]of Object.entries(counts))md+=`| ${status} | ${n} | ${status.startsWith('A')?'Đổi khung rõ ràng':status.startsWith('B')?'Giữ phần đã đồng bộ, chỉnh phần còn lệch':status.startsWith('C')?'Không làm lại khung':'Giữ mẫu chuyên biệt; rà thiết kế riêng'} |\n`;
md+='\n**Đợt 0 — chuẩn dùng chung trước khi sửa màn:** chốt mẫu danh sách, chi tiết, form và dashboard; quy tắc tiêu đề/nút/trạng thái; modal/drawer theo breakpoint; lỗi/rỗng/tải; tiền/số lượng/ngày; các thay đổi form không tự thay workflow hoặc phân quyền. Nghiệm thu 5 màn đại diện trước khi nhân rộng.\n\n';
md+='**Đợt 1:** ưu tiên màn tác nghiệp và các khung khác rõ: ngân hàng danh mục, tồn khách, chờ bù trong đơn bán, lãi nguồn mua, hàng dự kiến/giữ hàng, nhập/xuất và duyệt. **Đợt 2:** danh mục, hợp đồng, nhân sự, tham số giá/thuế. **Đợt 3:** mẫu chi tiết/tạo-sửa mua hàng và TERM. **Đợt 4:** hợp nhất bộ giao diện đường thủy tại các component nền. Đây là thứ tự đề xuất, không phải ước tính thời gian.\n\n';
for(const status of ['A — Cần chuẩn hóa khung','B — Đã chuẩn một phần','B — Đã chuẩn theo bộ riêng','C — Khung đã dùng bộ chung','D — Thiết kế chuyên biệt']){
md+=`**${status}**\n\n| Màn | Đường dẫn | Đợt | Công việc / bằng chứng cấu trúc | Mã nguồn |\n|---|---|---:|---|---|\n`;
for(const p of annotated.filter(p=>p.status===status).sort((a,b)=>a.batch-b.batch)) {
const target='D:/code/tpoil/frontend/src/'+p.file+':'+p.line;
md+=`| ${esc(p.name)} | ${p.routes.map(r=>'`'+r+'`').join('<br>')} | ${p.batch||'Rà sau'} | ${esc(p.work)} | [${esc(p.component)}](/${target}) |\n`;
}md+='\n';}
md+='**Các điểm dùng chung phải có ticket riêng**\n\n';
md+='- Chờ bù: tab trong `/sales/orders` và panel trong chi tiết đơn, không phải màn độc lập. Sửa `HoldReallocationsPanel.tsx`; dùng data-grid sẵn có, chuẩn bộ lọc/tổng/phân trang, giao diện mobile và trạng thái lỗi.\n';
md+='- Nhập nhanh đơn lẻ/đơn lô: tab của Đơn bán; cần nghiệm thu bảng nhập trên mobile, không đếm thành hai route mới.\n';
md+='- Đường thủy: `WorkflowPageHeader` và `MasterHeader` là đầu mối thay đổi, hiện dùng tiêu đề cấp 2 khác PageHeader cấp 4; có bộ FilterButton/RefreshButton riêng trong ship-charter-common. Không sửa rải rác từng màn.\n';
md+='- Khách hàng và nhà cung cấp dùng cùng CustomerPage; nhóm khách có hai URL cùng một component; Chi tiền có ba URL cùng component. Kế hoạch không nhân công theo số URL.\n';
md+='- Có thiết kế riêng không đồng nghĩa thiết kế xấu. Ví dụ chi tiết đơn bán có KPI/timeline, các ma trận kho có trục dữ liệu: giữ cấu trúc nghiệp vụ, thống nhất các thành phần nền.\n\n';
md+='**Tiêu chí nghiệm thu chung cho từng ticket**\n\n';
md+='1. Cùng mẫu đầu trang, vị trí thao tác chính, tìm kiếm/bộ lọc và thẻ điều kiện; bộ lọc đơn giản không bắt buộc nhét vào popup.\n2. Bảng/thẻ đúng màu, chữ, đơn vị, căn số và thao tác; thông tin thiết yếu không chỉ có khi rê chuột.\n3. Tải/rỗng/lỗi rõ ràng; chọn nhiều, tổng và phân trang nhất quán; không mất trạng thái lọc khi mở lại chi tiết nếu yêu cầu hành trình cần giữ.\n4. Ở 390px và 768px, truy cập được nút/trường, bàn phím ảo không che mất thao tác chính; báo cáo đặc thù được cuộn ngang có chủ đích.\n5. Desktop 1366px và 1920px: không đổi dữ liệu, quyền hay quy tắc nghiệp vụ; biểu mẫu bẩn được xử lý theo quy định chung.\n6. Kiểm tra trực quan trước/sau và chạy kiểm tra phù hợp thay đổi. Không đánh dấu hoàn tất chỉ vì đổi tên class hoặc thêm import PageHeader.\n';
fs.writeFileSync(path.join(__dirname,'ke-hoach-chuan-hoa-giao-dien-2026-10-20.md'),md);
fs.writeFileSync(path.join(__dirname,'ui-standard-plan.json'),JSON.stringify(annotated,null,2));
console.log(JSON.stringify({components:pages.length,counts,report:'tmp/ke-hoach-chuan-hoa-giao-dien-2026-10-20.md'},null,2));
