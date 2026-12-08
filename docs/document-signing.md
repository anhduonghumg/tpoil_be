# Ký số tài liệu (EasySign – HSM)

Ký số chạy trên máy chủ qua **EasySign** (EasyCA): chứng thư nằm trên HSM của nhà cung cấp, hệ thống gọi
Web API để ký. Không cần USB token, plugin hay license theo tên miền. Tài liệu tích hợp gốc:
`docs/Tài liệu tích hợp EasySign.docx`.

Thay cho bản VNPT-CA Plugin cũ (đã gỡ ngày 05/12/2026).

## Hai kiểu in

Mọi chứng từ bán hàng in được theo hai kiểu. Quy tắc tên: **in đóng dấu giữ nguyên tên, in ký số thêm "(KS)"**
(chỉ ở tên mục menu / nút / tên file — tiêu đề trên tờ chứng từ không đổi).

- **In** (đóng dấu): như cũ — mở bản in, in nhiều đơn thì gộp một file.
- **In (KS)**: dựng PDF **từng chứng từ một** (gộp file sẽ làm hỏng chữ ký) rồi đưa vào **hàng chờ ký** ở màn
  **Ký số → Danh sách chờ ký**. Người có quyền ký + chứng thư thấy thêm nút **Tạo & ký luôn**.

Chỗ bấm: màn khách hàng có **hai nút** — **In ▾** (như cũ) và **In (KS) ▾** (cùng danh sách, mỗi mục thêm "(KS)");
chi tiết đơn (**In đơn / In đơn (KS)**); danh sách đơn khi chọn nhiều (**In N đơn / In N đơn (KS)**).

Loại chứng từ ký được (`sales-signable.providers.ts`):

| Loại | Định danh | Bản sao Drive (`BAN HANG / <mã KH> / … / <năm> / <tháng>`) |
|---|---|---|
| Đơn đặt hàng (lẻ, lẻ theo cước, lô xuất ngay, lô theo tiến độ) | id đơn | `… / DON HANG / …` (tháng theo ngày đơn) |
| Bảng kê đơn đặt hàng (chỉ đơn đã duyệt) | khách + kỳ + loại đơn | `… / BANG KE DON HANG / …` (tháng cuối kỳ) |
| Bảng kê giao nhận kiêm đối chiếu hàng gửi | khách + tháng | `… / BANG KE GIAO NHAN / …` |
| Biên bản đối chiếu công nợ (cần quyền xem công nợ) | khách + kỳ | `… / DOI CHIEU CONG NO / …` (tháng cuối kỳ) |
| Bảng kê chi tiết giao nhận hàng (lô) | id hóa đơn | `… / BANG KE GIAO NHAN LO / …` (tháng hóa đơn) |

Cột ký: mẫu in có **"Chữ ký số của công ty ở"** (cột trái / phải; mặc định trái, riêng biên bản đối chiếu công
nợ là phải vì "ĐẠI DIỆN BÊN BÁN" nằm bên phải). Cột còn lại là **ô ký trống của khách**: PDF có sẵn một trường
chữ ký (`KhachHangKy`) để khách bấm vào ký bằng Adobe/Foxit — đặt trước khi công ty ký.

## Lưu trữ

**Bản gốc nằm trên VPS**, thư mục riêng tư `storage/signing` (Docker: `/srv/tpoil/storage/signing`, đổi bằng
`SIGNING_STORAGE_DIR`), nằm trong bản sao lưu mã hóa hằng đêm (`files.tar.gz`) — `signing-storage.service.ts`:
- mỗi file đặt tên theo mã băm (`ab/<sha256>.pdf.br`), **nén brotli**, ghi một lần (file tạm → đổi tên, chỉ đọc);
- **bản khách ký chỉ lưu phần nối thêm** sau bản công ty ký (`<sha256>.delta.br`), đọc ra thì ghép lại;
- đọc ra luôn đối chiếu mã băm với DB (`storageKey` = `blob:<sha>` hoặc `delta:<sha gốc>:<sha>`).

Đo trên đơn 1 trang: bản công ty ký 170 KB → lưu ~120 KB (ô chữ ký 32 KB chỉ dùng 3 KB, phần đệm số 0 nén gần
hết); bản đủ hai bên 230 KB → chỉ thêm ~30 KB. Phần còn lại chủ yếu là phông chữ nhúng (~87 KB) và ảnh chữ ký
(mẫu mặc định EasySign ~27 KB, có mẫu ~7 KB — màn cấu hình hiện dung lượng từng mẫu, mẫu nhẹ đứng đầu).

**Google Drive là bản sao** để nhân viên tra: `BAN HANG / <mã khách> / <loại chứng từ> / <năm> / <tháng> / file` — năm,
tháng theo ngày của chứng từ, không theo ngày ký; bản khách ký nằm cùng thư mục bản công ty ký; tự ký file:
`KY SO / TU KY / <năm> / <tháng>`. Worker đẩy lên sau khi ký
(hàng đợi `signing-drive-sync`, lần lượt, tối đa 3 file/giây, lỗi tự thử lại 8 lần, quét lại mỗi 5 phút) —
việc ký không chờ Drive. Cột `driveSyncedAt` / `driveError` cho biết đã lên Drive chưa.

Tên file: `<số chứng từ>_KS_BenBanKy_<yyyymmdd_HHmm>.pdf`, `<số chứng từ>_KS_KhachKy_<…>.pdf`. Lần ký/tải hỏng chỉ ghi
lý do, không lưu file. Không có chức năng xóa bản ký.

## Cấu hình (Cài đặt → Ký số HSM)

Quyền `system.signing.configure` (quản trị hệ thống có sẵn). Quyền ký của nghiệp vụ (`sales.sign`) không
đủ để xem hay sửa cấu hình.

1. **Kết nối** theo môi trường Thử / Thật: địa chỉ API, tài khoản, mật khẩu. Mật khẩu mã hóa bằng
   secret-box (`SETTINGS_SECRET`), không trả về trình duyệt. Đúng một môi trường đang dùng, chuyển bằng nút
   riêng có xác nhận.
   - Thử: `http://demosign.easyca.vn:8080`, tài khoản demo trong tài liệu (nút "Điền tài khoản demo").
   - Thật: `https://sign.easyca.vn`.
2. **Chứng thư số**: tên gợi nhớ, serial, PIN, mẫu chữ ký (tùy chọn), người được ký.
   - Lúc lưu, máy chủ gọi `/api/certificate/get` bằng serial + PIN: sai là báo ngay, đúng thì tự lấy
     chủ thể / nhà cấp / hạn dùng.
   - PIN mã hóa và lưu trên máy chủ → **ký một chạm**. Chốt chặn là danh sách người được ký của từng
     chứng thư, cộng quyền ký của nghiệp vụ. Mọi lần ký (kể cả hỏng) ghi Nhật ký hệ thống.
   - Nút "Ký thử" ký một trang PDF mẫu rồi mở ra xem — không lưu gì.

Đổi `SETTINGS_SECRET` thì mật khẩu/PIN cũ không giải mã được: màn báo nhập lại.

## Module Ký số (menu riêng "Ký số", có ở mọi khu làm việc)

Hai phần:
- **Danh sách chờ ký** (`/signing/queue`): yêu cầu ký từ các màn khác (In (KS)) — chi tiết dưới đây.
- **Tự ký file** (`/signing/upload`): tải một PDF bất kỳ (≤ 8 MB), xem từng trang ngay trên trình duyệt (pdf.js),
  bấm / kéo để đặt ô ký (cỡ Nhỏ / Vừa / Lớn), chọn chứng thư → **Ký số**. Ký nối thêm nên PDF đã có chữ ký khác
  vẫn ký tiếp được. Lưu Drive `KY SO / TU KY / <năm> / <tháng> / <tên file>_KS_<ngày giờ>.pdf`; dòng ký có loại
  "Tài liệu tự tải lên", xem lại ở tab Đã ký. Không đòi quyền nghiệp vụ — chốt chặn là danh sách người được ký
  của chứng thư.

### Danh sách chờ ký

- **Chờ ký**: chứng từ "In (KS)" chưa ký. Chọn nhiều → chọn chứng thư → **Ký** (≤ 3 cái ký ngay; nhiều hơn giao cho
  worker — hàng đợi `signing-batch`, ký song song 3 cái; danh sách tự cập nhật). Lỗi thì dòng quay về chờ ký kèm lý do. **Bỏ khỏi hàng chờ** cho dòng in nhầm.
  Bấm số chứng từ để xem trước bản sẽ ký.
- **Đã ký**: mở file, xem trạng thái bản khách ký; chọn nhiều → **Tải ZIP** (mỗi khách một thư mục) để gửi Zalo.
- **Đã bỏ**: các dòng đã bỏ / tự bỏ vì nội dung đó đã có bản ký.

Mỗi chứng từ chỉ có một dòng đang chờ (chỉ mục riêng phần trong DB): bấm "In (KS)" lần nữa không tạo thêm;
nội dung đã có bản ký thì báo lại. Dòng kẹt ở "Đang ký" quá 15 phút (máy chủ khởi động lại) tự về chờ ký.

## Lúc ký, máy chủ làm gì

1. Dựng lại chứng từ từ tham số đã lưu (`params`) theo **nội dung hiện tại**. Khác lúc tạo bản chờ thì vẫn ký
   bản mới nhất và ghi lưu ý "đã cập nhật".
2. Tìm ô ký: mẫu in chèn dấu chữ ẩn (trắng, 2px) ở hai góc ô ký công ty và ô ký khách (`signature-slot.ts`),
   đọc tọa độ bằng pdfjs. Đặt trường chữ ký trống ở ô khách.
3. Gọi EasySign `/api/sign/pdf` (SHA-256, ký hiện, mẫu chữ ký nếu có) — **ngoài** transaction.
4. Tự kiểm tra (`pdf-signature-check.ts`): bản ký bắt đầu đúng bằng PDF gửi đi; đúng một chữ ký mới phủ cả
   file; mã băm + chữ ký RSA đúng; người ký đúng serial đã chọn.
5. EasySign `/api/verification/pdf` cho trạng thái chứng thư. **Thật**: hết hạn / thu hồi / không phủ cả file
   → không lưu. **Thử**: chỉ ghi cảnh báo.
6. Lưu bản gốc vào kho VPS (nén), rồi trong transaction ngắn: (đơn thì khóa dòng đơn) tính lại mã băm, chắc chưa
   đổi và chưa ai ký nội dung đó → đánh dấu đã ký → xếp việc đẩy bản sao lên Drive.

## Hai cách làm thực tế

**Gửi từng đơn trong ngày** → chi tiết đơn → **In đơn (KS)** → **Ký số bên bán** → **Tải file gửi khách** (gửi Zalo) →
khách ký gửi lại 1 file → **Ký số → Danh sách chờ ký → Nhận bản khách ký** (kéo file vào, không cần tìm đơn).

**Cuối tháng gửi cả tháng** → màn khách hàng → **In (KS) → Tất cả loại đơn** (tháng) → **Đưa vào Ký số** (+ Bảng kê
đơn đặt hàng (KS) nếu muốn chốt tổng) → người ký chọn tất cả → **Ký** → tab **Đã ký**, lọc khách + kỳ chứng từ →
**Tải ZIP tất cả theo bộ lọc** → gửi khách → khách gửi lại ZIP/RAR/nhiều PDF → **Nhận bản khách ký** (kéo cả gói) →
tab Đã ký lọc **"Khách chưa ký"** để đòi phần còn thiếu; dòng tiến độ "Khách đã ký x/y".

## Bản khách ký (bên mua)

**Nhận bản khách ký** (màn Danh sách chờ ký, quyền `sales.update` hoặc `sales.sign`) nhận một lúc nhiều file:
PDF, **ZIP**, **RAR** (RAR4/RAR5; `buyer-intake.ts`). Chỉ lấy file PDF (kể cả trong thư mục con); file khác, file nén
lồng nhau, file có mật khẩu → bỏ qua kèm lý do. Chặn file nén bom: tối đa 300 PDF, 200 MB sau giải nén (kiểm tra
theo kích thước ghi trong file nén trước khi giải nén), mỗi PDF 15 MB; giải nén trong bộ nhớ. 7z chưa nhận.

**Tự nhận chứng từ, không cần tên file**: ở mỗi chỗ kết thúc một lần lưu (`%%EOF`) của file khách gửi, tính mã băm
phần đầu file và tra trong các bản công ty đã ký. Kết quả từng file: Đã nhận (hợp lệ / cần xem lại), Không hợp lệ,
Không khớp chứng từ, Đã nhận trước đó, Bỏ qua.

Khách nhận PDF đã có chữ ký công ty, ký bằng công cụ của nhà cung cấp chứng thư của họ (Adobe, Foxit, phần
mềm VNPT/Viettel/FPT…) rồi gửi lại qua Zalo/email. Nhân viên (`sales.update` hoặc `sales.sign`) bấm
**Tải lên bản khách đã ký** trong hộp thoại ký số của đơn. Kiểm tra (`buyer-signature.service.ts`):

1. File bắt đầu đúng bằng một bản bên bán đã ký của đơn (so mã băm phần đầu file) — loại bản in, bản chưa
   ký, bản của đơn khác.
2. Phần nối thêm chỉ thêm chữ ký / ô ký (`pdf-revision-check.ts`): so từng đối tượng PDF, không cho đổi
   nội dung trang, phông, thứ tự trang, thêm chú thích/chữ đè lên trang.
3. Chữ ký mới đúng mật mã.
4. Chuỗi chứng thư nối lên **chứng thư gốc tin cậy** (Cài đặt → Ký số HSM → Chứng thư gốc tin cậy; thiếu
   chứng thư trung gian thì tải theo địa chỉ CA Issuers trong chứng thư).
5. Chứng thư còn hiệu lực lúc ký; hỏi **OCSP** xem bị thu hồi chưa (không hỏi được thì thử kết quả kiểm
   tra của EasySign).
6. MST trong chứng thư (`UID=MST:`) trùng MST khách trên đơn.

Kết quả: trượt 1–3, chứng thư hết hạn lúc ký hoặc bị thu hồi → **Không hợp lệ** (không lưu file, báo lý do).
Chỉ vướng 4, 6 hoặc không hỏi được thu hồi → **Cần xem lại**: người có `sales.sign` chấp nhận / từ chối,
bắt buộc ghi lý do. Còn lại → **Hợp lệ**. Thời điểm ký do khách tự ghi nên hệ thống lưu thêm thời điểm nhận file.

**Chưa có chứng thư gốc quốc gia trong hệ thống** — quản trị cần lấy Root CA của NEAC (rootca.gov.vn) và
đối chiếu mã SHA-256 họ công bố trước khi tải lên. Chưa có gốc thì mọi bản khách ký đều "Cần xem lại".

## Điều đã biết khi thử bản demo (05/12/2026)

- Chứng thư demo (`540110beffa622f3ca84bd2f93f0122c`) **đã hết hạn từ 19/04/2026** nhưng EasySign vẫn ký;
  vì vậy bản ký thử luôn có cảnh báo "chứng thư đã hết hạn".
- EasySign đóng gói DigestInfo **thiếu tham số NULL** (RFC 4055 cho phép). `crypto.verify` của Node báo sai
  với dạng này nên phần RSA tự giải mã rồi so mã băm.
- `/api/verification/pdf` của EasySign trả `integrity: false` cả với chữ ký của chính nó trên demo. Cờ này chỉ
  là cảnh báo; toàn vẹn do hệ thống tự kiểm tra. Cần xem lại khi có tài khoản thật.
- `extraInfo.pageNum` bắt buộc dù tài liệu ghi không bắt buộc. Tọa độ ô ký là góc dưới-trái, đơn vị point.
- Lỗi trả HTTP 400 kèm `{ status: -1, errorCode, msg }`, `msg` tiếng Việt (VD 51004 sai PIN, 51001 không
  thấy chứng thư). Token JWT sống 24 giờ, giữ trong bộ nhớ tiến trình.
- Demo là máy chủ dùng chung công khai: không ký đơn có dữ liệu khách thật trên môi trường Thử.

## API

Cấu hình — `/api/signing/settings`, quyền `system.signing.configure`:

| Method | Đường dẫn                         | Chức năng                                  |
| ------ | --------------------------------- | ------------------------------------------ |
| GET    | `/`                               | Kết nối hai môi trường, chứng thư, người dùng |
| PUT    | `/connection`                     | Lưu kết nối một môi trường                 |
| PUT    | `/active`                         | Chuyển môi trường đang dùng                |
| POST   | `/test-connection`                | Đăng nhập thử                              |
| GET    | `/templates?environment=`         | Mẫu chữ ký trên EasySign                   |
| POST   | `/certificates`                   | Thêm chứng thư (kiểm tra serial + PIN)     |
| PUT    | `/certificates/:id`               | Sửa tên / PIN / mẫu / người được ký / bật tắt |
| POST   | `/certificates/:id/test-sign`     | Ký thử trang mẫu, trả PDF                  |
| GET    | `/trusted-roots`                  | Chứng thư gốc tin cậy                      |
| POST   | `/trusted-roots`                  | Thêm gốc (multipart `file`, .cer/.crt)    |
| DELETE | `/trusted-roots/:id`              | Bỏ gốc                                     |

Bán hàng — `/api/sales-signing`:

| Method | Đường dẫn | Quyền | Chức năng |
| --- | --- | --- | --- |
| GET | `/meta` | `sales.view` | Loại chứng từ, môi trường, chứng thư mình được ký |
| GET | `/items?tab=pending|signed|cancelled` | `sales.view` | Danh sách (lọc loại, khách, số chứng từ, kỳ chứng từ `dateFrom/dateTo`, `buyer=none|signed|review`) |
| POST | `/queue` | `sales.view` | `{ items: [{ type, params }], signNow? }` — "In (KS)" |
| POST | `/queue/orders` | `sales.view` | Như hộp in đơn theo khách (lọc / `ids`), mỗi đơn đã duyệt một bản |
| POST | `/sign` | `sales.sign` | `{ ids, certificateId, otpCode? }` |
| POST | `/cancel` | `sales.view` | Bỏ dòng chờ ký |
| GET | `/items/:id/preview` · `/items/:id/pdf` | `sales.view` | Bản xem trước / file đã ký (từ Drive) |
| POST | `/zip` | `sales.view` | `{ ids }` hoặc `{ filter }` (tối đa 500) → ZIP, mỗi khách một thư mục |
| POST | `/intake` | `sales.update` / `sales.sign` | Multipart `files` (PDF/ZIP/RAR, ≤ 50 file) → kết quả từng file |
| GET | `/source?type&key` | `sales.view` | Mọi bản ký của một chứng từ (hộp thoại trên chi tiết đơn) |
| POST | `/source/buyer-upload?type&key` | `sales.update` / `sales.sign` | Multipart `file`: bản khách đã ký |
| POST | `/items/:id/review` | `sales.sign` | `{ accept, note }` cho bản "cần xem lại" |

Tự ký file — `/api/signing/files` (chỉ cần đăng nhập):

| Method | Đường dẫn | Chức năng |
| --- | --- | --- |
| GET | `/meta` | Môi trường + chứng thư mình được ký |
| POST | `/sign` | Multipart `file` + `certificateId, page, x, y, width, height, otpCode?` (point PDF, gốc dưới-trái) |

Thêm loại chứng từ khác: viết một `SignableProvider` (`resolve(params)` trả mã băm, tiêu đề, số chứng từ, thư
mục Drive và hàm dựng PDF có ô ký — gọi `render…Html(data, content, { signature: true })`), đăng ký bằng
`DocumentSigningService.register()`.

## Kiểm tra

```powershell
npm test -- --runInBand src/modules/document-signing src/modules/sales/signing
```

Test dùng bản ký thật lấy từ EasySign demo trên trang PDF tự tạo (`__fixtures__/`): bản bên bán, và chính
bản đó được ký thêm lần nữa để giả bản khách ký. Không gọi mạng, không ghi Drive.
