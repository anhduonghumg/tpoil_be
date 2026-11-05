# Ký số dùng chung và thử nghiệm đơn đặt hàng lẻ

**Trạng thái hiện tại:** tạm ẩn ký số trên giao diện trong thời gian chờ license
VNPT. Cờ `DOCUMENT_SIGNING_ENABLED = false` trong `SalesOrderDetailPage.tsx` chặn
cả nút mở và hộp thoại ký; chưa cần xóa phần tích hợp. Khi sẵn sàng thử lại, bật cờ
này và kiểm tra cấu hình/plugin trước khi đưa vào sử dụng.

Đã triển khai lõi `DocumentSigningModule`, giao diện `DocumentSigningModal`, kết nối
VNPT-CA Plugin và adapter cho đơn bán `SINGLE`. Không ký hóa đơn điện tử và không
thay đổi quy trình duyệt đơn hiện tại.

## Bật để thử

1. Migration `20261028090000_document_signing` tạo bảng riêng và quyền `sales.sign`.
   Cập nhật Prisma Client bằng `npx prisma generate`. Migration đã được áp dụng vào
   database local trong phiên triển khai này.
2. Lấy license VNPT-CA Plugin dùng được cho hostname triển khai từ VNPT và cấu hình
   backend rồi khởi động lại web:

   ```dotenv
   VNPT_SIGNING_LICENSE_KEY=<license-base64-do-VNPT-cap>
   # Tùy chọn: chỉ chấp nhận các chứng thư đã được quản trị xác nhận.
   # Danh sách SHA-256 của chứng thư, ngăn cách bởi dấu phẩy; có/không dấu : đều được.
   DOCUMENT_SIGNING_CERT_SHA256=<fingerprint-sha256>
   ```

   Không dùng license được nhúng trong trang demo VNPT: license đó khai báo domain
   của VNPT. License plugin được trình duyệt gửi xuống dịch vụ local nên không phải
   bí mật server và không phải PIN token. Chưa có license thì giao diện vẫn mở được
   để xem hướng dẫn và lịch sử, nhưng không tạo phiên ký.

3. Cài driver phù hợp token và VNPT-CA Plugin từ
   <https://smartca.vnpt.vn/download>. Giữ kết nối TLS của plugin hoạt động bình thường;
   không tắt kiểm tra chứng chỉ trình duyệt. Nếu trình duyệt có chính sách chặn
   mạng local/WebSocket hoặc CSP thì quản trị cần cấu hình phù hợp.
4. Cấp quyền **Ký số tài liệu đơn bán** (`sales.sign`) cho người ký, kèm `sales.view`.
   Không tự động cấp quyền này cho mọi người sửa đơn. Quản trị có
   `system.rbac.admin` được guard hiện tại cho phép. Đăng nhập lại để cập nhật session
   sau khi đổi quyền.
5. Vào **Bán hàng → đơn bán lẻ / Lấy 1 lần → chi tiết → Ký số / bản đã ký**.
   Chọn đơn đã duyệt, chưa hủy → **Tạo bản ký** → xem PDF → **Ký bằng USB VNPT** →
   chọn chứng thư và nhập PIN trong cửa sổ VNPT → mở PDF đã ký.

Chưa thử trên USB token thật. Cần kiểm tra trên máy người ký: phiên bản plugin,
license/domain, kết nối WebSocket local, thuật toán CMS và trình đọc PDF. Backend
chỉ chấp nhận SHA-256/384/512; plugin cũ ký SHA-1 sẽ bị từ chối, cần VNPT hướng dẫn
bật thuật toán phù hợp/cập nhật plugin.

## Quy tắc và giới hạn của bản thử

- Mỗi lần ký tạo PDF cố định, hash SHA-256 và phiên 30 phút, gắn với người khởi tạo.
- Backend tạo trường chữ ký và ByteRange; browser chỉ ký CMS trên chính bytes đó.
  Backend xác minh CMS, chứng thư người ký, thời hạn chứng thư và đối chiếu snapshot
  nội dung đơn, sau đó nhúng CMS vào vùng đã chừa sẵn. Không nhận PDF tùy ý từ browser.
- Chỉ người khởi tạo phiên được hoàn tất phiên. Hoàn tất lặp lại với cùng CMS là
  idempotent; CMS khác không được thay thế bản đã ký. Đơn cùng nội dung đã ký không
  được tạo thêm phiên từ UI/API. Khi dữ liệu đổi thì tạo phiên bản mới; lịch sử cũ
  giữ nguyên và đánh dấu khác nội dung hiện tại.
- File PDF, hash, chứng thư và người/thời điểm ký lưu trong DB, có kiểm tra quyền
  khi tải. Không đặt file trong thư mục public/static. Cần đưa bảng này vào backup.
  Giới hạn PDF đầu vào 8 MiB; CMS tối đa 12 MiB (có thể chứa content đính kèm).
- Giao diện giữ kết quả CMS trong bộ nhớ để thử lưu lại khi mất mạng, không yêu cầu
  ký lại ngay. Đóng hộp thoại sẽ bỏ bản tạm này. PIN/private key không được gửi lên
  backend, không lưu trong DB/log.
- `SIGNED` nghĩa là đã kiểm tra chữ ký mật mã và nội dung. Chưa tích hợp xác minh
  chuỗi CA, CRL/OCSP hoặc dấu thời gian TSA/LTV. Giao diện và metadata ghi rõ các
  trạng thái chưa kiểm tra này. Fingerprint allowlist là ghim chứng thư được cho phép,
  không thay thế kiểm tra thu hồi. Không coi ngày giờ máy chủ là dấu thời gian tin cậy.
- Chữ ký hiện được nhúng dưới dạng trường ký không hiển thị. Xem thông tin qua
  **Signatures** của trình đọc PDF; chưa có hình chữ ký/con dấu trên trang.
- Bản thử hỗ trợ một chữ ký bên bán trên một tài liệu. Chưa có luồng mời bên mua
  ký tiếp, nhiều chữ ký nối tiếp hoặc ký hàng loạt.
- Phiên chưa hoàn tất vẫn được giữ trong DB để có lịch sử; chưa có job dọn bytes
  của phiên hết hạn. Danh sách hiển thị 30 phiên gần nhất; bản cũ vẫn tải được qua ID.

## API cho đơn lẻ

Base: `/api/sales-orders/:id/signing-documents`.

| Method | Đường dẫn               | Quyền        | Chức năng                             |
| ------ | ----------------------- | ------------ | ------------------------------------- |
| GET    | `/`                     | `sales.view` | Cấu hình và 30 phiên gần nhất         |
| POST   | `/`                     | `sales.sign` | Chuẩn bị PDF, trả `dataToSign` base64 |
| GET    | `/:documentId/preview`  | `sales.view` | PDF cố định để xem trước              |
| POST   | `/:documentId/complete` | `sales.sign` | Multipart `file` là CMS DER           |
| GET    | `/:documentId/pdf`      | `sales.view` | Bản đã ký nguyên trạng                |

Nguồn khác có thể tái sử dụng `DocumentSigningService` và `DocumentSigningModal`.
Adapter nghiệp vụ chịu trách nhiệm kiểm tra quyền, trạng thái, khóa bản ghi và hash
snapshot của mình; lõi ký không phụ thuộc module bán hàng.

## Nguồn giao thức VNPT

Tham chiếu trang mẫu chính thức <https://kyso.vnpt-ca.vn/> và
<https://kyso.vnpt-ca.vn/Scripts/Plugin/vnpt-plugin_v692020.js>.
Adapter triển khai các yêu cầu WebSocket local theo mẫu: `functionID=6` thiết lập
license, `35` chọn chứng thư USB token, `4` ký CMS; `funcCallback=callbackDefault`
và `domain=location.hostname`. Không tải JavaScript bên thứ ba vào trang nghiệp vụ
và không gửi PDF tới website demo. Cần xác nhận tương thích với plugin thực tế.

## Kiểm tra đã chạy

- Backend build; Prisma validate; áp dụng migration local.
- Jest: kiểm tra chữ ký thật bằng chứng thư thử sinh tại chỗ, CMS attached/detached,
  chữ ký/nội dung sai, chứng thư hết hạn, thuật toán yếu, allowlist, retry, quyền chủ
  phiên, hạn phiên và checksum; không dùng khóa/token thật để chạy test.
- Frontend build và lint. Typecheck toàn frontend còn lỗi ở các phần có sẵn ngoài
  thay đổi này; không có lỗi trong các tệp ký số mới.
- Chưa xác nhận giao diện trực tiếp trong trình duyệt hoặc ký bằng token thật.

Các lệnh kiểm tra tập trung:

```powershell
npm test -- --runInBand src/modules/document-signing src/modules/sales/sales-order-signing.spec.ts
node scripts/check-document-signing-db.cjs
node scripts/check-vnpt-plugin.cjs
```

Bài DB chạy trên database đang cấu hình nhưng luôn rollback mọi bản ghi thử. Bài
plugin dùng WebSocket giả lập, đọc mã adapter ở repo frontend bên cạnh; không gọi
USB token hoặc dịch vụ VNPT thực tế.
