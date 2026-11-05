# Điều tra Node hết heap khi chạy start:web

Ngày kiểm tra: 29/10/2026. Node local: v24.22.1; Google APIs: 170.1.0.

## Kết luận

Log người dùng cung cấp cho thấy PID 24832 chạm giới hạn heap xấp xỉ 4 GiB sau
khoảng 57 phút. Lần GC cuối chỉ giảm từ 4074,0 xuống 4072,1 MB: phần lớn đối tượng
vẫn còn được tham chiếu tại thời điểm đó. Log này chưa xác định được đối tượng nào
giữ bộ nhớ và không tự chứng minh rò rỉ trong nghiệp vụ.

Đã tìm thấy và sửa một nguồn sử dụng bộ nhớ lớn ở cả biên dịch lẫn runtime:
ba file chỉ dùng Drive nhưng import từ root `googleapis`. Root này tái xuất kiểu
của mọi Google API. Các lệnh web, worker, scheduler hiện đều mở một Nest/TypeScript
watch compiler riêng, cùng biên dịch toàn bộ dự án theo tsconfig.build.json.

Tại thời điểm kiểm tra ban đầu:

- Nest watcher của worker (PID 23656): khoảng 3,11 GiB private memory / 2,79 GiB RSS.
- Worker nghiệp vụ (PID 33444): khoảng 226 MiB private memory / 216 MiB RSS.
- Máy có khoảng 15,7 GiB RAM vật lý, còn khoảng 3,1 GiB trống.

PID 24832 đã thoát nên chưa thể xác nhận trực tiếp nó là watcher hay child web.
Mức dùng bộ nhớ của watcher và phạm vi kiểu của googleapis là bằng chứng mạnh cho
nguy cơ OOM khi biên dịch/watch. Chưa có heap snapshot/report của PID bị lỗi để
kết luận đây là nguyên nhân duy nhất của lần crash.

## Thay đổi đã thực hiện

- `src/infra/google-drive/google-drive.module.ts`: dùng auth và factory Drive từ
  `googleapis/build/src/apis/drive`.
- `src/infra/google-drive/google-drive.service.ts`: import type Drive v3 trực tiếp.
- `src/modules/test/dev-drive-test.service.ts`: dùng cùng module Drive riêng.

Vẫn dùng đúng JWT và Drive v3 của thư viện đang cài; không đổi phiên bản dependency,
thông tin xác thực, scope hay nghiệp vụ upload/download. Không tăng giới hạn heap.

## Số đo và kiểm tra

Phạm vi khai báo kiểu dưới chính gói googleapis, lần theo import/export tương đối:

| Entry | Tệp khai báo | Dung lượng |
| --- | ---: | ---: |
| Root googleapis | 897 | 158,03 MiB |
| Module Drive | 3 | 0,83 MiB |

Chạy hai tiến trình Node độc lập, khởi tạo Drive client, gọi GC, không gửi request:

| Entry | Module Node đã nạp | Heap sau GC | RSS |
| --- | ---: | ---: | ---: |
| Root googleapis | 1019 | 61 MiB | 144 MiB |
| Module Drive | 125 | 8 MiB | 61 MiB |

Sau sửa:

- Typecheck toàn backend thành công với `--max-old-space-size=1536`, không emit,
  incremental tắt. TypeScript báo Memory used 1383299K, thời gian 11,83 giây.
- Nest build độc lập thành công với `--max-old-space-size=2048`, xuất vào
  `.tmp/oom-investigation/dist` để không xóa/ghi đè dist của server đang chạy.
  Heap cuối 1541 MiB, peak RSS 1784 MiB.
- Kiểm tra factory trả đúng instance Drive v3 và các hàm files.list/files.create,
  không gọi mạng hay dùng thông tin tài khoản thật.
- ESLint ba tệp thay đổi: không có lỗi. Diff whitespace: đạt.

Số đo thư viện riêng là phép so sánh cùng điều kiện. Private memory của watcher
và heap của bản build là hai chỉ số khác nhau, không dùng chúng để tuyên bố một
tỷ lệ giảm RAM của toàn ứng dụng.

## Cách chạy tiếp

Thoát rồi mở lại terminal `npm run start:web` và `npm run start:worker` để giải phóng
đồ thị kiểu cũ còn giữ trong các watcher đã chạy trước lúc sửa. Không cần đổi mức
heap để thử bản sửa này. Không dùng `start:* --watch` cho triển khai production;
dùng build và các lệnh `start:*:prod` tương ứng.

Khi phát triển chỉ sửa phần web, có thể chạy worker từ mã đã build bằng
`npm run start:worker:prod` để tránh thêm một compiler giữ bộ nhớ; cần build/chạy
lại worker khi sửa mã worker. `start:all` hiện mở ba compiler, nên cộng dồn bộ nhớ.

Nếu vẫn lỗi, bật báo cáo Node cho cả watcher và tiến trình con trước khi chạy lại:

```powershell
New-Item -ItemType Directory -Path .tmp/node-reports -Force | Out-Null
$env:NODE_OPTIONS = '--report-on-fatalerror --report-exclude-env --report-directory=.tmp/node-reports'
npm run start:web
```

Nếu đã có NODE_OPTIONS phục vụ cấu hình khác thì nối thêm các cờ trên thay vì ghi
đè. Cờ exclude-env bỏ biến môi trường khỏi report. Report có PID và commandLine
để phân biệt Nest CLI với dist/main.js. Không bật heap snapshot tự động lúc máy
đang ít RAM vì tạo snapshot cũng cần thêm bộ nhớ. Chưa thực hiện theo dõi tải dài
57 phút hoặc thử upload thật sau thay đổi import.

Tham khảo:

- [Google APIs: báo cáo về typings kéo toàn bộ API vào TypeScript](https://github.com/googleapis/google-api-nodejs-client/issues/2187)
- [Node.js diagnostic reports](https://nodejs.org/api/report.html)
