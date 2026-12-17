import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { auditLine, auditMoney, recordAudit } from 'src/audit/audit-record';
import {
  BankTxnDirection,
  BankTxnMatchStatus,
  BankTxnReconciliationStatus,
  GeneralPaymentRequestStatus,
  PaymentFundingSource,
  Prisma,
  PaymentPlanLineStatus,
  PurchaseBizType,
  PurchaseOrderType,
  TermBankInstructionStatus,
  TermPaymentBatchFileType,
  TermPaymentBatchItemStatus,
  TermPaymentBatchStatus,
  TermPaymentRequestStatus,
} from '@prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { BankingService } from './banking.service';
import { plainText } from './bank-counterparty-recognizer.service';
import { txnDateRange } from './txn-date-range';
import {
  extractOrderMentions,
  orderMatchesMention,
  orderMentioned,
  orderPrefixes,
} from './order-code';
import { CommercialPaymentReconciliationService } from './commercial-payment-reconciliation.service';
import { GeneralPaymentRequestsService } from './general-payment-requests.service';
import { TermPaymentBatchesService } from './term-payment-batches.service';
import { PAYABLE_REQUEST_STATUSES } from '../purchases/commercial-payments/payment-request-status';

/*
 * Khớp tiền ra trên sao kê với hồ sơ chi — một bộ máy cho mọi nguồn.
 *
 * "Hồ sơ chi" (target) là thứ một dòng tiền ra có thể trả cho:
 *   CP:<paymentId>              lần chi Mua TM đã ghi nhận, còn phần chưa khớp sao kê
 *   CL:<requestId>:<lineId|->   đợt Mua TM đã duyệt chưa ai ghi nhận chi → ghi nhận luôn từ sao kê
 *   TI:<itemId>                 dòng bảng kê TERM đã gửi ngân hàng
 *   TR:<requestId>:<lineId|->   đề nghị TERM chưa vào bảng kê (ngân hàng chi trước) → tự lập bảng kê rồi khớp
 *   GP:<paymentId>              lần chi hồ sơ chi khác đã ghi nhận
 *   GR:<requestId>              hồ sơ chi khác đã duyệt chưa ghi nhận chi → ghi nhận luôn từ sao kê
 *
 * Căn cứ nhận ra, từ chắc nhất: mã đơn / số hồ sơ trong nội dung; STK người nhận trùng tài khoản
 * nhận của đợt; cùng số tiền và gần ngày dự kiến. Sao kê là bằng chứng chi tiền, nên khớp một đợt
 * chưa ghi nhận chi sẽ ghi nhận chi luôn (ngày và số tiền lấy từ sao kê).
 */

export type TargetType = 'CP' | 'CL' | 'TI' | 'TR' | 'GP' | 'GR';
export type OutgoingTarget = {
  key: string;
  type: TargetType;
  source: 'TM_LOT' | 'TM_RETAIL' | 'TERM' | 'GENERAL';
  title: string;
  subtitle: string;
  orderNo: string | null;
  requestNo: string;
  partyCode: string | null;
  partyName: string;
  lineNo: number | null;
  remaining: number;
  /** Tài khoản công ty phải chi; null = chi từ tài khoản nào cũng được. */
  sourceAccountId: string | null;
  beneficiaryAccountNos: string[];
  dueDate: Date | null;
  /** Đã ghi nhận chi (CP/GP/TI): đối chiếu ngày chi chứ không phải ngày dự kiến. */
  recorded: boolean;
  hasUnc?: boolean;
};
/** feeDiff: dòng sao kê lớn hơn hồ sơ một khoản nhỏ — gần như chắc là phí chuyển tiền trừ chung vào lệnh. */
export type Suggestion = OutgoingTarget & {
  confidence: 'HIGH' | 'MEDIUM';
  exact: boolean;
  feeDiff?: number;
  reasons: string[];
};
export type OutgoingGroup = 'sure' | 'review' | 'unknown' | 'internal';

type PendingTxn = {
  id: string;
  bankAccountId: string;
  txnDate: Date;
  amount: number;
  remaining: number;
  matched: number;
  description: string;
  counterpartyName: string | null;
  counterpartyAcc: string | null;
  externalRef: string | null;
  importId: string | null;
  reconciliationStatus: BankTxnReconciliationStatus;
  bankAccount: { id: string; bankCode: string; accountNo: string };
};

const n = (value: Prisma.Decimal.Value | null | undefined) =>
  value === null || value === undefined ? 0 : Number(value);
const digits = (value?: string | null) => String(value ?? '').replace(/\D/g, '');
const compact = (value?: string | null) => plainText(value).replace(/[^A-Z0-9]/g, '');
const DAY = 86_400_000;
const PENDING_STATUSES: BankTxnReconciliationStatus[] = [
  BankTxnReconciliationStatus.PENDING,
  BankTxnReconciliationStatus.SUGGESTED,
  BankTxnReconciliationStatus.PARTIALLY_ALLOCATED,
];
const TYPE_RANK: Record<TargetType, number> = { CP: 0, GP: 0, TI: 1, CL: 2, TR: 2, GR: 2 };
/** Phí chuyển tiền ngân hàng trừ chung vào lệnh (11.000, 22.000, 33.000… liên ngân hàng cao hơn). */
export const FEE_TOLERANCE = 200_000;
const fmtMoney = (value: number) => Math.round(value).toLocaleString('vi-VN');

@Injectable()
export class OutgoingMatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly banking: BankingService,
    private readonly commercial: CommercialPaymentReconciliationService,
    private readonly general: GeneralPaymentRequestsService,
    private readonly term: TermPaymentBatchesService,
  ) {}

  /* ------------------------------------------------------------------ hàng đợi */

  /** Tiền ra chưa khớp xong, chia nhóm Chắc chắn / Cần xem / Không tìm thấy / Nội bộ·phí. */
  async queue(query: { bankAccountId?: string; keyword?: string; importId?: string; fromDate?: string; toDate?: string }) {
    const txns = await this.pendingTransactions(query);
    const [targets, recognitions] = await Promise.all([
      this.openTargets(),
      this.banking.recognizeTransactions(txns.map((t) => t.id)),
    ]);
    const recognitionById = new Map(recognitions.map((item) => [item.id, item]));

    const rows = txns.map((txn) => {
      const recognition = recognitionById.get(txn.id);
      const suggestions = this.suggest(txn, targets, recognition?.payerAccount ?? null);
      const internal = recognition?.kind === 'INTERNAL' || recognition?.kind === 'BANK_FEE';
      return {
        ...txn,
        recognition: recognition
          ? {
              kind: recognition.kind,
              reason: recognition.reason,
              party: recognition.party ?? null,
              payerAccount: recognition.payerAccount,
              pairedTransaction: recognition.pairedTransaction,
              undeclaredCompanyAccount: recognition.undeclaredCompanyAccount ?? null,
            }
          : null,
        suggestions,
        group: (internal && !suggestions.some((s) => s.confidence === 'HIGH')
          ? 'internal'
          : suggestions.length
            ? 'review'
            : 'unknown') as OutgoingGroup,
        hint: null as string | null,
      };
    });

    // Dòng không tìm thấy hồ sơ mà nội dung có mã đơn / số hồ sơ: nói rõ chứng từ đó đang kẹt ở đâu.
    const hints = await this.unknownHints(
      rows
        .filter((row) => row.group === 'unknown')
        .map((row) => ({ id: row.id, text: `${row.description} ${row.counterpartyName ?? ''}` })),
    );
    for (const row of rows) row.hint = hints.get(row.id) ?? null;

    // "Chắc chắn": gợi ý đầu là HIGH + đúng số tiền, không có gợi ý chắc chắn thứ hai, và mỗi hồ sơ
    // chỉ được nhận cho một dòng sao kê (hai lệnh cùng số tiền cho cùng một đợt → phải xem).
    // Lệch đúng một khoản phí nhỏ (có căn cứ mã đơn / STK) cũng là chắc chắn: khớp kèm tách phí.
    const certain = (s?: Suggestion) =>
      Boolean(s && s.confidence === 'HIGH' && (s.exact || s.feeDiff));
    const claimed = new Map<string, number>();
    for (const row of rows) {
      const top = row.suggestions[0];
      if (row.group === 'review' && certain(top))
        claimed.set(top.key, (claimed.get(top.key) ?? 0) + 1);
    }
    for (const row of rows) {
      const [top, second] = row.suggestions;
      if (row.group !== 'review' || !certain(top)) continue;
      if (!certain(second) && claimed.get(top.key) === 1) row.group = 'sure';
    }

    const counts: Record<OutgoingGroup, number> = { sure: 0, review: 0, unknown: 0, internal: 0 };
    for (const row of rows) counts[row.group] += 1;
    const sums: Record<OutgoingGroup, number> = { sure: 0, review: 0, unknown: 0, internal: 0 };
    for (const row of rows) sums[row.group] += row.remaining;
    return { rows, counts, sums, truncated: txns.length >= 1500 };
  }

  /** Tiền ra đã xử lý (đã khớp đủ hoặc đã bỏ qua), kèm hồ sơ đã khớp để đảo khi nhầm. */
  async done(query: {
    bankAccountId?: string;
    keyword?: string;
    importId?: string;
    fromDate?: string;
    toDate?: string;
    page?: number;
    pageSize?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 30));
    const where: Prisma.BankTransactionWhereInput = {
      direction: BankTxnDirection.OUT,
      reconciliationStatus: {
        in: [BankTxnReconciliationStatus.ALLOCATED, BankTxnReconciliationStatus.IGNORED],
      },
      ...this.filterWhere(query),
    };
    const [total, rows] = await Promise.all([
      this.prisma.bankTransaction.count({ where }),
      this.prisma.bankTransaction.findMany({
        where,
        orderBy: [{ txnDate: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          bankAccountId: true,
          txnDate: true,
          amount: true,
          description: true,
          counterpartyName: true,
          counterpartyAcc: true,
          externalRef: true,
          importId: true,
          reconciliationStatus: true,
          ignoredReason: true,
          bankAccount: { select: { id: true, bankCode: true, accountNo: true } },
        },
      }),
    ]);
    const links = await this.linksOf(rows.map((row) => row.id));
    return {
      total,
      page,
      pageSize,
      rows: rows.map((row) => ({ ...row, amount: n(row.amount), links: links.get(row.id) ?? [] })),
    };
  }

  /** Hồ sơ để khớp cho một dòng sao kê: gợi ý + tìm theo từ khóa trong các hồ sơ cùng tài khoản. */
  async targetsFor(transactionId: string, keyword?: string) {
    const [txn] = await this.pendingTransactions({ ids: [transactionId] });
    if (!txn) throw new NotFoundException('BANK_TRANSACTION_NOT_FOUND');
    const [targets, [recognition]] = await Promise.all([
      this.openTargets(),
      this.banking.recognizeTransactions([txn.id]),
    ]);
    const suggestions = this.suggest(txn, targets, recognition?.payerAccount ?? null);
    const word = compact(keyword);
    const suggested = new Set(suggestions.map((s) => s.key));
    const others = targets
      .filter((target) => !suggested.has(target.key) && this.accountOk(target, txn))
      .filter(
        (target) =>
          !word ||
          compact(
            `${target.orderNo ?? ''} ${target.requestNo} ${target.partyCode ?? ''} ${target.partyName}`,
          ).includes(word),
      )
      .sort((a, b) => Math.abs(a.remaining - txn.remaining) - Math.abs(b.remaining - txn.remaining))
      .slice(0, 50);
    return {
      transaction: { ...txn, recognition: recognition ?? null },
      suggestions,
      others,
      links: (await this.linksOf([txn.id])).get(txn.id) ?? [],
    };
  }

  /** Ngược lại: từ một hồ sơ chi (màn Chi tiền) tìm dòng tiền ra trên sao kê. */
  async transactionsFor(keys: string[]) {
    const wanted = new Set(keys);
    const targets = (await this.openTargets()).filter((target) => wanted.has(target.key));
    if (!targets.length) return { targets: [], suggested: [], others: [] };
    const accountIds = [
      ...new Set(targets.map((target) => target.sourceAccountId).filter(Boolean)),
    ] as string[];
    const txns = await this.pendingTransactions({
      bankAccountIds:
        accountIds.length && targets.every((t) => t.sourceAccountId) ? accountIds : undefined,
    });
    const recognitions = await this.banking.recognizeTransactions(txns.map((t) => t.id));
    const payerById = new Map(recognitions.map((item) => [item.id, item.payerAccount]));
    const suggested: (PendingTxn & { suggestion: Suggestion })[] = [];
    const others: PendingTxn[] = [];
    const total = targets.reduce((sum, target) => sum + target.remaining, 0);
    for (const txn of txns) {
      const hit = this.suggest(txn, targets, payerById.get(txn.id) ?? null)[0];
      if (hit) suggested.push({ ...txn, suggestion: hit });
      else if (targets.some((target) => this.accountOk(target, txn))) others.push(txn);
    }
    suggested.sort(
      (a, b) =>
        Number(b.suggestion.confidence === 'HIGH') - Number(a.suggestion.confidence === 'HIGH') ||
        Number(b.suggestion.exact) - Number(a.suggestion.exact),
    );
    others.sort(
      (a, b) =>
        Math.abs(a.remaining - total) - Math.abs(b.remaining - total) ||
        b.txnDate.getTime() - a.txnDate.getTime(),
    );
    return { targets, suggested: suggested.slice(0, 30), others: others.slice(0, 50) };
  }

  /* ------------------------------------------------------------------ khớp / đảo */

  /** Khớp một dòng tiền ra với một hay nhiều hồ sơ chi; tổng số tiền không vượt phần còn lại của dòng. */
  async match(
    transactionId: string,
    input: { targets: { key: string; amountVnd?: number }[]; feeVnd?: number; note?: string },
    actorId?: string | null,
  ) {
    const fee = Math.round(Number(input.feeVnd ?? 0) * 100) / 100;
    if (!input.targets?.length && !(fee > 0))
      throw new BadRequestException({
        code: 'MATCH_TARGET_REQUIRED',
        message: 'Chọn ít nhất một hồ sơ chi.',
      });
    const [txn] = await this.pendingTransactions({ ids: [transactionId] });
    if (!txn)
      throw new BadRequestException({
        code: 'BANK_TRANSACTION_NOT_PENDING',
        message: 'Dòng sao kê đã khớp xong hoặc đã bỏ qua.',
      });
    const open = new Map((await this.openTargets()).map((target) => [target.key, target]));
    const plan = input.targets.map((item) => {
      const target = open.get(item.key);
      if (!target)
        throw new BadRequestException({
          code: 'MATCH_TARGET_NOT_OPEN',
          message: 'Hồ sơ chi đã được khớp hoặc không còn chờ chi. Tải lại để xem.',
        });
      if (!this.accountOk(target, txn)) {
        throw new BadRequestException({
          code: 'MATCH_ACCOUNT_MISMATCH',
          message: `${target.title} chi từ tài khoản khác với tài khoản của dòng sao kê.`,
        });
      }
      const amount =
        Math.round(
          Math.min(item.amountVnd ?? Math.min(target.remaining, txn.remaining), target.remaining) *
            100,
        ) / 100;
      if (!(amount > 0))
        throw new BadRequestException({
          code: 'MATCH_AMOUNT_INVALID',
          message: 'Số tiền khớp phải lớn hơn 0.',
        });
      return { target, amount };
    });
    const total = plan.reduce((sum, item) => sum + item.amount, 0);
    if (total + fee > txn.remaining + 0.5) {
      throw new BadRequestException({
        code: 'MATCH_AMOUNT_EXCEEDS',
        message: 'Tổng số tiền khớp (kể cả phí) vượt phần còn lại của dòng sao kê.',
      });
    }
    if (fee > FEE_TOLERANCE) {
      throw new BadRequestException({
        code: 'FEE_TOO_LARGE',
        message: `Phí ngân hàng tối đa ${fmtMoney(FEE_TOLERANCE)} đ một dòng; phần lớn hơn phải khớp với hồ sơ chi.`,
      });
    }

    const done: string[] = [];
    for (const { target, amount } of plan) {
      try {
        await this.apply(txn.id, target, amount, input.note, actorId);
        done.push(target.key);
      } catch (error: any) {
        const message = error?.response?.message || error?.message || 'Lỗi không xác định';
        throw new BadRequestException({
          code: 'MATCH_PARTIAL_FAILED',
          message: done.length
            ? `Đã khớp ${done.length}/${plan.length} hồ sơ; ${target.title}: ${message}`
            : `${target.title}: ${message}`,
        });
      }
    }
    if (fee > 0)
      await this.addAdjustment(
        txn.id,
        fee,
        input.note?.trim() || 'Phí chuyển tiền ngân hàng',
        actorId,
      );
    return { matched: done, feeVnd: fee };
  }

  /** Ghi phần của dòng sao kê là phí ngân hàng (không thuộc hồ sơ chi nào), rồi cập nhật trạng thái dòng. */
  private async addAdjustment(
    transactionId: string,
    amount: number,
    reason: string,
    actorId?: string | null,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'bank:' + transactionId}))`;
      const txn = await tx.bankTransaction.findUnique({
        where: { id: transactionId },
        select: { amount: true, direction: true },
      });
      if (!txn || txn.direction !== BankTxnDirection.OUT)
        throw new NotFoundException('BANK_TRANSACTION_NOT_FOUND');
      const matched = await this.commercial.matchedAmountOf(tx, transactionId);
      const remaining = new Prisma.Decimal(txn.amount).minus(matched);
      if (new Prisma.Decimal(amount).greaterThan(remaining.plus(0.5))) {
        throw new BadRequestException({
          code: 'FEE_EXCEEDS_REMAINING',
          message: 'Phí vượt phần còn lại của dòng sao kê.',
        });
      }
      const adjustment = await tx.bankTransactionAdjustment.create({
        data: {
          bankTransactionId: transactionId,
          kind: 'BANK_FEE',
          amountVnd: new Prisma.Decimal(amount),
          reason,
          createdById: actorId ?? null,
        },
      });
      await this.refreshStatus(tx, transactionId, actorId);
      await recordAudit(tx, {
        entityType: 'BANK_TXN',
        action: 'BANK_FEE_SPLIT',
        entityId: transactionId,
        actorId,
        summary: auditLine(`Phí ${auditMoney(amount)}`, reason && `Lý do: ${reason}`),
        detail: { adjustmentId: adjustment.id, amountVnd: String(amount), reason },
        request: { method: 'POST', path: `/banking/transactions/${transactionId}/outgoing-match` },
      });
      return adjustment;
    });
  }

  /** Trạng thái dòng sao kê tính lại từ tổng phần đã xử lý (hồ sơ chi + phí). */
  private async refreshStatus(
    tx: Prisma.TransactionClient,
    transactionId: string,
    actorId?: string | null,
  ) {
    const txn = await tx.bankTransaction.findUnique({
      where: { id: transactionId },
      select: { amount: true },
    });
    if (!txn) return;
    const matched = await this.commercial.matchedAmountOf(tx, transactionId);
    const full = matched.plus(0.5).greaterThanOrEqualTo(txn.amount);
    await tx.bankTransaction.update({
      where: { id: transactionId },
      data: matched.isZero()
        ? {
            matchStatus: BankTxnMatchStatus.UNMATCHED,
            reconciliationStatus: BankTxnReconciliationStatus.PENDING,
            isConfirmed: false,
            confirmedAt: null,
            confirmedBy: null,
          }
        : {
            matchStatus: full
              ? BankTxnMatchStatus.MANUAL_MATCHED
              : BankTxnMatchStatus.PARTIAL_MATCHED,
            reconciliationStatus: full
              ? BankTxnReconciliationStatus.ALLOCATED
              : BankTxnReconciliationStatus.PARTIALLY_ALLOCATED,
            isConfirmed: true,
            confirmedAt: new Date(),
            confirmedBy: actorId ?? null,
          },
    });
  }

  /** Khớp hàng loạt các dòng "Chắc chắn"; tính lại ở máy chủ để không khớp theo dữ liệu cũ. */
  async autoMatch(transactionIds: string[], actorId?: string | null) {
    const wanted = new Set(transactionIds);
    const { rows } = await this.queue({});
    const matched: string[] = [];
    const failed: { id: string; message: string }[] = [];
    for (const row of rows) {
      if (!wanted.has(row.id)) continue;
      if (row.group !== 'sure') {
        failed.push({ id: row.id, message: 'Không còn ở nhóm chắc chắn' });
        continue;
      }
      try {
        const top = row.suggestions[0];
        await this.apply(row.id, top, Math.min(top.remaining, row.remaining), undefined, actorId);
        if (top.feeDiff)
          await this.addAdjustment(
            row.id,
            top.feeDiff,
            'Phí chuyển tiền ngân hàng (khớp hàng loạt)',
            actorId,
          );
        matched.push(row.id);
      } catch (error: any) {
        failed.push({
          id: row.id,
          message: error?.response?.message || error?.message || 'Lỗi không xác định',
        });
      }
    }
    return { matched, failed };
  }

  /** Hồ sơ đang khớp với một dòng sao kê. */
  async links(transactionId: string) {
    return (await this.linksOf([transactionId])).get(transactionId) ?? [];
  }

  /** Đảo mọi khớp của một dòng sao kê. Lần chi đã ghi nhận vẫn giữ (về "đã chi, chờ khớp"). */
  async unmatch(transactionId: string, reason: string, actorId?: string | null) {
    const text = reason?.trim();
    if (!text || text.length < 3)
      throw new BadRequestException({ code: 'REASON_REQUIRED', message: 'Nhập lý do đảo khớp.' });
    const links = await this.links(transactionId);
    if (!links.length)
      throw new BadRequestException({
        code: 'NOTHING_TO_UNMATCH',
        message: 'Dòng sao kê chưa khớp hồ sơ chi nào.',
      });
    if (links.some((link) => link.kind === 'PAYABLE')) {
      throw new BadRequestException({
        code: 'PAYABLE_ALLOCATION_LINKED',
        message: 'Dòng này đang trừ công nợ NCC trực tiếp; gỡ ở màn công nợ NCC.',
      });
    }
    // Gỡ phần phí trước, để các bước đảo hồ sơ phía sau tính lại trạng thái dòng cho đúng.
    const fees = links.filter((link) => link.kind === 'FEE');
    if (fees.length) {
      await this.prisma.bankTransactionAdjustment.updateMany({
        where: { id: { in: fees.map((link) => link.id) }, reversedAt: null },
        data: { reversedAt: new Date(), reversedById: actorId ?? null, reversalReason: text },
      });
    }
    for (const link of links) {
      if (link.kind === 'COMMERCIAL') await this.commercial.reverse(link.id, text, actorId);
      else if (link.kind === 'GENERAL')
        await this.general.reverseReconciliation(link.id, { reason: text } as any, actorId);
      else if (link.kind === 'TERM' && link.batchId)
        await this.term.unmatchItem(link.batchId, link.id, actorId);
    }
    await this.prisma.$transaction((tx) => this.refreshStatus(tx, transactionId, actorId));
    return { reversed: links.length };
  }

  /* ------------------------------------------------------------------ nội bộ */

  /**
   * Vì sao một dòng nhắc mã đơn / số hồ sơ mà không có hồ sơ chi để khớp: thường là đề nghị chưa
   * được duyệt, TERM đã duyệt nhưng chưa lập bảng kê, hoặc đã chi xong từ trước.
   */
  private async unknownHints(rows: { id: string; text: string }[]) {
    const result = new Map<string, string>();
    if (!rows.length) return result;
    const mentionsOf = (text: string) => extractOrderMentions(plainText(text));
    const requestNosOf = (text: string) =>
      [...plainText(text).matchAll(/\bDNC-?\s?(\d{6})-?\s?(\d{5})\b/g)].map(
        (match) => `DNC-${match[1]}-${match[2]}`,
      );
    const prefixes = orderPrefixes(rows.flatMap((row) => mentionsOf(row.text))).slice(0, 100);
    const requestNos = [...new Set(rows.flatMap((row) => requestNosOf(row.text)))].slice(0, 100);
    const [orders, generals] = await Promise.all([
      // Không có mã đơn thì truy vấn rỗng (id in []), giữ nguyên kiểu kết quả.
      this.prisma.purchaseOrder.findMany({
        where: prefixes.length
          ? { OR: prefixes.map((prefix) => ({ orderNo: { startsWith: prefix } })) }
          : { id: { in: [] } },
        select: {
          orderNo: true,
          bizType: true,
          termPaymentRequests: {
            where: { status: { not: TermPaymentRequestStatus.CANCELLED } },
            select: {
              status: true,
              batchItems: {
                where: {
                  status: {
                    notIn: [
                      TermPaymentBatchItemStatus.CANCELLED,
                      TermPaymentBatchItemStatus.FAILED,
                    ],
                  },
                },
                select: { id: true },
              },
            },
          },
        },
      }),
      requestNos.length
        ? this.prisma.generalPaymentRequest.findMany({
            where: { requestNo: { in: requestNos } },
            select: { requestNo: true, status: true },
          })
        : Promise.resolve([] as { requestNo: string; status: string }[]),
    ]);
    const STAGE: Record<string, string> = {
      DRAFT: 'đề nghị còn nháp bên mua hàng',
      BANK_RETURNED: 'đề nghị đã trả lại mua hàng',
      PAID: 'đề nghị đã chi và khớp đủ',
      PENDING_APPROVAL: 'hồ sơ đang chờ GĐ duyệt',
      REJECTED: 'hồ sơ đã bị từ chối',
      CANCELLED: 'hồ sơ đã hủy',
    };
    for (const row of rows) {
      const order = mentionsOf(row.text)
        .map((mention) => orders.find((item) => orderMatchesMention(item.orderNo, mention)))
        .find(Boolean);
      if (order) {
        const statuses = order.termPaymentRequests.map((request) => request.status as string);
        const reason = !statuses.length
          ? 'chưa có đề nghị thanh toán'
          : (STAGE[
                statuses.find((status) => STAGE[status] && status !== 'PAID') ?? statuses[0]
              ] ?? 'không còn đợt nào chờ chi từ tài khoản này');
        result.set(row.id, `Đơn ${order.orderNo}: ${reason}`);
        continue;
      }
      const general = requestNosOf(row.text)
        .map((no) => generals.find((item) => item.requestNo === no))
        .find(Boolean);
      if (general)
        result.set(row.id, `${general.requestNo}: ${STAGE[general.status] ?? 'không còn chờ chi'}`);
    }
    return result;
  }

  private async apply(
    transactionId: string,
    target: OutgoingTarget,
    amount: number,
    note: string | undefined,
    actorId?: string | null,
  ) {
    const [prefix, a, b] = target.key.split(':');
    switch (prefix as TargetType) {
      case 'CP':
        return this.commercial.reconcile(
          transactionId,
          { paymentId: a, amountVnd: amount, note },
          actorId,
        );
      case 'CL':
        return this.commercial.recordFromStatement(
          transactionId,
          { paymentRequestId: a, planLineId: b === '-' ? undefined : b, amountVnd: amount, note },
          actorId,
        );
      case 'TI': {
        const item = await this.prisma.termPaymentBatchItem.findUnique({
          where: { id: a },
          select: { batchId: true },
        });
        if (!item) throw new NotFoundException('TERM_PAYMENT_BATCH_ITEM_NOT_FOUND');
        await this.term.matchItem(item.batchId, a, {
          bankTransactionId: transactionId,
          paidAmountVnd: amount,
          note,
        } as any);
        return this.term.confirmItemPaid(item.batchId, a);
      }
      case 'TR':
        return this.applyTermRequest(transactionId, a, b, amount, note);
      case 'GP':
        if (Math.abs(amount - target.remaining) >= 0.5) {
          throw new BadRequestException({
            code: 'GENERAL_PAYMENT_PARTIAL',
            message: 'Lần chi khác phải khớp trọn số tiền đã ghi nhận.',
          });
        }
        return this.general.reconcile(transactionId, { paymentId: a, note } as any, actorId);
      case 'GR':
        return this.general.recordFromStatement(a, transactionId, amount, note, actorId);
    }
  }

  /**
   * Ngân hàng đã chi đề nghị TERM mà chưa lập bảng kê (sao kê có trước): tự lập bảng kê từ đợt được chọn
   * (hoặc mọi đợt còn chờ / cả đề nghị), chi từ tài khoản của dòng sao kê, đánh dấu đã gửi, rồi khớp dòng
   * sao kê lần lượt vào các dòng bảng kê.
   */
  private async applyTermRequest(transactionId: string, requestId: string, lineKey: string | undefined, amount: number, note: string | undefined) {
    const txn = await this.prisma.bankTransaction.findUnique({ where: { id: transactionId }, select: { bankAccountId: true, txnDate: true } });
    if (!txn) throw new NotFoundException('BANK_TRANSACTION_NOT_FOUND');
    const request = await this.prisma.purchaseTermPaymentRequest.findUnique({
      where: { id: requestId },
      select: {
        requestNo: true,
        plan: {
          select: {
            lines: {
              where: {
                status: { not: PaymentPlanLineStatus.PAID },
                batchItems: { none: { status: { notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED] } } },
              },
              orderBy: [{ sortOrder: 'asc' }, { plannedDate: 'asc' }],
              select: { id: true },
            },
          },
        },
      },
    });
    if (!request) throw new NotFoundException('PAYMENT_REQUEST_NOT_FOUND');
    const openLines = request.plan?.lines.map((line) => line.id) ?? [];
    const planLineIds = lineKey && lineKey !== '-' ? [lineKey] : openLines;
    const batch = await this.term.createBatch({
      ...(planLineIds.length ? { planLineIds } : { paymentRequestIds: [requestId] }),
      bankAccountId: txn.bankAccountId,
      batchDate: txn.txnDate.toISOString().slice(0, 10),
      note: `Tự lập khi khớp sao kê ${request.requestNo}`,
    } as any);
    await this.term.markSent(batch.id);
    let left = amount;
    for (const item of batch.items) {
      if (left <= 0.5) break;
      const portion = Math.min(left, n(item.amountVnd));
      await this.term.matchItem(batch.id, item.id, { bankTransactionId: transactionId, paidAmountVnd: portion, note } as any);
      await this.term.confirmItemPaid(batch.id, item.id);
      left -= portion;
    }
  }

  private accountOk(target: OutgoingTarget, txn: { bankAccountId: string }) {
    return !target.sourceAccountId || target.sourceAccountId === txn.bankAccountId;
  }

  private suggest(
    txn: PendingTxn,
    targets: OutgoingTarget[],
    payerAccount: string | null,
  ): Suggestion[] {
    const text = plainText(`${txn.description} ${txn.counterpartyName ?? ''}`);
    const textCompact = text.replace(/[^A-Z0-9]/g, '');
    const mentions = extractOrderMentions(text);
    const recipient = digits(payerAccount || txn.counterpartyAcc);
    const result: Suggestion[] = [];
    for (const target of targets) {
      if (!this.accountOk(target, txn)) continue;
      const reasons: string[] = [];
      const orderHit = Boolean(target.orderNo && orderMentioned(target.orderNo, mentions));
      const requestHit =
        !orderHit &&
        target.requestNo.length >= 6 &&
        textCompact.includes(compact(target.requestNo));
      const accountHit = recipient.length >= 6 && target.beneficiaryAccountNos.includes(recipient);
      const diff = txn.remaining - target.remaining;
      const exact = Math.abs(diff) < 0.5;
      // Dòng sao kê lớn hơn hồ sơ một khoản nhỏ: ngân hàng trừ phí chung vào lệnh.
      const feeDiff =
        !exact && diff > 0.5 && diff <= FEE_TOLERANCE ? Math.round(diff * 100) / 100 : undefined;
      const days = target.dueDate
        ? Math.abs(target.dueDate.getTime() - txn.txnDate.getTime()) / DAY
        : Infinity;
      if (orderHit) reasons.push(`Mã đơn ${target.orderNo}`);
      if (requestHit) reasons.push(`Số hồ sơ ${target.requestNo}`);
      if (accountHit) reasons.push(`STK nhận ${recipient}`);
      let confidence: Suggestion['confidence'] | null = null;
      if (orderHit || requestHit || accountHit) confidence = exact || feeDiff ? 'HIGH' : 'MEDIUM';
      else if (exact && days <= (target.recorded ? 5 : 10)) confidence = 'MEDIUM';
      if (!confidence) continue;
      if (exact) reasons.push('Đúng số tiền');
      else if (feeDiff) reasons.push(`Lệch ${fmtMoney(feeDiff)} — phí NH`);
      else if (!reasons.length) reasons.push('Cùng số tiền');
      if (target.type === 'TI' && target.hasUnc === false) reasons.push('Bảng kê chưa có UNC');
      result.push({ ...target, confidence, exact, ...(feeDiff ? { feeDiff } : {}), reasons });
    }
    return result
      .sort((x, y) => {
        const tx = x.dueDate ? Math.abs(x.dueDate.getTime() - txn.txnDate.getTime()) : Infinity;
        const ty = y.dueDate ? Math.abs(y.dueDate.getTime() - txn.txnDate.getTime()) : Infinity;
        return (
          Number(y.confidence === 'HIGH') - Number(x.confidence === 'HIGH') ||
          Number(y.exact) - Number(x.exact) ||
          Number(Boolean(y.feeDiff)) - Number(Boolean(x.feeDiff)) ||
          TYPE_RANK[x.type] - TYPE_RANK[y.type] ||
          tx - ty
        );
      })
      .slice(0, 8);
  }

  private filterWhere(query: {
    bankAccountId?: string;
    keyword?: string;
    importId?: string;
    fromDate?: string;
    toDate?: string;
  }): Prisma.BankTransactionWhereInput {
    const keyword = query.keyword?.trim();
    return {
      ...txnDateRange(query.fromDate, query.toDate),
      ...(query.bankAccountId ? { bankAccountId: query.bankAccountId } : {}),
      ...(query.importId ? { importId: query.importId } : {}),
      ...(keyword
        ? {
            OR: [
              { description: { contains: keyword, mode: 'insensitive' } },
              { counterpartyName: { contains: keyword, mode: 'insensitive' } },
              { counterpartyAcc: { contains: keyword } },
              { externalRef: { contains: keyword, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
  }

  /** Dòng tiền ra còn phần chưa khớp, kèm số đã khớp tính trên mọi loại hồ sơ. */
  private async pendingTransactions(query: {
    bankAccountId?: string;
    bankAccountIds?: string[];
    keyword?: string;
    importId?: string;
    fromDate?: string;
    toDate?: string;
    ids?: string[];
  }): Promise<PendingTxn[]> {
    const rows = await this.prisma.bankTransaction.findMany({
      where: {
        direction: BankTxnDirection.OUT,
        reconciliationStatus: { in: PENDING_STATUSES },
        ...(query.ids ? { id: { in: query.ids } } : {}),
        ...(query.bankAccountIds ? { bankAccountId: { in: query.bankAccountIds } } : {}),
        ...this.filterWhere(query),
      },
      orderBy: [{ txnDate: 'desc' }, { createdAt: 'desc' }],
      take: 1500,
      select: {
        id: true,
        bankAccountId: true,
        txnDate: true,
        amount: true,
        description: true,
        counterpartyName: true,
        counterpartyAcc: true,
        externalRef: true,
        importId: true,
        reconciliationStatus: true,
        bankAccount: { select: { id: true, bankCode: true, accountNo: true } },
      },
    });
    const matched = await this.matchedAmounts(rows.map((row) => row.id));
    return rows
      .map((row) => {
        const done = matched.get(row.id) ?? 0;
        return {
          ...row,
          amount: n(row.amount),
          matched: done,
          remaining: Math.max(n(row.amount) - done, 0),
        };
      })
      .filter((row) => row.remaining > 0.5);
  }

  private async matchedAmounts(ids: string[]) {
    const result = new Map<string, number>();
    if (!ids.length) return result;
    const add = (id: string | null, value: Prisma.Decimal.Value | null) => {
      if (id) result.set(id, (result.get(id) ?? 0) + n(value));
    };
    const [commercial, general, term, payable, adjustments] = await Promise.all([
      this.prisma.commercialPaymentReconciliation.groupBy({
        by: ['bankTransactionId'],
        where: { bankTransactionId: { in: ids }, reversedAt: null },
        _sum: { amountVnd: true },
      }),
      this.prisma.generalPaymentReconciliation.findMany({
        where: { bankTransactionId: { in: ids }, reversedAt: null },
        select: { bankTransactionId: true, payment: { select: { amountVnd: true } } },
      }),
      this.prisma.purchaseTermBankInstruction.groupBy({
        by: ['bankTransactionId'],
        where: {
          bankTransactionId: { in: ids },
          status: { not: TermBankInstructionStatus.CANCELLED },
        },
        _sum: { amountVnd: true },
      }),
      this.prisma.payableAllocation.groupBy({
        by: ['bankTransactionId'],
        where: { bankTransactionId: { in: ids }, status: 'ACTIVE' },
        _sum: { amountInBankCurrency: true },
      }),
      this.prisma.bankTransactionAdjustment.groupBy({
        by: ['bankTransactionId'],
        where: { bankTransactionId: { in: ids }, reversedAt: null },
        _sum: { amountVnd: true },
      }),
    ]);
    commercial.forEach((row) => add(row.bankTransactionId, row._sum.amountVnd));
    general.forEach((row) => add(row.bankTransactionId, row.payment.amountVnd));
    term.forEach((row) => add(row.bankTransactionId, row._sum.amountVnd));
    payable.forEach((row) => add(row.bankTransactionId, row._sum.amountInBankCurrency));
    adjustments.forEach((row) => add(row.bankTransactionId, row._sum.amountVnd));
    return result;
  }

  private async linksOf(ids: string[]) {
    type Link = {
      kind: 'COMMERCIAL' | 'GENERAL' | 'TERM' | 'PAYABLE' | 'FEE';
      id: string;
      batchId?: string;
      title: string;
      subtitle: string;
      amount: number;
    };
    const result = new Map<string, Link[]>();
    if (!ids.length) return result;
    const push = (txnId: string | null, link: Link) => {
      if (!txnId) return;
      result.set(txnId, [...(result.get(txnId) ?? []), link]);
    };
    const [commercial, general, termItems, payable, fees] = await Promise.all([
      this.prisma.commercialPaymentReconciliation.findMany({
        where: { bankTransactionId: { in: ids }, reversedAt: null },
        select: {
          id: true,
          bankTransactionId: true,
          amountVnd: true,
          payment: {
            select: {
              paymentRequest: {
                select: {
                  requestNo: true,
                  purchaseOrder: {
                    select: { orderNo: true, supplier: { select: { code: true } } },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.generalPaymentReconciliation.findMany({
        where: { bankTransactionId: { in: ids }, reversedAt: null },
        select: {
          id: true,
          bankTransactionId: true,
          payment: {
            select: {
              amountVnd: true,
              paymentRequest: { select: { requestNo: true, beneficiaryName: true } },
            },
          },
        },
      }),
      this.prisma.purchaseTermBankInstruction.findMany({
        where: {
          bankTransactionId: { in: ids },
          status: { not: TermBankInstructionStatus.CANCELLED },
          batchItemId: { not: null },
        },
        select: {
          bankTransactionId: true,
          amountVnd: true,
          batchItem: {
            select: {
              id: true,
              batchId: true,
              batch: { select: { batchNo: true } },
              purchaseOrder: { select: { orderNo: true, supplier: { select: { code: true } } } },
            },
          },
        },
      }),
      this.prisma.payableAllocation.findMany({
        where: { bankTransactionId: { in: ids }, status: 'ACTIVE' },
        select: { id: true, bankTransactionId: true, amountInBankCurrency: true },
      }),
      this.prisma.bankTransactionAdjustment.findMany({
        where: { bankTransactionId: { in: ids }, reversedAt: null },
        select: { id: true, bankTransactionId: true, amountVnd: true, reason: true },
      }),
    ]);
    for (const row of commercial) {
      const request = row.payment.paymentRequest;
      push(row.bankTransactionId, {
        kind: 'COMMERCIAL',
        id: row.id,
        title: request.purchaseOrder.orderNo,
        subtitle: `${request.requestNo} · ${request.purchaseOrder.supplier?.code ?? ''}`,
        amount: n(row.amountVnd),
      });
    }
    for (const row of general) {
      push(row.bankTransactionId, {
        kind: 'GENERAL',
        id: row.id,
        title: row.payment.paymentRequest.requestNo,
        subtitle: row.payment.paymentRequest.beneficiaryName,
        amount: n(row.payment.amountVnd),
      });
    }
    // Một dòng bảng kê có thể có nhiều lệnh với cùng dòng sao kê: gộp theo dòng bảng kê.
    const termByKey = new Map<string, Link & { txnId: string }>();
    for (const row of termItems) {
      const item = row.batchItem!;
      const key = `${row.bankTransactionId}:${item.id}`;
      const current = termByKey.get(key);
      if (current) current.amount += n(row.amountVnd);
      else
        termByKey.set(key, {
          txnId: row.bankTransactionId!,
          kind: 'TERM',
          id: item.id,
          batchId: item.batchId,
          title: item.purchaseOrder.orderNo,
          subtitle: `Bảng kê ${item.batch.batchNo} · ${item.purchaseOrder.supplier?.code ?? ''}`,
          amount: n(row.amountVnd),
        });
    }
    for (const { txnId, ...link } of termByKey.values()) push(txnId, link);
    for (const row of fees)
      push(row.bankTransactionId, {
        kind: 'FEE',
        id: row.id,
        title: 'Phí NH',
        subtitle: row.reason ?? 'Phí chuyển tiền',
        amount: n(row.amountVnd),
      });
    for (const row of payable)
      push(row.bankTransactionId, {
        kind: 'PAYABLE',
        id: row.id,
        title: 'Công nợ NCC',
        subtitle: 'Trừ trực tiếp công nợ',
        amount: n(row.amountInBankCurrency),
      });
    return result;
  }

  /** Mọi hồ sơ chi còn chờ khớp sao kê, của mọi nguồn. */
  private async openTargets(): Promise<OutgoingTarget[]> {
    // Kế hoạch thanh toán chỉ để biết: đề nghị còn chờ chi là đích khớp, có kế hoạch / đã duyệt hay chưa.
    const payable: TermPaymentRequestStatus[] = PAYABLE_REQUEST_STATUSES;
    const [commercial, termItems, generalRequests, termRequests] = await Promise.all([
      this.prisma.purchaseTermPaymentRequest.findMany({
        where: {
          purchaseOrder: { bizType: PurchaseBizType.COMMERCIAL },
          status: { in: [...payable, TermPaymentRequestStatus.PAID] },
        },
        select: {
          id: true,
          requestNo: true,
          status: true,
          amountVnd: true,
          paymentDeadline: true,
          supplierName: true,
          beneficiaryAccountNo: true,
          purchaseOrder: {
            select: {
              orderNo: true,
              orderType: true,
              supplier: {
                select: {
                  code: true,
                  name: true,
                  bankAccounts: { where: { isActive: true }, select: { accountNo: true } },
                },
              },
            },
          },
          payments: {
            select: {
              id: true,
              amountVnd: true,
              paidAt: true,
              planLineId: true,
              fundingSource: true,
              sourceBankAccountId: true,
              reconciliations: { where: { reversedAt: null }, select: { amountVnd: true } },
            },
          },
          plan: {
            select: {
              lines: {
                orderBy: [{ sortOrder: 'asc' }, { plannedDate: 'asc' }],
                select: {
                  id: true,
                  amountVnd: true,
                  plannedDate: true,
                  bankAccountId: true,
                  beneficiaryAccountNo: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.termPaymentBatchItem.findMany({
        where: {
          status: {
            in: [
              TermPaymentBatchItemStatus.PENDING,
              TermPaymentBatchItemStatus.SENT,
              TermPaymentBatchItemStatus.PARTIALLY_PAID,
            ],
          },
          batch: { status: { not: TermPaymentBatchStatus.CANCELLED } },
        },
        select: {
          id: true,
          amountVnd: true,
          beneficiaryBankAccount: true,
          supplierName: true,
          planLineId: true,
          batch: {
            select: {
              batchNo: true,
              batchDate: true,
              bankAccountId: true,
              files: {
                where: { fileType: TermPaymentBatchFileType.UNC },
                select: { id: true },
                take: 1,
              },
            },
          },
          paymentRequest: { select: { requestNo: true } },
          purchaseOrder: {
            select: {
              orderNo: true,
              supplier: {
                select: {
                  code: true,
                  name: true,
                  bankAccounts: { where: { isActive: true }, select: { accountNo: true } },
                },
              },
            },
          },
          planLine: { select: { plannedDate: true, sortOrder: true } },
          bankInstructions: {
            where: {
              status: { not: TermBankInstructionStatus.CANCELLED },
              bankTransactionId: { not: null },
            },
            select: { amountVnd: true },
          },
        },
      }),
      this.prisma.generalPaymentRequest.findMany({
        where: {
          status: {
            in: [
              GeneralPaymentRequestStatus.APPROVED,
              GeneralPaymentRequestStatus.BANK_VERIFIED,
              GeneralPaymentRequestStatus.PARTIALLY_PAID,
              GeneralPaymentRequestStatus.PAID,
            ],
          },
        },
        select: {
          id: true,
          requestNo: true,
          status: true,
          amountVnd: true,
          paymentDeadline: true,
          beneficiaryName: true,
          beneficiaryAccountNo: true,
          payments: {
            select: {
              id: true,
              amountVnd: true,
              paidAt: true,
              fundingSource: true,
              sourceBankAccountId: true,
              reconciliations: { where: { reversedAt: null }, select: { id: true } },
            },
          },
        },
      }),
      this.prisma.purchaseTermPaymentRequest.findMany({
        where: { purchaseOrder: { bizType: PurchaseBizType.TERM }, status: { in: payable } },
        select: {
          id: true,
          requestNo: true,
          amountVnd: true,
          paymentDeadline: true,
          supplierName: true,
          beneficiaryAccountNo: true,
          purchaseOrder: {
            select: {
              orderNo: true,
              supplier: { select: { code: true, name: true, bankAccounts: { where: { isActive: true }, select: { accountNo: true } } } },
            },
          },
          batchItems: {
            where: { status: { notIn: [TermPaymentBatchItemStatus.CANCELLED, TermPaymentBatchItemStatus.FAILED] } },
            select: { planLineId: true, amountVnd: true },
          },
          plan: {
            select: {
              lines: {
                orderBy: [{ sortOrder: 'asc' }, { plannedDate: 'asc' }],
                select: { id: true, amountVnd: true, plannedDate: true, status: true, beneficiaryAccountNo: true },
              },
            },
          },
        },
      }),
    ]);

    const targets: OutgoingTarget[] = [];
    for (const request of commercial) {
      const order = request.purchaseOrder;
      const source = order.orderType === PurchaseOrderType.LOT ? 'TM_LOT' : 'TM_RETAIL';
      const supplierAccounts = order.supplier.bankAccounts
        .map((account) => digits(account.accountNo))
        .filter(Boolean);
      const lines = request.plan?.lines ?? [];
      const base = {
        source: source as OutgoingTarget['source'],
        orderNo: order.orderNo,
        requestNo: request.requestNo,
        partyCode: order.supplier.code,
        partyName: order.supplier.name || request.supplierName,
      };
      const lineNoOf = (lineId: string | null) =>
        lineId ? lines.findIndex((line) => line.id === lineId) + 1 || null : null;
      for (const payment of request.payments) {
        if (payment.fundingSource !== PaymentFundingSource.OWN_BANK) continue;
        const open =
          n(payment.amountVnd) -
          payment.reconciliations.reduce((sum, row) => sum + n(row.amountVnd), 0);
        if (open <= 0.5) continue;
        const line = lines.find((item) => item.id === payment.planLineId);
        const lineNo = lineNoOf(payment.planLineId);
        targets.push({
          ...base,
          key: `CP:${payment.id}`,
          type: 'CP',
          title: order.orderNo,
          subtitle: `Đã ghi nhận chi ${fmtDate(payment.paidAt)}${lineNo ? ` · đợt ${lineNo}/${lines.length}` : ''} · ${request.requestNo}`,
          lineNo,
          remaining: open,
          sourceAccountId: payment.sourceBankAccountId,
          beneficiaryAccountNos: uniq([
            digits(line?.beneficiaryAccountNo),
            digits(request.beneficiaryAccountNo),
            ...supplierAccounts,
          ]),
          dueDate: payment.paidAt,
          recorded: true,
        });
      }
      if (!payable.includes(request.status)) continue;
      const paidOf = (lineId: string | null) =>
        request.payments
          .filter((payment) => (lineId ? payment.planLineId === lineId : true))
          .reduce((sum, payment) => sum + n(payment.amountVnd), 0);
      const openLineCount = lines.filter((line) => n(line.amountVnd) - paidOf(line.id) > 0.5).length;
      const segments = lines.length
        ? [
            ...lines.map((line) => ({
              lineId: line.id as string | null,
              amount: n(line.amountVnd),
              date: line.plannedDate as Date | null,
              // Tài khoản trong kế hoạch chỉ là dự kiến: chi từ tài khoản khác vẫn khớp được.
              accountId: null as string | null,
              beneficiary: line.beneficiaryAccountNo,
            })),
            // Kế hoạch chia nhiều đợt nhưng ngân hàng chi một lần: khớp cả phần còn lại của đề nghị.
            ...(openLineCount > 1
              ? [{ lineId: null as string | null, amount: n(request.amountVnd), date: request.paymentDeadline, accountId: null as string | null, beneficiary: request.beneficiaryAccountNo }]
              : []),
          ]
        : [
            {
              lineId: null,
              amount: n(request.amountVnd),
              date: request.paymentDeadline,
              accountId: null,
              beneficiary: request.beneficiaryAccountNo,
            },
          ];
      for (const segment of segments) {
        const remaining = segment.amount - paidOf(segment.lineId);
        if (remaining <= 0.5) continue;
        const lineNo = lineNoOf(segment.lineId);
        targets.push({
          ...base,
          key: `CL:${request.id}:${segment.lineId ?? '-'}`,
          type: 'CL',
          title: order.orderNo,
          subtitle: `${lineNo ? `Đợt ${lineNo}/${lines.length} · ` : lines.length ? 'Cả đề nghị · ' : ''}chưa ghi nhận chi · ${request.requestNo}`,
          lineNo,
          remaining,
          sourceAccountId: segment.accountId,
          beneficiaryAccountNos: uniq([
            digits(segment.beneficiary),
            digits(request.beneficiaryAccountNo),
            ...supplierAccounts,
          ]),
          dueDate: segment.date,
          recorded: false,
        });
      }
    }
    for (const item of termItems) {
      const matched = item.bankInstructions.reduce((sum, row) => sum + n(row.amountVnd), 0);
      const remaining = n(item.amountVnd) - matched;
      if (remaining <= 0.5) continue;
      targets.push({
        key: `TI:${item.id}`,
        type: 'TI',
        source: 'TERM',
        title: item.purchaseOrder.orderNo,
        subtitle: `Bảng kê ${item.batch.batchNo}${item.batch.files.length ? '' : ' · chưa có UNC'} · ${item.paymentRequest.requestNo}`,
        orderNo: item.purchaseOrder.orderNo,
        requestNo: item.paymentRequest.requestNo,
        partyCode: item.purchaseOrder.supplier.code,
        partyName: item.purchaseOrder.supplier.name || item.supplierName,
        lineNo: item.planLine ? item.planLine.sortOrder + 1 : null,
        remaining,
        sourceAccountId: item.batch.bankAccountId,
        beneficiaryAccountNos: uniq([
          digits(item.beneficiaryBankAccount),
          ...item.purchaseOrder.supplier.bankAccounts.map((account) => digits(account.accountNo)),
        ]),
        dueDate: item.batch.batchDate ?? item.planLine?.plannedDate ?? null,
        recorded: true,
        hasUnc: item.batch.files.length > 0,
      });
    }
    for (const request of termRequests) {
      const order = request.purchaseOrder;
      const supplierAccounts = order.supplier.bankAccounts.map((account) => digits(account.accountNo)).filter(Boolean);
      const activeItems = request.batchItems;
      const lines = request.plan?.lines ?? [];
      const base = {
        type: 'TR' as const,
        source: 'TERM' as const,
        title: order.orderNo,
        orderNo: order.orderNo,
        requestNo: request.requestNo,
        partyCode: order.supplier.code,
        partyName: order.supplier.name || request.supplierName,
        sourceAccountId: null,
        recorded: false,
      };
      const openLines = lines.filter((line) => line.status !== PaymentPlanLineStatus.PAID && !activeItems.some((item) => item.planLineId === line.id));
      openLines.forEach((line) => {
        targets.push({
          ...base,
          key: `TR:${request.id}:${line.id}`,
          subtitle: `Đợt ${lines.indexOf(line) + 1}/${lines.length} · chưa lập bảng kê · ${request.requestNo}`,
          lineNo: lines.indexOf(line) + 1,
          remaining: n(line.amountVnd),
          beneficiaryAccountNos: uniq([digits(line.beneficiaryAccountNo), digits(request.beneficiaryAccountNo), ...supplierAccounts]),
          dueDate: line.plannedDate,
        });
      });
      // Cả đề nghị: chưa có kế hoạch, hoặc kế hoạch còn nhiều đợt chờ mà ngân hàng chi một lần.
      const wholeRemaining = lines.length
        ? openLines.reduce((sum, line) => sum + n(line.amountVnd), 0)
        : n(request.amountVnd) - activeItems.reduce((sum, item) => sum + n(item.amountVnd), 0);
      if ((lines.length ? openLines.length > 1 : !activeItems.length) && wholeRemaining > 0.5) {
        targets.push({
          ...base,
          key: `TR:${request.id}:-`,
          subtitle: `${lines.length ? 'Các đợt còn chờ' : 'Cả đề nghị'} · chưa lập bảng kê · ${request.requestNo}`,
          lineNo: null,
          remaining: wholeRemaining,
          beneficiaryAccountNos: uniq([digits(request.beneficiaryAccountNo), ...supplierAccounts]),
          dueDate: request.paymentDeadline,
        });
      }
    }
    for (const request of generalRequests) {
      const base = {
        source: 'GENERAL' as const,
        orderNo: null,
        requestNo: request.requestNo,
        partyCode: null,
        partyName: request.beneficiaryName,
        lineNo: null,
        beneficiaryAccountNos: uniq([digits(request.beneficiaryAccountNo)]),
      };
      for (const payment of request.payments) {
        if (
          payment.fundingSource !== PaymentFundingSource.OWN_BANK ||
          payment.reconciliations.length
        )
          continue;
        targets.push({
          ...base,
          key: `GP:${payment.id}`,
          type: 'GP',
          title: request.requestNo,
          subtitle: `Chi khác · đã ghi nhận chi ${fmtDate(payment.paidAt)} · ${request.beneficiaryName}`,
          remaining: n(payment.amountVnd),
          sourceAccountId: payment.sourceBankAccountId,
          dueDate: payment.paidAt,
          recorded: true,
        });
      }
      if (request.status === GeneralPaymentRequestStatus.PAID) continue;
      const remaining =
        n(request.amountVnd) -
        request.payments.reduce((sum, payment) => sum + n(payment.amountVnd), 0);
      if (remaining <= 0.5) continue;
      targets.push({
        ...base,
        key: `GR:${request.id}`,
        type: 'GR',
        title: request.requestNo,
        subtitle: `Chi khác · chưa ghi nhận chi · ${request.beneficiaryName}`,
        remaining,
        sourceAccountId: null,
        dueDate: request.paymentDeadline,
        recorded: false,
      });
    }
    return targets;
  }
}

const uniq = (values: string[]) => [...new Set(values.filter((value) => value.length >= 6))];
const fmtDate = (value: Date) =>
  `${String(value.getDate()).padStart(2, '0')}/${String(value.getMonth() + 1).padStart(2, '0')}`;
