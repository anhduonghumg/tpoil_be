import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { GdtClient, GdtError, windows } from '../src/infra/gdt/gdt-client';

const client = new GdtClient();
const path = '/' + randomBytes(24).toString('hex');
let origin = '';
let status = '';
let busy = false;
let finished = false;
let challenge: Awaited<ReturnType<GdtClient['captcha']>> | undefined;
let pending: { svg: string; answer: (s: string) => void } | undefined;
const escapeHtml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const errorText = (e: unknown) =>
  e instanceof GdtError
    ? e.message
    : 'Không hoàn tất được thao tác. Kiểm tra quyền ghi thư mục và kết nối.';
const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const timer = setTimeout(() => process.exit(0), 30 * 60 * 1000);

async function run(form: URLSearchParams, captcha: NonNullable<typeof challenge>) {
  const get = (key: string) => form.get(key)?.trim() ?? '';
  const from = get('from'),
    to = get('to'),
    limit = Number(get('limit')),
    sco = form.has('sco');
  windows(from, to);
  if (
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 50 ||
    !/^\d{10}(-?\d{3})?$/.test(get('mst')) ||
    !get('password') ||
    !get('answer')
  )
    throw new GdtError('Kiểm tra MST, mật khẩu, CAPTCHA và số mẫu');
  status = 'Đang đăng nhập…';
  try {
    await client.login(get('mst'), form.get('password')!, captcha, get('answer'));
  } finally {
    form.delete('password');
  }
  status = 'Đang lấy danh sách…';
  const { invoices, warnings } = await client.list(
    from,
    to,
    sco
      ? (svg) =>
          new Promise<string>((answer) => {
            pending = { svg, answer };
          })
      : undefined,
  );
  const root = resolve('outputs', 'gdt');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(resolve(root, 'run-'));
  const save = (file: string, data: Buffer | string) =>
    writeFile(resolve(dir, file), data, { mode: 0o600, flag: 'wx' });
  await save('list.json', JSON.stringify(invoices, null, 2));
  let detail = 0,
    xml = 0;
  const count = Math.min(limit, invoices.length);
  for (let i = 0; i < count && client.authenticated; i++) {
    status = 'Đang tải mẫu ' + (i + 1) + ' / ' + count;
    for (const kind of ['detail', 'export-xml'] as const) {
      try {
        const data = await client.download(invoices[i], kind);
        await save(String(i + 1).padStart(4, '0') + (kind === 'detail' ? '.json' : '.xml'), data);
        if (kind === 'detail') detail++;
        else xml++;
      } catch (e) {
        if (!(e instanceof GdtError)) throw e;
        warnings.push('Dòng ' + (i + 1) + ' ' + kind + ' — ' + e.message);
        if (!client.authenticated) break;
      }
    }
  }
  await save(
    'report.json',
    JSON.stringify(
      {
        from,
        to,
        includeCashRegister: sco,
        total: invoices.length,
        requestedSamples: count,
        detail,
        xml,
        warnings,
      },
      null,
      2,
    ),
  );
  status = [
    invoices.length + ' hóa đơn · ' + detail + ' chi tiết JSON · ' + xml + ' XML',
    sco ? 'Đã chọn cả hai nguồn' : 'Chỉ chọn hóa đơn thường',
    warnings.length + ' cảnh báo. Xem report.json trong',
    dir,
  ].join('\n');
  finished = true;
}

function render(res: ServerResponse) {
  const svg = pending?.svg ?? challenge?.content;
  const refresh = busy && !pending ? '<meta http-equiv="refresh" content="2">' : '';
  const login = !pending
    ? `
    <label>Mã số thuế<input name="mst" required pattern="[0-9]{10}(-?[0-9]{3})?"></label>
    <label>Mật khẩu Cổng Thuế<input name="password" type="password" required autocomplete="off"></label>
    <div><label>Từ ngày<input type="date" name="from" value="${today}" required></label>
    <label>Đến ngày<input type="date" name="to" value="${today}" required></label></div>
    <label>Số hóa đơn mới nhất cần tải JSON và XML (0–50)<input name="limit" type="number" min="0" max="50" value="3" required></label>
    <label><input type="checkbox" name="sco"> Thêm hóa đơn máy tính tiền (nhập CAPTCHA từng trang)</label>`
    : '<p>Nhập CAPTCHA cho trang hóa đơn máy tính tiền tiếp theo.</p>';
  res.end(`<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}
  <title>TPOIL · Tra cứu hóa đơn</title><style>
  body{background:#eff4f7;color:#18344c;font:16px/1.45 system-ui;margin:5vh auto;max-width:530px;padding:15px}
  main{background:white;border-radius:16px;padding:28px}h1{font-size:24px;margin:8px 0}b{color:#087766}p{white-space:pre-wrap;overflow-wrap:anywhere}
  label{display:block;margin:12px 0}input:not([type=checkbox]),button{display:block;padding:10px;border-radius:7px;border:1px solid #aec0cd;width:100%;box-sizing:border-box;font:inherit}
  div{display:flex;gap:12px}div label{flex:1;margin:0}button{background:#086b60;color:white;cursor:pointer}small{color:#536979}
  </style><main><b>TPOIL / MUA HÀNG</b><h1>Tra cứu hóa đơn đầu vào</h1>
  <small>Chạy cục bộ · Chỉ đọc · Không ghi sổ</small><p>${escapeHtml(status)}</p>
  ${
    svg
      ? `<form method="post" autocomplete="off">${login}
  <img alt="CAPTCHA" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">
  <label>Mã xác nhận<input name="answer" required maxlength="20"></label>
  <button>${pending ? 'Tiếp tục' : 'Đăng nhập và tải về máy'}</button></form>`
      : ''
  }
  ${finished ? '<p>Có thể đóng trang này.</p>' : ''}</main></html>`);
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  if (
    req.url !== path ||
    'http://' + req.headers.host !== origin ||
    !['GET', 'POST'].includes(req.method ?? '') ||
    (req.method === 'POST' && req.headers.origin !== origin)
  ) {
    res.writeHead(403).end();
    return;
  }
  timer.refresh();
  if (req.method === 'POST') {
    let body = '';
    for await (const chunk of req) {
      body += String(chunk);
      if (body.length > 8192) {
        res.writeHead(413).end();
        return;
      }
    }
    const form = new URLSearchParams(body);
    if (pending && form.get('answer')?.trim()) {
      const task = pending;
      pending = undefined;
      task.answer(form.get('answer')!.trim());
    } else if (!busy && !finished && challenge) {
      const current = challenge;
      challenge = undefined;
      busy = true;
      void run(form, current)
        .catch((e) => {
          status = errorText(e);
        })
        .finally(() => {
          busy = false;
        });
    }
    res.writeHead(303, { Location: path }).end();
    return;
  }
  if (!busy && !finished) {
    challenge = undefined;
    busy = true;
    try {
      challenge = await client.captcha();
    } finally {
      busy = false;
    }
  }
  render(res);
  if (finished) {
    server.close();
    clearTimeout(timer);
  }
}
const server = createServer((req, res) => {
  void handle(req, res).catch((e) => {
    status = errorText(e) + ' Tải lại trang để thử lại.';
    render(res);
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Không mở được cổng nội bộ');
  origin = 'http://127.0.0.1:' + addr.port;
  console.log('Mở trên máy này (không chia sẻ liên kết) ' + origin + path);
});
