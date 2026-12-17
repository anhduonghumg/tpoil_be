import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from 'src/infra/prisma/prisma.service';
import type { CreditManagementQueryDto } from './dto/receivable.dto';

const DAY = 86400000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const businessDay = (at: Date) => date(+at + 7 * 3600000);
const shift = (day: string, n: number) => date(Date.parse(day) + n * DAY);
const days = (a: string, b: string) => (Date.parse(a) - Date.parse(b)) / DAY;
const zero = new Prisma.Decimal(0);
function setting(key: string, fallback: number, max: number) {
  const value = Number(process.env[key]);
  return Number.isInteger(value) && value > 0 && value <= max ? value : fallback;
}
const historyDays = setting('PROMISE_HISTORY_WEEKS', 8, 52) * 7;
const minHistory = setting('PROMISE_MIN_HISTORY', 3, 100);
const minPercent = setting('PROMISE_STABLE_PERCENT', 90, 100);
const graceDays = setting('PROMISE_GRACE_DAYS', 3, 30);

export async function paymentReliability(
  db: PrismaService,
  query: CreditManagementQueryDto,
  now = new Date(),
) {
  const today = businessDay(now);
  const from = query.fromDate ?? shift(today, -55);
  const end = query.toDate ?? today;
  for (const key of [from, end]) {
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(key) ||
      !Number.isFinite(Date.parse(key)) ||
      date(Date.parse(key)) !== key
    )
      throw new BadRequestException('Ngày báo cáo không hợp lệ');
  }
  if (from > end) throw new BadRequestException('Khoảng báo cáo không hợp lệ');
  const cutoff = end < today ? end : today;
  const until = new Date(Math.min(+now, Date.parse(cutoff + 'T23:59:59.999+07:00')));
  const plans = await db.customerCollectionPlan.findMany({
    where: {
      customerPartyId: query.customerPartyId,
      createdAt: { lte: until },
      customer: { accountingOwnerEmpId: query.accountingOwnerEmpId },
      plannedDate: {
        gte: new Date(shift(from, -historyDays)),
        lte: new Date(cutoff),
        lt: new Date(today),
      },
      OR: [{ cancelledAt: null, status: { not: 'CANCELLED' } }, { cancelledAt: { gt: until } }],
    },
    include: {
      customer: {
        select: {
          id: true,
          name: true,
          accountingOwnerEmp: { select: { fullName: true, userId: true } },
        },
      },
      parent: { select: { plannedDate: true } },
      children: { select: { createdAt: true } },
      receipts: { where: { receivedAt: { lte: until } }, orderBy: { receivedAt: 'asc' } },
    },
    orderBy: { plannedDate: 'asc' },
  });
  const unmatched = plans.length
    ? await db.customerReceipt.findMany({
        where: {
          customerPartyId: { in: [...new Set(plans.map((p) => p.customerPartyId))] },
          collectionPlanId: null,
          status: { in: ['REPORTED', 'CONFIRMED', 'RECONCILED'] },
          receivedAt: { gte: new Date(Math.min(...plans.map((p) => +p.createdAt))), lte: until },
        },
        select: { id: true, customerPartyId: true, receivedAt: true, amount: true },
      })
    : [];
  const details = plans.map((p) => {
    const due = date(+p.plannedDate);
    let total = zero,
      timely = zero,
      paidDate: string | null = null;
    const receipts = p.receipts.filter(
      (r) =>
        ['CONFIRMED', 'RECONCILED'].includes(r.status) ||
        (r.confirmedAt && r.reversedAt && r.reversedAt > until),
    );
    for (const r of receipts) {
      total = total.plus(r.amount);
      const day = businessDay(r.receivedAt);
      if (day <= due) timely = timely.plus(r.amount);
      if (!paidDate && total.gte(p.plannedAmount)) paidDate = day;
    }
    const remaining = Prisma.Decimal.max(0, p.plannedAmount.minus(total));
    const kept = timely.gte(p.plannedAmount);
    const candidates = kept
      ? []
      : unmatched.filter(
          (r) =>
            r.customerPartyId === p.customerPartyId &&
            r.receivedAt >= p.createdAt &&
            (!paidDate || businessDay(r.receivedAt) <= paidDate),
        );
    const pending = p.receipts.filter((r) => r.status === 'REPORTED');
    const review = !kept && Boolean(candidates.length || pending.length);
    const carried = p.children.some((c) => c.createdAt <= until);
    return {
      id: p.id,
      customer: p.customer,
      due,
      planned: p.plannedAmount,
      timely: Prisma.Decimal.min(timely, p.plannedAmount),
      late: total.minus(timely),
      remaining,
      kept,
      review,
      carried,
      priorDue: p.parent && date(+p.parent.plannedDate),
      delay: Math.max(0, days(paidDate ?? cutoff, due)),
      receipts: [...receipts, ...pending, ...candidates].map((r) => ({
        id: r.id,
        day: businessDay(r.receivedAt),
        amount: r.amount,
      })),
      alert: false,
      evaluatedAt: cutoff,
      baseline: '',
    };
  });
  const groups = new Map<string, typeof details>();
  for (const d of details) {
    const group = groups.get(d.customer.id) ?? [];
    const prior = group.filter(
      (p) => !p.review && p.due < d.due && days(d.due, p.due) <= historyDays,
    );
    const kept = prior.filter((p) => p.kept).length;
    d.baseline = kept + '/' + prior.length;
    d.alert =
      !d.carried &&
      d.remaining.gt(0) &&
      days(cutoff, d.due) > graceDays &&
      prior.length >= minHistory &&
      kept * 100 >= prior.length * minPercent;
    group.push(d);
    groups.set(d.customer.id, group);
  }
  return [...groups.values()]
    .map((group) => {
      const plans = group.filter((p) => p.due >= from).reverse();
      const scored = plans.filter((p) => !p.review);
      const planned = scored.reduce((sum, p) => sum.plus(p.planned), zero);
      const timely = scored.reduce((sum, p) => sum.plus(p.timely), zero);
      return {
        customer: group[0].customer,
        plans,
        scored: scored.length,
        kept: scored.filter((p) => p.kept).length,
        review: plans.length - scored.length,
        rate: planned.gt(0) ? timely.mul(100).div(planned).toDecimalPlaces(1).toString() : null,
        alerts: plans.filter((p) => p.alert).length,
      };
    })
    .filter((r) => r.plans.length)
    .sort(
      (a, b) =>
        b.alerts - a.alerts ||
        b.review - a.review ||
        a.customer.name.localeCompare(b.customer.name),
    );
}
