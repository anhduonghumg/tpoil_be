// Exercise real PostgreSQL writes, always rolling successful test writes back.
require('dotenv').config({ quiet: true });
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const assert = require('node:assert/strict');
const { PrismaService } = require('../src/infra/prisma/prisma.service');
const { CustomersService } = require('../src/modules/customers/customers.service');
const { PartyMerchantService } = require('../src/modules/customers/party-merchant.service');
const { CustomerImportService, IMPORT_COLUMNS } = require('../src/modules/customers/customer-import.service');
const XLSX = require('xlsx');
const db = new PrismaService();
const token = 'TESTIMP' + Date.now();
function file(rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([IMPORT_COLUMNS.map(([, label]) => label), ...rows.map(row => IMPORT_COLUMNS.map(([key]) => row[key] ?? ''))]), 'Nhập liệu');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}
async function main() {
  const customers = new CustomersService(db, new PartyMerchantService(db));
  const rollback = new Error('INTENTIONAL_TEST_ROLLBACK');
  let result;
  const facade = {};
  facade.$transaction = async (callback, options) => db.$transaction(async tx => {
    result = await callback(tx);
    const created = await tx.party.findMany({ where: { code: { startsWith: token } }, include: { roles: true, bankAccounts: true } });
    assert.equal(created.length, 2);
    const merchant = created.find(row => row.code.endsWith('A'));
    assert.deepEqual(new Set(merchant.roles.map(item => item.role)), new Set(['TNPP', 'CUSTOMER', 'SUPPLIER']));
    assert.equal(merchant.bankAccounts[0].accountNo, '001234');
    const auto1 = await customers.createInTransaction({ name: 'Tự sinh mã A', taxCode: token + 'AUTOA', billingAddress: 'Địa chỉ kiểm thử', partyType: 'CUSTOMER' }, tx);
    const auto2 = await customers.createInTransaction({ name: 'Tự sinh mã B', taxCode: token + 'AUTOB', billingAddress: 'Địa chỉ kiểm thử', partyType: 'CUSTOMER' }, tx);
    assert.notEqual(auto1.code, auto2.code);
    await assert.rejects(customers.createInTransaction({ code: merchant.code.toLowerCase(), name: 'Không được tạo trùng mã', taxCode: token + 'DUPCODE', billingAddress: 'Địa chỉ kiểm thử' }, tx), /đã tồn tại/);
    await assert.rejects(customers.createInTransaction({ code: token + 'OTHER', name: 'Không được tạo trùng MST', taxCode: merchant.taxCode, billingAddress: 'Địa chỉ kiểm thử' }, tx), /đã tồn tại/);
    throw rollback;
  }, options);
  const rows = [
    { code: token + 'A', name: 'Kiểm thử rollback A', taxCode: token + 'TAXA', billingAddress: 'Địa chỉ kiểm thử', merchantRole: 'TNPP', merchantEffectiveFrom: '01/01/2026', bankName: 'Ngân hàng thử', accountNo: '001234', accountName: 'TEST' },
    { code: token + 'B', name: 'Kiểm thử rollback B', taxCode: token + 'TAXB', billingAddress: 'Địa chỉ kiểm thử', partnerRoles: 'ROAD_CARRIER' },
  ];
  const importer = new CustomerImportService(facade, customers);
  await assert.rejects(importer.import(file(rows), 'SUPPLIER'), error => error === rollback);
  assert.deepEqual(result, { imported: 2 });
  assert.equal(await db.party.count({ where: { code: { startsWith: token } } }), 0);
  assert.equal(await db.party.count({ where: { taxCode: { startsWith: token } } }), 0);
  console.log('PASS: real writes, merchant roles and bank account; intentional rollback left no records.');

  const failingCustomers = Object.create(customers);
  let writes = 0;
  failingCustomers.createInTransaction = async (dto, tx) => {
    if (++writes === 2) throw new Error('INJECTED_SECOND_ROW_FAILURE');
    return customers.createInTransaction(dto, tx);
  };
  await assert.rejects(new CustomerImportService(db, failingCustomers).import(file(rows), 'SUPPLIER'), /Toàn bộ file đã được hủy/);
  assert.equal(writes, 2);
  assert.equal(await db.party.count({ where: { code: { startsWith: token } } }), 0);
  console.log('PASS: second-row write failure rolled back the first row.');

  rows[1].taxCode = rows[0].taxCode;
  await assert.rejects(new CustomerImportService(db, customers).import(file(rows), 'SUPPLIER'), /File còn lỗi/);
  assert.equal(await db.party.count({ where: { code: { startsWith: token } } }), 0);
  console.log('PASS: duplicate-file validation saved zero rows.');
}
main().catch(error => { console.error(error.code ?? error.name, error.message.replace(/postgres(?:ql)?:\/\/\S+/g, '[redacted]')); process.exitCode = 1; }).finally(() => db.$disconnect());
