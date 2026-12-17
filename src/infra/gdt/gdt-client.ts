import axios from 'axios';
import { randomUUID } from 'node:crypto';
import { unzipSync } from 'fflate';

const origin = 'https://hoadondientu.gdt.gov.vn';
const maxBytes = 8 * 1024 * 1024;
type Source = 'query' | 'sco-query';
type Row = Record<string, unknown>;
export type Invoice = Row & { source: Source };
type Challenge = { key: string; content: string; cookie: string };
export class GdtError extends Error {}

function record(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function windows(from: string, to: string) {
  const day = 86400000;
  const parse = (s: string) => {
    const t = Date.parse(s);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(s) ||
      !Number.isFinite(t) ||
      new Date(t).toISOString().slice(0, 10) !== s
    )
      throw new GdtError('Ngày không hợp lệ');
    return t;
  };
  const start = parse(from),
    end = parse(to);
  if (end < start || end - start >= 366 * day) throw new GdtError('Chọn từ 1 đến 366 ngày');
  const format = (t: number) =>
    new Date(t).toISOString().slice(0, 10).split('-').reverse().join('/');
  const searches: string[] = [];
  for (let t = start; t <= end; t += 30 * day)
    searches.push(
      'tdlap=ge=' +
        format(t) +
        'T00:00:00;tdlap=le=' +
        format(Math.min(end, t + 29 * day)) +
        'T23:59:59',
    );
  return searches;
}

export function extractXml(data: Buffer): Buffer {
  const candidates: Buffer[] = [];
  let budget = maxBytes;
  function visit(buf: Buffer, depth: number) {
    if (depth > 4 || buf.length > maxBytes) return;
    if (buf[0] === 80 && buf[1] === 75) {
      const entries = unzipSync(buf, {
        filter(file) {
          if (!/\.xml$/i.test(file.name)) return false;
          budget -= file.originalSize;
          if (budget < 0) throw new GdtError('XML quá lớn');
          return true;
        },
      });
      for (const entry of Object.values(entries)) candidates.push(Buffer.from(entry));
      return;
    }
    const s = buf.toString('utf8').trim();
    if (s.startsWith('<')) candidates.push(buf);
    else if (/^[{"[]/.test(s)) {
      const walk = (v: unknown, level: number) => {
        if (level > 6) return;
        if (typeof v === 'string') visit(Buffer.from(v), depth + 1);
        else if (v && typeof v === 'object')
          for (const child of Object.values(v)) walk(child, level + 1);
      };
      walk(JSON.parse(s), 0);
    } else if (s.length >= 12 && /^[a-zA-Z0-9+/\s]+=*$/.test(s))
      visit(Buffer.from(s, 'base64'), depth + 1);
  }
  try {
    visit(data, 0);
  } catch {
    throw new GdtError('Gói XML không hợp lệ');
  }
  for (const tag of ['HDon', 'DLHDon', 'TDiep', 'TTChung']) {
    const pattern = new RegExp('<(?:[\\w.-]+:)?' + tag + '(?=[\\s/>])');
    const match = candidates.find((b) => {
      const s = b.toString('utf8').trim();
      return s.startsWith('<') && !/<!DOCTYPE|<html\b/i.test(s) && pattern.test(s);
    });
    if (match) return match;
  }
  throw new GdtError('Không tìm thấy XML hóa đơn');
}

function field(row: Row, key: string) {
  const value = row[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

export class GdtClient {
  private token = '';
  private async request(
    path: string,
    params: Record<string, string> = {},
    cookie = '',
    body?: Row,
  ) {
    const auth = path.includes('/invoices/');
    if (auth && !this.token) throw new GdtError('Chưa đăng nhập');
    const response = await axios
      .request<Buffer>({
        url: origin + '/api/' + path,
        params: new URLSearchParams(params),
        method: body ? 'POST' : 'GET',
        data: body,
        timeout: 20000,
        maxRedirects: 0,
        responseType: 'arraybuffer',
        maxContentLength: maxBytes,
        validateStatus: () => true,
        headers: {
          'request-id': randomUUID(),
          Origin: origin,
          Referer: origin + '/',
          accept: path.endsWith('export-xml')
            ? 'application/zip,application/xml,text/xml,*/*'
            : 'application/json, text/plain, */*',
          'end-point': auth ? '/tra-cuu/tra-cuu-hoa-don' : '/',
          ...(auth ? { Authorization: 'Bearer ' + this.token, 'accept-language': 'vi' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(path.endsWith('/purchase')
            ? { action: encodeURIComponent('Tìm kiếm (hóa đơn mua vào)') }
            : {}),
        },
      })
      .catch(() => {
        throw new GdtError('Không kết nối được Cổng Thuế hoặc phản hồi quá lớn');
      });
    if (auth && [401, 403].includes(response.status)) {
      this.token = '';
      throw new GdtError('Phiên hết hạn hoặc không có quyền. Vui lòng đăng nhập lại');
    }
    if (response.status !== 200) throw new GdtError('Cổng Thuế trả HTTP ' + response.status);
    return response;
  }
  private json(data: Buffer): Row {
    try {
      const value: unknown = JSON.parse(data.toString('utf8'));
      if (record(value) && !value.error && !value.errorCode && value.success !== false)
        return value;
    } catch {
      /* never include raw portal responses in errors */
    }
    throw new GdtError('Cổng Thuế trả dữ liệu không hợp lệ');
  }
  async captcha(): Promise<Challenge> {
    const res = await this.request('captcha');
    const { key, content } = this.json(res.data);
    if (typeof key !== 'string' || !key || typeof content !== 'string' || !content.includes('<svg'))
      throw new GdtError('Không nhận được CAPTCHA');
    return {
      key,
      content,
      cookie: (res.headers['set-cookie'] ?? []).map((s) => s.split(';')[0]).join('; '),
    };
  }
  async login(username: string, password: string, challenge: Challenge, cvalue: string) {
    this.token = '';
    const res = await this.request('security-taxpayer/authenticate', {}, challenge.cookie, {
      username,
      password,
      ckey: challenge.key,
      cvalue,
    });
    const { token } = this.json(res.data);
    if (typeof token !== 'string' || !token)
      throw new GdtError('Đăng nhập không thành công. Kiểm tra tài khoản và CAPTCHA');
    this.token = token;
  }
  async list(from: string, to: string, solve?: (svg: string) => Promise<string>) {
    const rows = new Map<string, Invoice>();
    const warnings: string[] = [];
    const searches = windows(from, to);
    for (const source of ['query', 'sco-query'] as const) {
      if (source === 'sco-query' && !solve) break;
      try {
        for (const search of searches) {
          const seen = new Set<string>();
          let state = '';
          do {
            const params: Record<string, string> = { sort: 'tdlap:desc', size: '50', search };
            if (state) params.state = state;
            let cookie = '';
            if (source === 'sco-query' && solve) {
              const challenge = await this.captcha();
              params.ckey = challenge.key;
              params.cvalue = await solve(challenge.content);
              cookie = challenge.cookie;
            }
            const page = this.json(
              (await this.request(source + '/invoices/purchase', params, cookie)).data,
            );
            if (!Array.isArray(page.datas)) throw new GdtError('Thiếu danh sách hóa đơn');
            for (const row of page.datas) {
              if (!record(row) || !['nbmst', 'khhdon', 'shdon'].every((k) => field(row, k))) {
                warnings.push('Bỏ qua dòng thiếu thông tin nhận dạng');
                continue;
              }
              const key =
                field(row, 'id') ||
                JSON.stringify(
                  ['nbmst', 'khmshdon', 'khhdon', 'shdon', 'tdlap'].map((k) => field(row, k)),
                );
              if (!rows.has(key)) rows.set(key, { ...row, source });
            }
            if (page.state != null && typeof page.state !== 'string')
              throw new GdtError('Mã phân trang không hợp lệ');
            state = field(page, 'state') ? String(page.state) : '';
            if (seen.has(state)) {
              warnings.push('Mã phân trang lặp, cần đối chiếu số lượng');
              break;
            }
            if (seen.size >= 1000) throw new GdtError('Quá nhiều trang. Chọn khoảng ngày ngắn hơn');
            seen.add(state);
          } while (state);
        }
      } catch (err) {
        if (source === 'query' || !this.token || !(err instanceof GdtError)) throw err;
        warnings.push('Có thể thiếu hóa đơn máy tính tiền. ' + err.message);
      }
    }
    const date = (row: Invoice) => Date.parse(field(row, 'tdlap')) || 0;
    return { invoices: [...rows.values()].sort((a, b) => date(b) - date(a)), warnings };
  }
  async download(row: Invoice, kind: 'detail' | 'export-xml') {
    const params = Object.fromEntries(
      ['nbmst', 'khmshdon', 'khhdon', 'shdon'].map((k) => [k, field(row, k)]),
    );
    if (Object.values(params).some((v) => !v))
      throw new GdtError('Thiếu thông tin tra cứu hoặc mẫu số');
    const source =
      row.source === 'sco-query' || field(row, 'ttxly') === '8' ? 'sco-query' : 'query';
    const res = await this.request(source + '/invoices/' + kind, params);
    if (kind === 'export-xml') return extractXml(res.data);
    const detail = this.json(res.data);
    if (
      !field(detail, 'shdon') ||
      !field(detail, 'nbmst') ||
      field(detail, 'nbmst') !== params.nbmst ||
      field(detail, 'shdon').replace(/^0+/, '') !== params.shdon.replace(/^0+/, '')
    )
      throw new GdtError('Chi tiết không khớp hóa đơn');
    return Buffer.from(JSON.stringify(detail, null, 2));
  }
  get authenticated() {
    return !!this.token;
  }
}
