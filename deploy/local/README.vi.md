# Chạy thử TPOIL bằng Docker trên Windows

Bộ này dùng Compose production cùng một file bổ sung cho local. Nó tạo database, Redis và các thư mục dữ liệu **riêng trong Docker volumes**; không dùng database và Redis đang chạy trên Windows hoặc VPS. Dữ liệu ở đây chỉ để thử. Container có quyền truy cập mạng ra ngoài, nên không nạp token MISA/SMTP/Drive thật vào môi trường này khi chỉ thử chức năng cơ bản.

Đã chuẩn bị cấu hình, nhưng chưa chạy end-to-end do Docker Engine tại máy phát triển chưa hoạt động. Các lệnh sau dành cho PowerShell trên Windows. Chạy từng bước, dừng khi có lỗi.

## 1. Chuẩn bị

- Có Docker Desktop, đã bật engine Linux containers, đủ dung lượng và có Internet để tải image/dependency lần đầu.
- Compose >= 2.30: mở Docker Desktop, đợi báo **Engine running**, sau đó mở PowerShell và kiểm tra:

```powershell
docker version
docker compose version
```

`docker version` phải hiển thị cả Client và Server. Nếu không có Server, mở Docker Desktop, kiểm tra WSL 2/Linux containers; đừng chạy các bước sau cho đến khi Server hoạt động.

- Hai thư mục cần nằm cạnh nhau: `D:\code\tpoil\backend` và `D:\code\tpoil\frontend`. Docker build cần frontend có `package-lock.json`, `src` và `public`.
- Cổng `127.0.0.1:8443` và `127.0.0.1:8080` chưa được chương trình khác dùng. Kiểm tra bằng `Get-NetTCPConnection -LocalPort 8443,8080 -State Listen -ErrorAction SilentlyContinue`. Nếu đang được dùng, sửa hai cổng host trong `compose.local.yaml`; nếu đổi 8443, sửa thêm `CORS_ORIGINS` trong `app.env`.

## 2. Tạo cấu hình riêng cho local

```powershell
cd D:\code\tpoil\backend
Copy-Item deploy/local/.env.example deploy/local/.env
Copy-Item deploy/local/app.env.example deploy/local/app.env
```

Chỉ chạy hai lệnh `Copy-Item` khi chưa có file tương ứng; không ghi đè cấu hình đã chỉnh. Ví dụ mặc định dùng PostgreSQL 16 mới và Redis mới, tài khoản test riêng, MISA mock, SMTP không kết nối ra ngoài. `GOOGLE_SERVICE_ACCOUNT_JSON` là placeholder để khởi động; thao tác upload/download chứng từ qua Google Drive sẽ lỗi cho đến khi có môi trường Drive test hợp lệ. Các file `.env` và `app.env` đã được bỏ qua bởi Git, không chia sẻ nội dung secrets.

Trong mỗi cửa sổ PowerShell mới, đặt biến dưới đây (chỉ có hiệu lực ở cửa sổ hiện tại):

```powershell
cd D:\code\tpoil\backend
$dc = @('-p','tpoil-local','--env-file','deploy/local/.env','-f','deploy/compose.yaml','-f','deploy/local/compose.local.yaml')
```

Sau đó kiểm tra cấu hình:

```powershell
docker compose @dc --profile tools config --quiet
```

Không gửi `docker compose config` đầy đủ lên chat nếu đã nhập credentials thật, vì output có thể chứa secret.

## 3. Build và tạo database thử

```powershell
docker compose @dc --profile tools build api migrate edge
docker compose @dc up -d --wait db redis
docker compose @dc ps
docker compose @dc exec -T redis redis-cli ping
```

Redis trả `PONG`. Cả db và redis cần ở trạng thái healthy. Lần build đầu có thể mất thời gian do tải Node, PostgreSQL, Redis, Chromium và các package. Nếu thất bại, đọc lỗi đầu tiên; không tiếp tục seed hay migrate cho đến khi build thành công.

Database trong Docker là database **mới**. Chạy migration rồi seed vào database thử này:

```powershell
docker compose @dc --profile tools run --rm migrate
docker compose @dc --profile tools run --rm migrate npx prisma db seed
```

Seed hiện tại có tạo/cập nhật tài khoản admin. Với `deploy/local/app.env` mẫu, tài khoản thử là `admin@tpoil.com`, mật khẩu `local-test-password`. Đây là thông tin chỉ dành cho môi trường thử. Lệnh seed cũng thay đổi dữ liệu và có thể đặt lại mật khẩu admin; chỉ chạy trên DB test mới, không chạy vào DB làm việc hoặc production. Nếu migration không thành công, dừng và xem lỗi, không chạy seed.

## 4. Chạy API, frontend và worker

```powershell
docker compose @dc up -d --wait api worker edge
docker compose @dc ps
docker compose @dc logs --tail 100 api worker edge
```

Truy cập **https://localhost:8443** trên chính máy Windows. Caddy tạo chứng chỉ local nên trình duyệt có thể báo chứng chỉ không đáng tin; xác minh đúng địa chỉ localhost và chấp nhận ngoại lệ cho thử nghiệm. Không dùng cơ chế này cho VPS. Với một số trình duyệt cần cấu hình tin cậy chứng chỉ local riêng; không cài root certificate vào Windows nếu chưa hiểu phạm vi tin cậy.

Đăng nhập bằng tài khoản seed ở bước 3; kiểm tra mở trang, đăng xuất/đăng nhập, xuất PDF và chạy một job không phát sinh giao dịch ngoài hệ thống. Chứng từ trên Drive cần cấu hình tài khoản/thư mục test riêng. MISA đang ở chế độ giả lập; không dùng kết quả test làm xác nhận tích hợp hóa đơn thật.

Scheduler để tắt khi mới thử vì có các tác vụ hẹn giờ. Khi muốn kiểm tra scheduler trên dữ liệu test và đã chắc các tích hợp ngoài đều là test:

```powershell
docker compose @dc up -d scheduler
docker compose @dc logs --tail 100 scheduler
```

## 5. Xác nhận dịch vụ hoạt động

```powershell
docker compose @dc ps
docker compose @dc exec -T redis redis-cli ping
docker compose @dc exec -T db pg_isready -U tpoil -d tpoil
docker compose @dc exec -T api node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>{console.log(r.status);process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"
```

Redis trả `PONG`, PostgreSQL trả `accepting connections`, API trả `200`. Worker và scheduler cần được kiểm tra bằng job thực tế và log; container chạy không chứng minh mọi job đã hoàn thành.

## 6. Dừng và chạy lại

```powershell
docker compose @dc stop
docker compose @dc up -d --wait api worker edge
```

Khi mở PowerShell mới, đặt lại `$dc` như bước 2. `stop` giữ database và file test trong Docker volumes. Không dùng `docker compose down -v`, `docker volume prune` hoặc reset database nếu chưa chủ ý xóa dữ liệu test.

Sau khi sửa code, build lại image rồi tạo lại container:

```powershell
docker compose @dc --profile tools build api migrate edge
docker compose @dc up -d --wait api worker edge
```

Nếu thay đổi schema, kiểm tra migration trước và chạy migrate trên DB test. Frontend/backend chạy từ bản build, thay code trên máy không tự cập nhật trong container.

## 7. Phân biệt local và VPS

- Local dùng `-p tpoil-local`, file `local/.env`, file `local/app.env` và `compose.local.yaml`.
- VPS dùng file cấu hình production riêng, domain thật, chứng chỉ HTTPS công khai và dữ liệu của VPS.
- Backup Google Drive trong hướng dẫn VPS **chưa chạy trong bộ local này**. Kiểm thử backup/restore cần máy Ubuntu test và Drive test theo [hướng dẫn VPS](../README.vi.md); không chạy script backup VPS trên Docker Desktop Windows.
- Để mang dữ liệu thật lên VPS sau này, thực hiện dump/restore riêng theo hướng dẫn VPS. Không copy volume test lên production và không dùng dữ liệu test làm dữ liệu thật.
