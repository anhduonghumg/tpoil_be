# Đưa TPOIL lên VPS bằng Docker và sao lưu Google Drive

Bộ này dành cho một VPS Ubuntu 24.04 LTS x86_64, RAM 12GB, ổ 80GB trở lên. Có thể dùng máy RAM 8GB nếu tải nhẹ. Các lệnh Ubuntu dưới đây chạy trên VPS, không chạy trong PowerShell máy cá nhân, trừ nơi ghi rõ. Thay tên miền, IP, URL repository và tên bản phát hành bằng giá trị thật.

Đây là cấu hình để bạn triển khai và nghiệm thu, chưa phải xác nhận hệ thống đã chạy trên VPS. Không cần Kubernetes ở giai đoạn này. Một VPS vẫn là một điểm có thể gây gián đoạn toàn hệ thống; backup giúp khôi phục, không tự chuyển sang máy dự phòng.

Kiểm tra tại máy phát triển ngày 24/10/2026: backend `npm run build` thành công; Compose parse/kiểm tra cấu trúc thành công; hai script qua `bash -n`. Docker Engine tại máy phát triển chưa chạy nên chưa build/run image, chưa thử HTTPS, kết nối Drive, dump/restore hoặc backup end-to-end. Các bước nghiệm thu trong tài liệu vẫn phải thực hiện trước khi mở production.

## 1. Kiến trúc và những gì được lưu

```text
Internet -> Caddy :80/:443 (HTTPS + frontend React)
                   -> api:3000 -> PostgreSQL + Redis
                                  ^ worker / scheduler
Ubuntu systemd timer -> pg_dump + files + source/config -> rclone crypt -> Google Drive
```

Chỉ cổng 80 và 443 được Docker công khai. API, database, Redis không có cổng public. Frontend và API chung tên miền nên cookie đăng nhập dễ quản lý. Caddy tự cấp/gia hạn chứng chỉ, không cần chạy Certbot. Dịch vụ tự khởi động lại khi thoát và tự chạy sau khi VPS reboot nếu Docker được bật cùng máy.

| Dữ liệu | Nơi lưu trên VPS | Backup |
|---|---|---|
| PostgreSQL | `/srv/tpoil/postgres` | `database.dump` và globals; không tar thư mục DB đang chạy |
| File upload | `/srv/tpoil/uploads` | `files.tar.gz` |
| PDF bảng giá, file ký số (bản gốc, nén) | `/srv/tpoil/storage` (`price-pdfs`, `signing`) | `files.tar.gz` |
| PDF đơn mua xuất hàng loạt | `/srv/tpoil/public-po` | `files.tar.gz` |
| Redis | `/srv/tpoil/redis` | RDB tham chiếu; không tự phục hồi queue cũ |
| Source frontend/backend và cấu hình ứng dụng | `/opt/tpoil` | `source-config.tar.gz`; đồng thời lưu trong private Git |
| Chứng chỉ Caddy | `/srv/tpoil/caddy-data`, `caddy-config` | Không copy nóng; có thể cấp lại khi dựng máy mới |
| Token rclone và khóa mã hóa | `/root/.config/rclone/rclone.conf` | Phải lưu riêng vào nơi an toàn ngoài VPS |
| File chứng từ vốn ở Google Drive của ứng dụng | Thư mục Drive đã cấu hình | Không tự nằm trong dump hoặc file backup VPS; xem mục 9 |

## 2. Chuẩn bị trước khi thuê/cài

1. VPS có public IPv4, Ubuntu 24.04 LTS, quyền quản trị và console cứu hộ của nhà cung cấp.
2. Tên miền, ví dụ `erp.example.com`. Tạo DNS A trỏ về IPv4 VPS. Chỉ tạo AAAA nếu IPv6 thật sự hoạt động. Ban đầu dùng DNS trực tiếp; nếu dùng Cloudflare proxy sau này, dùng Full (strict) và kiểm tra tải file/SSE.
3. Private Git chứa đầy đủ bản code sẽ triển khai. Backend hiện có nhiều thay đổi chưa commit; phải kiểm tra và commit các thay đổi cần thiết, không dùng `git add .` khi có file tạm/credentials. Không tải `node_modules`, `.git`, `.env` cá nhân lên public.
4. Kiểm tra phiên bản PostgreSQL hiện tại bằng SQL `SHOW server_version;`. Đặt `POSTGRES_MAJOR` giống major hiện tại. Template chỉ hỗ trợ major 14–17 vì đường dẫn volume của PostgreSQL 18 khác. Không đổi major bằng cách sửa số rồi khởi động lại trên dữ liệu cũ.
5. Ghi lại tài khoản admin hiện có, kiểm tra luồng đăng nhập. Nếu chuyển dữ liệu thật, dùng dump/restore, không seed đè lên dữ liệu đang dùng.
6. Thống nhất giờ chuyển đổi: người dùng ngừng ghi dữ liệu trên máy cũ, chụp bản cuối cùng, đưa lên VPS rồi chỉ dùng hệ thống mới.

## 3. SSH, cập nhật Ubuntu, firewall

Trên máy Windows, tạo SSH key nếu chưa có:

```powershell
ssh-keygen -t ed25519 -C "tpoil-deploy"
Get-Content $env:USERPROFILE/.ssh/id_ed25519.pub
ssh root@YOUR_VPS_IP
```

Trên VPS, tạo tài khoản vận hành và dán **public key** vào `authorized_keys`:

```bash
apt update
apt upgrade -y
apt install -y ca-certificates curl git rsync ufw openssl rclone jq
timedatectl set-timezone Asia/Ho_Chi_Minh
adduser deploy
usermod -aG sudo deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
nano /home/deploy/.ssh/authorized_keys
chown deploy:deploy /home/deploy/.ssh/authorized_keys
chmod 600 /home/deploy/.ssh/authorized_keys
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

Mở cửa sổ SSH thứ hai và kiểm tra `ssh deploy@YOUR_VPS_IP` hoạt động trước khi tắt đăng nhập bằng mật khẩu/root. Nếu SSH dùng cổng khác, cho phép đúng cổng đó trước khi bật firewall. Chỉ tắt password/root sau khi đã kiểm tra key và console cứu hộ. Có thể giới hạn SSH theo IP tại firewall nhà cung cấp nếu IP quản trị ổn định.

Docker có thể công khai cổng vượt qua quy tắc UFW. Do đó tuyệt đối không thêm `ports` cho db/redis/api; kiểm tra thêm firewall của nhà cung cấp.

## 4. Cài Docker từ repository chính thức

Các lệnh sau dùng root (`sudo -i` nếu đang đăng nhập tài khoản deploy), dành cho Ubuntu mới chưa cài Docker:

```bash
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
cat > /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "$VERSION_CODENAME")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
apt update
apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker
docker run --rm hello-world
docker compose version
```

Cần Compose **2.30 trở lên**, vì `app.env` dùng chế độ raw để giữ nguyên JSON khóa Google và ký tự `$`. Các lệnh quản trị Docker ở đây chạy bằng root; không cần thêm user vào nhóm docker (nhóm này có quyền tương đương root).

## 5. Đưa source lên VPS

Giữ đúng cấu trúc thư mục này vì frontend được build từ thư mục cạnh backend:

```text
/opt/tpoil/
  backend/
    deploy/compose.yaml
    deploy/.env
    deploy/app.env
    ...
  frontend/
    package.json
    package-lock.json
    src/
    public/
    ...
```

Nếu là hai repository riêng, dùng SSH deploy key chỉ đọc để clone:

```bash
install -d -m 700 /opt/tpoil
git clone YOUR_PRIVATE_BACKEND_REPOSITORY /opt/tpoil/backend
git clone YOUR_PRIVATE_FRONTEND_REPOSITORY /opt/tpoil/frontend
```

Nếu là một monorepo có sẵn hai thư mục thì clone repository đó vào `/opt/tpoil` một lần. Không đặt access token trực tiếp trong URL lệnh shell. Checkout commit/tag đã kiểm tra của cả hai phần. Hãy bảo đảm bộ `deploy` trong hướng dẫn này đã có trong bản code đó.

Tạo thư mục dữ liệu ngoài source:

```bash
install -d -m 700 /srv/tpoil
install -d -m 750 -o 1000 -g 1000 /srv/tpoil/uploads /srv/tpoil/storage /srv/tpoil/public-po
install -d -m 700 /srv/tpoil/postgres /srv/tpoil/redis /srv/tpoil/caddy-data /srv/tpoil/caddy-config
install -d -m 700 /var/backups/tpoil /etc/tpoil /var/lib/tpoil
cd /opt/tpoil/backend/deploy
cp .env.example .env
cp app.env.example app.env
chmod 600 .env app.env
openssl rand -hex 32
openssl rand -hex 32
nano .env
nano app.env
```

Dùng hai chuỗi ngẫu nhiên khác nhau cho `POSTGRES_PASSWORD` và `SESSION_SECRET`. Giữ username/database mặc định `tpoil` để khớp các lệnh phục hồi bên dưới. `.env` chỉ dùng giá trị đơn giản tương thích shell, không khoảng trắng hay lệnh shell. Không `source app.env` vì file đó chứa JSON/ký tự đặc biệt và được Compose đọc raw.

Điền đúng `APP_DOMAIN`, `ACME_EMAIL`, `POSTGRES_MAJOR`, `CORS_ORIGINS=https://erp.example.com`. Giữ `DATA_ROOT=/srv/tpoil` để dùng script backup không sửa đổi. Không dùng tài khoản/mật khẩu mẫu. Đừng chia sẻ output `docker compose config` không lọc vì có thể chứa secrets.

Google Drive của **ứng dụng** vẫn dùng service account hiện có: điền `GOOGLE_SERVICE_ACCOUNT_JSON` dạng JSON một dòng, không có dấu nháy bao ngoài; giữ `\n` trong private key. Kiểm tra quyền trên đúng thư mục/Shared Drive. Service account không có dung lượng sở hữu file cá nhân; việc upload bằng service account cần Shared Drive phù hợp hoặc đổi tích hợp sang OAuth người dùng. Không coi việc share một thư mục My Drive là chắc chắn upload được.

Chuyển đầy đủ cấu hình tích hợp thực tế từ môi trường đang dùng: mail, DeepSeek, MISA, các cờ nghiệp vụ `SALES_*`, `BANK_IMPORT_*` nếu có. File mẫu chỉ liệt kê cấu hình chính. `MISA_MOCK=1` mặc định chỉ dùng kiểm thử; trước khi phát hành hóa đơn thật phải cấu hình và nghiệm thu MISA production, Cấu hình MISA chính nhập trên màn Cấu hình xuất hóa đơn (lưu DB, mật khẩu/ClientSecret mã hóa bằng `SETTINGS_SECRET`, thiếu thì dùng `SESSION_SECRET` — đổi khóa này thì phải nhập lại). Dòng cấu hình trong DB thiếu thông tin sẽ báo lỗi chứ không tự giả lập; chỉ khi chưa có dòng nào và thiếu `MISA_CLIENT_ID` thì mới giả lập.

Frontend được build với API `/api`; không đưa secret vào biến `VITE_*` vì chúng xuất hiện trong trình duyệt. Image backend có Chromium và font Linux; vẫn phải kiểm tra PDF tiếng Việt, logo, phân trang.

## 6. Build, đưa database và file hiện tại lên

```bash
cd /opt/tpoil/backend/deploy
docker compose --profile tools config --quiet
docker compose --profile tools build api migrate edge
docker compose up -d --wait db redis
```

Build lần đầu có thể lâu vì cài Chromium/dependencies. Backend chạy `node dist/main.js`, worker/scheduler chạy file đã build, không dùng chế độ watch. Nếu build lỗi, sửa và kiểm tra ở máy phát triển trước; không bỏ qua lỗi để chạy production.

### Chuyển database đang dùng (khuyến nghị cho TPOIL hiện tại)

Ngừng web/worker/scheduler ở máy cũ và giữ nguyên đến khi chuyển đổi xong, để không phát sinh dữ liệu lệch. Dùng `pg_dump` cùng major hoặc mới hơn server nguồn, nhưng nên cùng major cho lần chuyển này. Trên máy có PostgreSQL client, xuất dạng custom. Ví dụ PowerShell, thay tên user/database theo máy hiện tại:

```powershell
pg_dump -h localhost -U YOUR_DB_USER -d YOUR_DB_NAME -Fc -f tpoil-before-vps.dump
scp ./tpoil-before-vps.dump deploy@YOUR_VPS_IP:/home/deploy/
```

Không dùng PowerShell `>` để xuất dump nhị phân vì phiên bản PowerShell cũ có thể làm hỏng file. Dùng `-f` như trên. Password nhập ở prompt, không đưa vào lịch sử shell. Trên VPS:

```bash
install -m 600 /home/deploy/tpoil-before-vps.dump /var/backups/tpoil/initial.dump
cd /opt/tpoil/backend/deploy
docker compose exec -T db pg_restore --list < /var/backups/tpoil/initial.dump | head -30
docker compose exec -T db pg_restore -U tpoil -d tpoil --no-owner --no-acl --exit-on-error < /var/backups/tpoil/initial.dump
```

Đích phải là database mới trống. Nếu restore thất bại, dừng và xem lỗi; không chạy lại tùy tiện trên database đã nhập một phần. Không dùng `--clean` trên dữ liệu thật. Dump chứa `_prisma_migrations` thì giữ nguyên lịch sử đó. Nếu database trước đây tạo bằng `db push` hoặc không có lịch sử migrations, cần đối chiếu baseline trước khi chạy migrate; không tự đánh dấu mọi migration là đã áp dụng.

Copy cả `uploads`, `storage` và `public/po` từ máy cũ về đúng các thư mục `/srv/tpoil`. Có thể dùng SFTP/SCP vào `/home/deploy/migration-files` trước rồi root dùng `rsync -a` sang từng thư mục đích. Không copy `node_modules` hay PostgreSQL data directory đang chạy. Sau khi copy:

```bash
chown -R 1000:1000 /srv/tpoil/uploads /srv/tpoil/storage /srv/tpoil/public-po
docker compose --profile tools run --rm migrate
```

### Nếu hoàn toàn là database mới

Chạy migration trước. Chỉ chạy seed sau khi đã đọc `prisma/seed.ts`, xác định không tạo tài khoản/mật khẩu mẫu không an toàn và hiểu những dữ liệu seed thay đổi:

```bash
docker compose --profile tools run --rm migrate
# Chỉ khi đã duyệt seed và đích là DB mới:
docker compose --profile tools run --rm migrate npx prisma db seed
```

## 7. Khởi động và nghiệm thu HTTPS

```bash
docker compose up -d --wait api worker scheduler edge
docker compose ps
docker compose logs --tail=100 api worker scheduler edge
curl -fsS https://erp.example.com/healthz
docker compose exec -T api node -e "fetch('http://127.0.0.1:3000/readyz').then(async r=>{console.log(r.status,await r.text());process.exit(r.ok?0:1)})"
```

Nếu HTTPS chưa lên: kiểm tra DNS, firewall cổng 80/443 và log edge. Không xin chứng chỉ liên tục khi DNS chưa đúng vì có giới hạn cấp chứng chỉ. Backend production tin một reverse proxy nội bộ và đặt cookie Secure; không mở cổng 3000 ra Internet.

Nghiệm thu bằng trình duyệt: đăng nhập/đăng xuất, tải lại trang sâu, quyền người dùng, xem số dư và vài chứng từ đối chiếu với máy cũ, upload/download file, PDF đơn mua/đơn bán có tiếng Việt và logo, import PDF, thông báo và tiến độ tác vụ nền. Nghiệm thu MISA ở môi trường phù hợp trước khi phát hành thật; không dùng thao tác phát hành thật làm health check. Kiểm tra dung lượng file đầu vào vì Caddy giới hạn request 50MB (multipart có overhead).

Docker health check API kiểm tra HTTP và DB; chưa chứng minh Redis hay mọi queue đang xử lý tốt. `unhealthy` không tự làm Docker restart container. `restart: unless-stopped` chỉ xử lý tiến trình thoát. Không hứa tự chữa mọi tình huống treo bằng bộ này.

## 8. Backup mã hóa lên Google Drive

Dùng rclone riêng trên Ubuntu, không phụ thuộc backend. Với My Drive cá nhân, dùng **OAuth người dùng**. Nếu dùng Workspace Shared Drive thì có thể cấu hình service account có quyền phù hợp. Không dùng chung credential của ứng dụng cho backup nếu có thể tách.

### 8.1. Kết nối Drive và bật mã hóa

```bash
rclone config
```

Tạo remote tên `gdrive`, loại `drive`, chọn quyền đủ để tạo/đọc/xóa backup. Nên tạo OAuth client riêng cho production. Nếu OAuth consent screen của app External còn ở Testing, refresh token cho quyền Drive có thể hết hạn sau 7 ngày; chuyển trạng thái/phạm vi sử dụng phù hợp theo Google trước khi vận hành lâu dài.

VPS không có trình duyệt: tại câu hỏi tự mở trình duyệt chọn không, rồi làm theo lệnh `rclone authorize` được rclone hiển thị trên máy có trình duyệt và rclone. Dán kết quả **chỉ vào prompt rclone trên VPS**, không vào chat hoặc Git. Tạo thư mục `TPOIL-Backups-Encrypted` trên Drive. Có thể đặt `root_folder_id` của remote `gdrive` thành ID thư mục này để thu hẹp thao tác.

Tiếp tục `rclone config`, tạo remote thứ hai:

```text
name: crypt
Storage: crypt
remote: gdrive:TPOIL-Backups-Encrypted
filename_encryption: standard
directory_name_encryption: true
password: chuỗi ngẫu nhiên mạnh, lưu vào password manager
password2: chuỗi ngẫu nhiên khác, cũng lưu riêng
```

Nếu đã đặt `root_folder_id` của `gdrive` chính là thư mục backup, dùng `remote: gdrive:` thay cho đường dẫn trên để tránh lồng thư mục. Rclone crypt mã hóa trước khi upload; trên giao diện Drive sẽ thấy tên/nội dung mã hóa, khi đọc qua `crypt:` sẽ thấy tên thật.

```bash
chmod 600 /root/.config/rclone/rclone.conf
rclone mkdir crypt:tpoil/daily
rclone mkdir crypt:tpoil/monthly
rclone lsd crypt:tpoil
cp /opt/tpoil/backend/deploy/backup.env.example /etc/tpoil/backup.env
chmod 600 /etc/tpoil/backup.env
```

Lưu bản `rclone.conf`, khóa crypt, SSH key, thông tin DNS/VPS và tài khoản Google vào password manager/ổ lưu trữ mã hóa độc lập. `rclone.conf` có OAuth token và khóa có thể khôi phục được, phải coi là secret. Không chỉ để khóa giải mã bên trong chính backup đã mã hóa. Phần source/config của backup có credentials ứng dụng nên thư mục backup trên VPS chỉ root đọc được.

### 8.2. Chạy thử rồi cài lịch

Chạy ngoài giờ sử dụng; script sẽ tạm dừng các tiến trình ghi dữ liệu:

```bash
bash /opt/tpoil/backend/deploy/scripts/backup.sh
rclone lsf crypt:tpoil/daily
install -m 644 /opt/tpoil/backend/deploy/systemd/tpoil-backup.service /etc/systemd/system/
install -m 644 /opt/tpoil/backend/deploy/systemd/tpoil-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now tpoil-backup.timer
systemctl list-timers tpoil-backup.timer
```

Lịch 02:00 giờ Việt Nam; `Persistent=true` giúp chạy bù khi VPS tắt đúng giờ hẹn. Lệnh chạy tay qua systemd:

```bash
systemctl start tpoil-backup.service
journalctl -u tpoil-backup.service -n 100 --no-pager
```

Script khóa để tránh hai backup đồng thời; dừng API/worker/scheduler đang chạy, dump DB, lưu file, chụp Redis tham chiếu và source/config, rồi mở lại các dịch vụ trước khi upload. Nếu lỗi sau khi dừng, trap cố mở lại đúng các dịch vụ trước đó. Không thể bảo đảm trap chạy nếu VPS mất điện hoặc script bị SIGKILL; cần kiểm tra dịch vụ khi máy lên. Thời gian tạm dừng phụ thuộc dữ liệu; job quá dài bị ép dừng sau 120 giây có thể cần đối soát trước khi chạy lại, đặc biệt tác vụ hóa đơn.

Kiểm tra dump có danh mục bằng `pg_restore --list`, tạo SHA256 rồi upload qua crypt; `cryptcheck` đối chiếu nội dung upload trước khi dọn bản cũ. Đây chưa thay thế thử phục hồi thực tế. Giữ daily khoảng 35 ngày, monthly khoảng 400 ngày; monthly được tạo khi backup thành công vào ngày 01. Xóa remote qua Drive thường đưa vào thùng rác; theo dõi cả dung lượng thùng rác, không tự dọn toàn bộ thùng rác tài khoản bằng script.

Mỗi backup hiện là một bản đầy đủ, nên dung lượng Drive cần tính theo kích thước **một snapshot nén × khoảng 35 bản ngày + 14 bản tháng**, cộng dự phòng và dữ liệu Drive khác. Ví dụ snapshot 2GB cần khoảng 100GB chỉ cho backup. Dành dung lượng trống trên VPS ít nhất vài lần kích thước snapshot và theo dõi `/var/backups/tpoil` nếu máy bị tắt giữa chừng. File làm việc plaintext được xóa khi script thoát bình thường hoặc lỗi có trap.

Backup ngày có thể mất gần 24 giờ dữ liệu mới nếu xảy ra sự cố. Bộ này **chưa triển khai WAL/PITR**. Nếu cần phục hồi gần thời điểm lỗi hơn, bổ sung WAL archive với công cụ chuyên dụng và kế hoạch dung lượng/khôi phục riêng.

## 9. Chứng từ đã nằm trên Drive và phạm vi "mọi thứ"

Dump DB chỉ chứa tham chiếu file Drive, không chứa nội dung file đó. Tệp mà ứng dụng upload trực tiếp lên Drive phải có kế hoạch giữ bản độc lập. Nếu có nhiều thư mục gốc Drive, cần sao lưu từng thư mục.

Để thử sao lưu thêm thư mục chứng từ, cấu hình remote read-only `documents` trỏ đúng `root_folder_id`/Shared Drive, rồi copy nội dung lên vùng crypt riêng. Chạy thủ công ban đầu, kiểm tra dung lượng trước:

```bash
rclone copy documents: crypt:tpoil/documents-current --backup-dir "crypt:tpoil/documents-history/$(date +%F)"
```

Lệnh copy không xóa đích khi file nguồn bị xóa. File đích đã thay đổi được giữ trong history. Phần này chưa tự được đưa vào timer; cấu hình và kiểm thử riêng trước khi lên lịch, tránh backup thư mục chứa chính backup gây lặp vô hạn.

Copy file sang vị trí/tài khoản mới tạo ID Drive mới. Database đang tham chiếu ID gốc sẽ không tự chuyển theo; cần đối chiếu ID/cập nhật tham chiếu nếu khôi phục bằng bản copy. Khi yêu cầu chống mất toàn bộ tài khoản Google, nên có bản sao thêm ở tài khoản/nhà cung cấp khác, kèm bảng ánh xạ ID. Bản backup VPS không tự bảo vệ việc tài khoản Google bị khóa.

## 10. Thử phục hồi trước khi đưa vào dùng thật

Làm trên VPS thử hoặc một môi trường tách biệt. Không restore đè production để kiểm tra. Tải một snapshot thông qua remote crypt để được giải mã:

```bash
install -d -m 700 /var/backups/tpoil/restore-test
rclone copyto crypt:tpoil/daily/REPLACE_TIMESTAMP.tar.gz /var/backups/tpoil/restore-test/snapshot.tar.gz
cd /var/backups/tpoil/restore-test
tar -xzf snapshot.tar.gz
sha256sum -c SHA256SUMS
```

Kiểm tra chỉ database bằng container dùng volume tạm trên môi trường thử; không publish port:

```bash
docker volume create tpoil-restore-test-data
docker run -d --name tpoil-restore-test -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=tpoil \
  --network none -v tpoil-restore-test-data:/var/lib/postgresql/data postgres:16-bookworm
docker exec tpoil-restore-test pg_isready -U postgres -d tpoil
# Chờ pg_isready thành công rồi mới chạy tiếp; đổi postgres:16 theo manifest.
docker exec -i tpoil-restore-test pg_restore -U postgres -d tpoil --no-owner --no-acl --exit-on-error < database.dump
docker exec tpoil-restore-test psql -U postgres -d tpoil -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"
```

So sánh thêm số lượng đơn hàng, hóa đơn, số dư và vài bản ghi thật theo mô hình dữ liệu của bạn; việc restore không lỗi chưa chứng minh nghiệp vụ đúng. Sau đó dựng ứng dụng thử với bản file backup, tắt scheduler/worker/tích hợp thật để không gửi email hay phát hành hóa đơn từ dữ liệu phục hồi. Kiểm tra mở file/PDF và đăng nhập.

Khi đã nghiệm thu xong, chỉ xóa đúng container/volume thử:

```bash
docker rm -f tpoil-restore-test
docker volume rm tpoil-restore-test-data
```

## 11. Khôi phục khi mất VPS

1. Dựng máy mới theo mục 3–5. Khôi phục rclone config/khóa từ bản lưu độc lập.
2. Tải snapshot và kiểm tra SHA256 như mục 10. Đọc `manifest.txt` để biết major DB và bản ứng dụng.
3. Khôi phục source/config vào `/opt/tpoil` đang trống: `tar -xzf source-config.tar.gz -C /opt/tpoil`. Đổi secrets bị lộ nếu sự cố do xâm nhập. Nếu mã hóa chỉ bảo vệ remote mà token/khóa nằm trên máy bị xâm nhập thì không coi secrets là an toàn.
4. Tạo thư mục dữ liệu mới trống. Khôi phục file bằng `tar -xzf files.tar.gz -C /srv/tpoil`, rồi `chown -R 1000:1000` cho uploads/storage/public-po.
5. Dùng PostgreSQL cùng major. Build image, chạy riêng db/redis. Restore `database.dump` vào DB trống bằng `pg_restore --no-owner --no-acl --exit-on-error` như mục 6. `globals.sql` chứa role và có thể có password hash: chỉ áp dụng có chọn lọc nếu cần role đặc biệt, không nạp đè tùy tiện user mới.
6. Chưa bật worker/scheduler. Kiểm tra dữ liệu và trạng thái tác vụ đang dở. `redis-reference.rdb` chỉ để điều tra/khôi phục có kiểm soát; không tự nạp queue cũ vì có thể chạy lại phát hành hóa đơn hoặc gửi thông báo. Redis mới trống cũng không tự hoàn thành job DB đang dở; cần đối soát và chỉ đưa lại queue các tác vụ an toàn.
7. Với source đúng phiên bản snapshot, không chạy migration mới ngoài ý muốn. Khởi động API để kiểm tra nội bộ, rồi bật edge sau khi đạt kiểm tra DB. Worker/scheduler chỉ bật sau khi xử lý các tác vụ dở và đối soát trạng thái MISA.
8. Trỏ DNS sang máy mới, kiểm tra HTTPS và nghiệm thu. Máy cũ nếu còn sống phải dừng các tiến trình ghi để không có hai hệ thống cùng phát hành/gửi tác vụ. Chạy backup thử trên máy mới và khôi phục timer.

Không cần khôi phục chứng chỉ Caddy bằng cách copy nóng: máy mới có thể xin lại sau khi DNS trỏ đúng. Source/config có thể rebuild nhưng không bảo đảm tái tạo byte-for-byte nếu image tag nền/dependency hệ điều hành đã đổi; trước phát hành chính thức nên lưu image theo version/digest trong registry riêng, cùng tag Git. Backup ở đây chưa bao gồm file tar của Docker images, hệ điều hành, hay toàn bộ `/etc`.

## 12. Cập nhật phiên bản an toàn

Không tự động deploy khi có commit mới nếu chưa nghiệm thu. Dùng bản phát hành riêng cho frontend/backend. Thực hiện ngoài giờ và có cửa sổ bảo trì:

1. Chạy backup thành công và xác nhận có thể tải về trước khi thay source. Giữ image và source của bản cũ.
2. Vào root shell, khóa bảo trì để timer backup không chạy giữa lúc deploy:

```bash
exec 9>/run/lock/tpoil-maintenance.lock
flock -n 9
# Nếu flock thất bại, DỪNG tại đây; không chạy các lệnh cập nhật tiếp.
```

3. Checkout commit/tag đã kiểm tra của cả hai phần. Đổi `APP_VERSION` trong deploy/.env sang version mới; không tái sử dụng tag cũ. Build trong khi dịch vụ cũ còn chạy; theo dõi RAM nếu build tại VPS.

```bash
cd /opt/tpoil/backend/deploy
docker compose --profile tools build api migrate edge
docker compose stop -t 120 api worker scheduler
docker compose --profile tools run --rm migrate
# Chỉ chạy tiếp khi migrate thành công.
docker compose up -d --wait api worker scheduler edge
docker compose ps
```

4. Kiểm tra đăng nhập, chứng từ, PDF, worker và log. Kết thúc khóa:

```bash
flock -u 9
exec 9>&-
```

Nếu migration lỗi, giữ các tiến trình ghi tắt và điều tra. Rollback image không tự rollback schema/data. Chỉ quay về image cũ khi đã xác nhận schema mới tương thích; nếu không phải dùng kế hoạch sửa migration hoặc phục hồi DB có kiểm soát và chấp nhận mất các thay đổi sau backup. Không chạy `db reset`, `migrate reset`, `db push --accept-data-loss`, `docker compose down -v`, `docker system prune --volumes` trên production.

Mô hình một API/container cập nhật kiểu này có gián đoạn ngắn; chưa phải zero downtime. Khi ổn định, có thể chuyển build sang CI/registry riêng để VPS chỉ pull image theo version và deploy, giảm tải build và tăng khả năng quay lại bản trước.

## 13. Theo dõi, tự khởi động và vận hành

```bash
cd /opt/tpoil/backend/deploy
docker compose ps
docker compose logs --tail=100 api worker scheduler
docker stats --no-stream
df -h /srv/tpoil
bash scripts/check.sh
systemctl status docker tpoil-backup.timer
journalctl -u tpoil-backup.service --since yesterday --no-pager
```

`check.sh` kiểm tra API/DB, Redis, tiến trình worker/scheduler, đĩa dưới 80% và backup thành công trong 36 giờ. Nó là kiểm tra đọc, chưa tự gửi cảnh báo hay tự restart dịch vụ treo. Cần gắn công cụ giám sát ngoài VPS (của nhà cung cấp hoặc dịch vụ bạn chọn) để kiểm tra HTTPS mỗi phút và gửi cảnh báo; agent trong VPS theo dõi disk, OOM, container unhealthy và tuổi backup. Khi backup ngừng API có thể có cảnh báo ngắn: đặt cửa sổ bảo trì đúng 02:00.

Trước khi mở chính thức, cấu hình một kênh cảnh báo thật và thử tắt API để xác nhận nhận được cảnh báo. Cần theo dõi thêm tiến độ queue/job thất bại, không chỉ tiến trình worker. Không thêm watchdog restart DB/worker liên tục khi chưa phân biệt được job dài, lỗi tích hợp và treo thật.

Thử reboot một lần trong cửa sổ bảo trì, kiểm tra mọi dịch vụ lên và đăng nhập lại được. `unless-stopped` không tự bật dịch vụ đã được bạn chủ động stop trước reboot. Nếu cần bật lại, dùng `docker compose up -d --wait api worker scheduler edge`. Khi database không khỏe, đọc log và dung lượng đĩa trước khi restart.

Log container có giới hạn 5 × 10MB mỗi container. Theo dõi journal Ubuntu bằng `journalctl --disk-usage`, giữ bản image trước; không prune toàn bộ image đang cần rollback. Nâng dung lượng hoặc đổi cách lưu file khi đĩa gần 80%, không chờ đầy. Vá OS/Docker theo lịch bảo trì, có backup gần nhất và thử lại sau reboot.

## 14. Điều kiện trước khi dùng production

- Build backend/frontend và Docker image thành công trên Linux; migration đã kiểm tra với bản dữ liệu phục hồi.
- HTTPS, cookie Secure, quyền truy cập và đăng nhập/đăng xuất hoạt động; chỉ 80/443 và SSH quản trị public.
- Đã chuyển đủ DB, uploads, storage, public/po; đối chiếu đơn hàng/số dư và mở chứng từ Drive thành công.
- PDF tiếng Việt và tác vụ nền hoạt động; MISA production được xác nhận trước phát hành thật.
- Một backup thật đã upload, đối chiếu và restore thử thành công; khóa/token được lưu ngoài VPS.
- Timer, cảnh báo bên ngoài VPS và cảnh báo backup cũ được thử; reboot tự chạy đã thử.
- Có người nhận cảnh báo, tài khoản console cứu hộ và quy trình xử lý hóa đơn/job dở khi sự cố.

## Tài liệu chính thức tham khảo

- [Docker Engine trên Ubuntu](https://docs.docker.com/engine/install/ubuntu/) — cài đặt và lưu ý firewall.
- [Docker Compose cho production](https://docs.docker.com/compose/how-tos/production/) — mô hình một server và cập nhật dịch vụ.
- [Caddy Automatic HTTPS](https://caddyserver.com/docs/automatic-https) — tự cấp và gia hạn TLS.
- [PostgreSQL pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html) và [Backup/Restore](https://www.postgresql.org/docs/current/backup.html).
- [rclone Google Drive](https://rclone.org/drive/), [rclone crypt](https://rclone.org/crypt/) và [cryptcheck](https://rclone.org/commands/rclone_cryptcheck/).
- [Google OAuth token expiration](https://developers.google.com/identity/protocols/oauth2#expiration) và [Drive API errors/service account storage](https://developers.google.com/workspace/drive/api/guides/handle-errors).
