import { Prisma } from '@prisma/client';
import { paymentReliability } from './payment-reliability';
import { SalesReceivableOverdueNotificationService } from './sales-receivable-overdue-notification.service';
import { NotificationOutboxService } from '../notifications/notification-outbox.service';

const amount = (value: number) => new Prisma.Decimal(value);
const receipt = (day: string, value: number) => ({
  id: day,
  receivedAt: new Date(day + 'T22:00:00+07:00'),
  amount: amount(value),
  status: 'CONFIRMED',
});
const plan = (due: string, receipts: ReturnType<typeof receipt>[]) => ({
  id: due,
  customerPartyId: 'c',
  customer: { id: 'c', name: 'Khách A', accountingOwnerEmp: { userId: 'accountant' } },
  plannedDate: new Date(due),
  plannedAmount: amount(100),
  createdAt: new Date('2026-10-01'),
  parent: null,
  children: [],
  receipts,
});
function fixture() {
  const dates = ['2026-11-18', '2026-11-25', '2026-12-02'];
  const plans = [
    ...dates.map((d) => plan(d, [receipt(d, 100)])),
    plan('2026-12-10', [receipt('2026-12-10', 60)]),
  ];
  const db = {
    customerCollectionPlan: {
      findMany: jest.fn(async () => plans),
      findFirst: jest.fn(async () => plans[0]),
    },
    customerReceipt: { findMany: jest.fn().mockResolvedValue([]) },
    notificationOutbox: { upsert: jest.fn() },
  };
  return { db, plans };
}
test('hẹn ngày 10: chưa nhắc ngày 13, từ ngày 14 gửi đúng kế toán qua cùng khóa chống trùng', async () => {
  const { db } = fixture();
  const worker = new SalesReceivableOverdueNotificationService(
    db as never,
    new NotificationOutboxService(db as never),
  );
  await worker.scanPromises(new Date('2026-12-13T23:59:59+07:00'));
  expect(db.notificationOutbox.upsert).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) await worker.scanPromises(new Date('2026-12-14T08:00:00+07:00'));
  for (const [input] of db.notificationOutbox.upsert.mock.calls) {
    expect(input.where.dedupeKey).toBe('sales.promise.unusual:2026-12-10');
    expect(input.create.payload).toMatchObject({
      recipientUserIds: ['accountant'],
      remaining: '40',
      baseline: '3/3',
    });
    expect(input.update).toEqual({});
  }
  expect(db.notificationOutbox.upsert).toHaveBeenCalledTimes(2);
});
test('thu muộn không nâng tỷ lệ đúng hẹn', async () => {
  const { db, plans } = fixture();
  plans[3].receipts.push(receipt('2026-12-15', 40));
  const [row] = await paymentReliability(
    db as never,
    { fromDate: '2026-12-10' },
    new Date('2026-12-16'),
  );
  expect(row).toMatchObject({ rate: '60', scored: 1, kept: 0, alerts: 0 });
  expect(row.plans[0].delay).toBe(5);
});
test('tiền chưa gắn lịch đưa vào đối chiếu, loại khỏi mẫu tính', async () => {
  const { db } = fixture();
  db.customerReceipt.findMany.mockResolvedValue([
    { ...receipt('2026-12-12', 40), customerPartyId: 'c' },
  ]);
  const [row] = await paymentReliability(
    db as never,
    { fromDate: '2026-12-10' },
    new Date('2026-12-14'),
  );
  expect(row).toMatchObject({ rate: null, review: 1, scored: 0, alerts: 1 });
});

test('overpayment cannot compensate for another missed promise', async () => {
  const { db, plans } = fixture();
  plans[0].receipts[0].amount = amount(500);
  plans[3].receipts = [];
  const [row] = await paymentReliability(db as never, {}, new Date('2026-12-14'));
  expect(row.rate).toBe('75');
  expect(row.kept).toBe(3);
});

test('rescheduling preserves original missed promise and history', async () => {
  const { db, plans } = fixture();
  Object.assign(plans[3], { children: [{createdAt: new Date('2026-12-12')}] });
  const [row] = await paymentReliability(db as never, {fromDate:'2026-12-10'}, new Date('2026-12-14'));
  expect(row).toMatchObject({rate:'60',scored:1,kept:0});
  expect(row.plans[0].carried).toBe(true);
});

test('historical report queries only receipts through its Vietnam day cutoff', async () => {
  const { db } = fixture();
  await paymentReliability(db as never, {fromDate:'2026-12-01',toDate:'2026-12-10'}, new Date('2026-12-20'));
  const query = (db.customerCollectionPlan.findMany as jest.Mock).mock.calls[0][0];
  expect(query.include.receipts.where.receivedAt.lte.toISOString()).toBe('2026-12-10T16:59:59.999Z');
  expect(query.where.plannedDate.lt.toISOString()).toBe('2026-12-20T00:00:00.000Z');
});
