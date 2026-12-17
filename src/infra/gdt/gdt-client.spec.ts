import axios from 'axios';
import { zipSync } from 'fflate';
import { extractXml, GdtClient, windows } from './gdt-client';

const send = jest.spyOn(axios, 'request');
const row = {
  nbmst: '0100000000',
  khmshdon: 1,
  khhdon: 'C26ABC',
  shdon: '00051',
  tdlap: '2026-12-01',
};
function reply(data: unknown, status = 200) {
  send.mockResolvedValueOnce({
    status,
    data: Buffer.from(JSON.stringify(data)),
    headers: { 'set-cookie': ['a=1; Secure', 'b=2; Path=/'] },
  });
}
const captcha = { key: 'abc', content: '<svg></svg>' };
async function signed() {
  const client = new GdtClient();
  reply(captcha);
  reply({ token: 'test' });
  await client.login('0100000000', 'dummy', await client.captcha(), 'XYZ');
  return client;
}
beforeEach(() => {
  send.mockReset();
});
test('inclusive 30 day intervals with no gap', () => {
  expect(windows('2026-11-01', '2026-12-31')).toEqual([
    'tdlap=ge=01/11/2026T00:00:00;tdlap=le=30/11/2026T23:59:59',
    'tdlap=ge=01/12/2026T00:00:00;tdlap=le=30/12/2026T23:59:59',
    'tdlap=ge=31/12/2026T00:00:00;tdlap=le=31/12/2026T23:59:59',
  ]);
  expect(() => windows('2026-02-29', '2026-03-01')).toThrow();
  expect(() => windows('2026-03-02', '2026-03-01')).toThrow();
});
test('keeps cursor, stops loops, merges sources and isolates cookies', async () => {
  const client = await signed();
  reply({ datas: [row], state: 'x+/=' });
  reply({ datas: [row], state: 'x+/=' });
  reply(captcha);
  reply({ datas: [row, { ...row, shdon: '52' }] });
  const result = await client.list('2026-12-01', '2026-12-01', () => Promise.resolve('ABC'));
  expect(result.invoices.map((r) => r.source)).toEqual(['query', 'sco-query']);
  expect(result.warnings).toHaveLength(1);
  const calls = send.mock.calls.map(([c]) => c);
  expect(calls[1].headers?.Cookie).toBe('a=1; b=2');
  expect(calls[2].headers?.Cookie).toBeUndefined();
  expect(calls[3].params.get('state')).toBe('x+/=');
  expect(calls[4].headers?.Authorization).toBeUndefined();
  expect(calls[5].params.get('cvalue')).toBe('ABC');
  expect(calls[5].headers?.Cookie).toBe('a=1; b=2');
});
test('expired authentication is fatal even on optional source', async () => {
  const client = await signed();
  reply({ datas: [row] });
  reply(captcha);
  reply({}, 401);
  await expect(
    client.list('2026-12-01', '2026-12-01', () => Promise.resolve('ABC')),
  ).rejects.toThrow('Phiên');
  expect(client.authenticated).toBe(false);
});
test('optional source failure preserves ordinary invoices and warns', async () => {
  const client = await signed();
  reply({ datas: [row] });
  reply({}, 503);
  const result = await client.list('2026-12-01', '2026-12-01', () => Promise.resolve('ABC'));
  expect(result.invoices).toHaveLength(1);
  expect(result.warnings[0]).toContain('503');
});
test('routes cash register detail and refuses mismatches', async () => {
  const client = await signed();
  reply({ ...row, shdon: 51 });
  await client.download({ ...row, source: 'query', ttxly: 8 }, 'detail');
  expect(send.mock.calls[2][0].url).toContain('/sco-query/invoices/detail');
  reply({ ...row, nbmst: 'other' });
  await expect(client.download({ ...row, source: 'query' }, 'detail')).rejects.toThrow('khớp');
});
test('selects signed invoice bytes in archive and nested base64', () => {
  const xml = Buffer.from('\ufeff<?xml version="1.0"?><HDon>Tiếng Việt</HDon>');
  const zip = Buffer.from(
    zipSync({ 'doc.html': xml, 'other.xml': Buffer.from('<TDiep/>'), 'a.xml': xml }),
  );
  for (const data of [zip, xml, Buffer.from(JSON.stringify({ data: [xml.toString('base64')] }))])
    expect(extractXml(data)).toEqual(xml);
  expect(() => extractXml(Buffer.from('<html>login</html>'))).toThrow();
  expect(() => extractXml(Buffer.from('<HDonOther/>'))).toThrow();
});
