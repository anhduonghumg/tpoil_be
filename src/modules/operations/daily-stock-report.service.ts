import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/infra/prisma/prisma.service';
import { vnDateKey } from 'src/common/utils/date.utils';
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service';
import { ConsignmentLedgerService } from 'src/modules/sales/consignment-ledger.service';

/** Mỗi mặt hàng một số, khóa theo productId. */
export type QtyByProduct = Record<string, number>;

type Ref = { id: string; code: string; name: string };

/** shortName: tên ngắn dễ đọc cho tiêu đề cột (vd "DO 0.05S", "E10 RON95"). */
export type DailyStockProduct = Ref & { uom: string; shortName: string };

/**
 * Một dòng tổng quan theo mặt hàng — câu trả lời chính của báo cáo.
 * Được bán / được xuất là số tại lúc tải nên chỉ có khi xem ngày hôm nay (khác thì null).
 */
export type ProductOverviewRow = {
  productId: string;
  stockQty: number;
  /** Tồn tại kho tách theo mã rút của lô. */
  stockByCode: Record<ReleaseCode, number>;
  consignedQty: number;
  /** Khách gửi tách theo nguồn của dòng đơn lô (không có "chưa rõ mã"). */
  consignedByCode: Record<ReleaseCode, number>;
  remainingQty: number;
  /** Còn lại = tồn − khách gửi, tính riêng từng mã. */
  remainingByCode: Record<ReleaseCode, number>;
  sellableQty: number | null;
  issuableQty: number | null;
  inQty: number;
  outQty: number;
};

export type StockDay = {
  day: string;
  inQty: QtyByProduct;
  outQty: QtyByProduct;
  balance: QtyByProduct;
};

/** Mã rút của lô hàng: TP (thương phẩm), NCC, hoặc NONE khi lô chưa ghi mã. */
export type ReleaseCode = 'TP' | 'NCC' | 'NONE';
export const RELEASE_LABEL: Record<ReleaseCode, string> = {
  TP: 'Mã TP',
  NCC: 'Mã NCC',
  NONE: 'Chưa rõ mã',
};
export const RELEASE_SHEET_SUFFIX: Record<ReleaseCode, string> = {
  TP: 'TP',
  NCC: 'NCC',
  NONE: 'CHUA RO MA',
};

/** Thẻ kho của một NCC × kho × mã rút, mọi mặt hàng, gom theo ngày. */
export type SupplierWarehouseCard = {
  key: string;
  sheetName: string;
  supplier: Ref | null;
  warehouse: Ref;
  releaseCode: ReleaseCode;
  opening: QtyByProduct;
  closing: QtyByProduct;
  days: StockDay[];
};

export type ConsignmentDay = {
  day: string;
  purchased: QtyByProduct;
  withdrawn: QtyByProduct;
  balance: QtyByProduct;
};

/** Hàng gửi của một khách theo một nguồn (mã TP / mã NCC), mọi mặt hàng, gom theo ngày. */
export type CustomerCard = {
  key: string;
  sheetName: string;
  customer: Ref;
  releaseCode: Exclude<ReleaseCode, 'NONE'>;
  opening: QtyByProduct;
  closing: QtyByProduct;
  days: ConsignmentDay[];
};

/** Mỗi khách một dòng trên báo cáo tổng hợp, cộng các mã nguồn theo từng mặt hàng. */
export type CustomerBalance = {
  key: string;
  customer: Ref;
  closing: QtyByProduct;
};

export function groupCustomerBalances(cards: Pick<CustomerCard, 'customer' | 'closing'>[]): CustomerBalance[] {
  const customers = new Map<string, CustomerBalance>();
  for (const card of cards) {
    let row = customers.get(card.customer.id);
    if (!row) {
      row = { key: card.customer.id, customer: card.customer, closing: {} };
      customers.set(card.customer.id, row);
    }
    for (const [productId, qty] of Object.entries(card.closing)) {
      row.closing[productId] = (row.closing[productId] ?? 0) + qty;
    }
  }
  return [...customers.values()]
    .map((row) => ({
      ...row,
      closing: Object.fromEntries(Object.entries(row.closing).map(([id, qty]) => [id, Math.round(qty * 1000) / 1000])),
    }))
    .filter((row) => Object.values(row.closing).some((qty) => Math.abs(qty) >= 0.0005))
    .sort((left, right) =>
      Object.values(right.closing).reduce((total, qty) => total + qty, 0) -
        Object.values(left.closing).reduce((total, qty) => total + qty, 0) ||
      left.customer.code.localeCompare(right.customer.code, 'vi'),
    );
}

export type DailyStockAlert =
  | {
      type: 'NEGATIVE_STOCK';
      supplier: Ref | null;
      warehouse: Ref;
      product: Ref;
      day: string;
      qty: number;
      closingQty: number;
      sheetName: string;
    }
  | {
      type: 'CONSIGNMENT_SHORTAGE';
      product: Ref;
      releaseCode: ReleaseCode;
      stockQty: number;
      consignedQty: number;
      shortageQty: number;
    }
  | {
      type: 'UNCLASSIFIED_RELEASE';
      supplier: Ref | null;
      warehouse: Ref;
      product: Ref;
      qty: number;
      sheetName: string;
    }
  | { type: 'NEGATIVE_CONSIGNMENT'; customer: Ref; product: Ref; qty: number; sheetName: string }
  | { type: 'UNKNOWN_SUPPLIER'; warehouse: Ref; product: Ref; qty: number; sheetName: string };

export type DailyStockReport = {
  dateFrom: string;
  dateTo: string;
  generatedAt: string;
  generatedBy: string | null;
  /** Đến ngày là hôm nay: được bán / được xuất có nghĩa. */
  isToday: boolean;
  products: DailyStockProduct[];
  /** Có lô tồn chưa ghi mã TP/NCC: màn và file mới hiện thêm cột "Chưa rõ mã". */
  hasUnclassified: boolean;
  /** Tổng quan theo mặt hàng: tồn tại kho, khách gửi, còn lại, được bán, được xuất, nhập/xuất trong ngày. */
  overview: ProductOverviewRow[];
  /** I. Tồn tại kho cuối ngày dateTo, theo NCC × kho. */
  stock: { rows: SupplierWarehouseCard[]; total: QtyByProduct };
  /** II. Hàng khách gửi cuối ngày dateTo, theo khách. */
  consignment: { rows: CustomerCard[]; customers: CustomerBalance[]; total: QtyByProduct };
  /** III. Tồn còn lại của mình = I − II. */
  remaining: QtyByProduct;
  alerts: DailyStockAlert[];
};

const MAX_PERIOD_DAYS = 92;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const UNKNOWN_SUPPLIER_ID = 'UNKNOWN';
const CODE_ORDER: Record<ReleaseCode, number> = { TP: 0, NCC: 1, NONE: 2 };

const add = (target: QtyByProduct, productId: string, qty: number) => {
  target[productId] = (target[productId] ?? 0) + qty;
};
const round = (value: number) => Math.round(value * 1000) / 1000;
export const sumOf = (values: QtyByProduct) =>
  Object.values(values).reduce((total, value) => total + value, 0);
const nonZero = (values: QtyByProduct) =>
  Object.values(values).some((value) => Math.abs(value) >= 0.0005);

/**
 * Tên ngắn của mặt hàng để làm tiêu đề cột: "Dầu Điêzen 0.05S Mức 2" → "DO 0.05S",
 * "Xăng E10 RON 95 Mức 3" → "E10 RON95", "Xăng RON 95 Mức 3" → "RON95". Không nhận ra thì dùng mã.
 */
export function productShortName(name: string, code: string) {
  const text = (name ?? '').normalize('NFC');
  if (/điêzen|diesel|^dầu\s*do\b/i.test(text)) {
    const sulfur = /(0[.,]\d+)\s*S\b/i.exec(text);
    return sulfur ? `DO ${sulfur[1].replace(',', '.')}S` : 'DO';
  }
  if (/^xăng/i.test(text)) {
    const ethanol = /\bE\s*(\d+)\b/i.exec(text);
    const ron = /\bRON\s*(\d+)/i.exec(text);
    const parts = [ethanol ? `E${ethanol[1]}` : null, ron ? `RON${ron[1]}` : null].filter(Boolean);
    if (parts.length) return parts.join(' ');
  }
  return code || text;
}

/** Tên sheet Excel: tối đa 31 ký tự, không chứa \ / ? * [ ] : và phải không trùng. */
function sheetNamer() {
  const used = new Set<string>(['TONG HOP', 'CAN CHU Y']);
  return (raw: string) => {
    const base =
      raw
        .replace(/[\\/?*[\]:']/g, '_')
        .trim()
        .slice(0, 31) || 'SHEET';
    let name = base;
    for (let index = 2; used.has(name.toUpperCase()); index += 1) {
      const suffix = `~${index}`;
      name = `${base.slice(0, 31 - suffix.length)}${suffix}`;
    }
    used.add(name.toUpperCase());
    return name;
  };
}

/**
 * Báo cáo tồn kho hằng ngày cho sếp: thay file Excel làm tay (TỔNG HỢP + thẻ kho từng
 * đối tác + hàng khách gửi). Số lượng là lít thực tế, giống thẻ kho.
 *
 * - Tồn tại kho: sổ cái kho (`InventoryLedgerEntry`) của hàng thuộc pháp nhân mình, theo
 *   NCC gốc của lô × kho, mốc ngày nghiệp vụ VN như thẻ kho.
 * - Hàng khách gửi: `ConsignmentLedgerService`, cùng nguồn với Bảng kê hàng gửi.
 * - Trạng thái tồn: `InventoryCoreService.stockStates`, chỉ có nghĩa tại thời điểm tải.
 */
@Injectable()
export class DailyStockReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryCoreService,
    private readonly consignmentLedger: ConsignmentLedgerService,
  ) {}

  private period(dateFrom?: string, dateTo?: string) {
    const today = vnDateKey();
    const to = (dateTo ?? today).slice(0, 10);
    const from = (dateFrom ?? `${to.slice(0, 8)}01`).slice(0, 10);
    if (!DATE_KEY.test(from) || !DATE_KEY.test(to)) {
      throw new BadRequestException({
        code: 'REPORT_DATE_INVALID',
        message: 'Ngày phải có dạng YYYY-MM-DD.',
      });
    }
    if (from > to) {
      throw new BadRequestException({
        code: 'REPORT_PERIOD_INVALID',
        message: 'Từ ngày phải trước hoặc bằng đến ngày.',
      });
    }
    const fromAt = new Date(`${from}T00:00:00+07:00`);
    const toExclusiveAt = new Date(new Date(`${to}T00:00:00+07:00`).getTime() + 86400_000);
    if ((toExclusiveAt.getTime() - fromAt.getTime()) / 86400_000 > MAX_PERIOD_DAYS) {
      throw new BadRequestException({
        code: 'REPORT_PERIOD_TOO_LONG',
        message: `Kỳ báo cáo tối đa ${MAX_PERIOD_DAYS} ngày.`,
      });
    }
    return { from, to, fromAt, toExclusiveAt, isToday: to === today };
  }

  async build(query: {
    dateFrom?: string;
    dateTo?: string;
    userId?: string | null;
  }): Promise<DailyStockReport> {
    const period = this.period(query.dateFrom, query.dateTo);
    const generatedAt = new Date();

    const legalEntities = await this.prisma.legalEntity.findMany({ select: { partyId: true } });
    const ownPartyIds = legalEntities.map((entity) => entity.partyId);
    const ownFilter = ownPartyIds.length
      ? Prisma.sql`e."ownerPartyId" IN (${Prisma.join(ownPartyIds.map((id) => Prisma.sql`${id}::uuid`))})`
      : Prisma.sql`FALSE`;

    type OpeningRow = {
      warehouseId: string;
      productId: string;
      supplierPartyId: string | null;
      releaseCode: 'TP' | 'NCC' | null;
      qty: Prisma.Decimal;
    };
    type DayRow = OpeningRow & { day: string; inQty: Prisma.Decimal; outQty: Prisma.Decimal };
    const [openingRows, dayRows, consignmentEvents, user] = await Promise.all([
      this.prisma.$queryRaw<OpeningRow[]>(Prisma.sql`
                SELECT e."warehouseId", e."productId", l."supplierPartyId", l."releaseCode"::text AS "releaseCode",
                    SUM(e."actualQtyDelta") AS qty
                FROM "InventoryLedgerEntry" e
                JOIN "InventoryLot" l ON l.id = e."inventoryLotId"
                WHERE e."effectiveAt" < ${period.fromAt} AND ${ownFilter}
                GROUP BY e."warehouseId", e."productId", l."supplierPartyId", l."releaseCode"
                HAVING SUM(e."actualQtyDelta") <> 0
            `),
      // Số dương là nhập, số âm là xuất/giảm — cùng quy ước với thẻ kho.
      this.prisma.$queryRaw<DayRow[]>(Prisma.sql`
                SELECT e."warehouseId", e."productId", l."supplierPartyId", l."releaseCode"::text AS "releaseCode",
                    to_char(e."effectiveAt" AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS day,
                    SUM(CASE WHEN e."actualQtyDelta" > 0 THEN e."actualQtyDelta" ELSE 0 END) AS "inQty",
                    SUM(CASE WHEN e."actualQtyDelta" < 0 THEN -e."actualQtyDelta" ELSE 0 END) AS "outQty",
                    SUM(e."actualQtyDelta") AS qty
                FROM "InventoryLedgerEntry" e
                JOIN "InventoryLot" l ON l.id = e."inventoryLotId"
                WHERE e."effectiveAt" >= ${period.fromAt} AND e."effectiveAt" < ${period.toExclusiveAt} AND ${ownFilter}
                GROUP BY 1, 2, 3, 4, 5
                ORDER BY 5
            `),
      this.consignmentLedger.events(),
      query.userId
        ? this.prisma.user.findUnique({
            where: { id: query.userId },
            select: { name: true, username: true },
          })
        : Promise.resolve(null),
    ]);

    const relevantEvents = consignmentEvents.filter((event) => event.day <= period.to);

    const warehouseIds = new Set<string>();
    const supplierIds = new Set<string>();
    const productIds = new Set<string>();
    for (const row of [...openingRows, ...dayRows]) {
      warehouseIds.add(row.warehouseId);
      productIds.add(row.productId);
      if (row.supplierPartyId) supplierIds.add(row.supplierPartyId);
    }
    const customerIds = new Set(relevantEvents.map((event) => event.customerPartyId));
    for (const event of relevantEvents) productIds.add(event.productId);

    const [warehouses, parties, productRows] = await Promise.all([
      this.prisma.warehouse.findMany({
        where: { id: { in: [...warehouseIds] } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.party.findMany({
        where: { id: { in: [...supplierIds, ...customerIds] } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.product.findMany({
        where: { id: { in: [...productIds] } },
        select: { id: true, code: true, name: true, uom: true },
      }),
    ]);
    const warehouseById = new Map(warehouses.map((item) => [item.id, item]));
    const partyById = new Map(
      parties.map((item) => [item.id, { id: item.id, code: item.code ?? '', name: item.name }]),
    );
    const productById = new Map(
      productRows.map((item) => [item.id, { ...item, code: item.code ?? '' }]),
    );
    const nameSheet = sheetNamer();

    // ---------- I. Tồn tại kho: thẻ kho theo NCC × kho ----------
    const cards = new Map<string, SupplierWarehouseCard & { dayMap: Map<string, StockDay> }>();
    const cardOf = (
      warehouseId: string,
      supplierPartyId: string | null,
      rawCode: 'TP' | 'NCC' | null,
    ) => {
      const releaseCode: ReleaseCode = rawCode ?? 'NONE';
      const key = `${supplierPartyId ?? UNKNOWN_SUPPLIER_ID}:${warehouseId}:${releaseCode}`;
      let card = cards.get(key);
      if (!card) {
        const warehouse = warehouseById.get(warehouseId) ?? {
          id: warehouseId,
          code: '?',
          name: 'Kho không xác định',
        };
        const supplier = supplierPartyId ? (partyById.get(supplierPartyId) ?? null) : null;
        card = {
          key,
          sheetName: '',
          supplier,
          warehouse,
          releaseCode,
          opening: {},
          closing: {},
          days: [],
          dayMap: new Map(),
        };
        cards.set(key, card);
      }
      return card;
    };
    for (const row of openingRows)
      add(
        cardOf(row.warehouseId, row.supplierPartyId, row.releaseCode).opening,
        row.productId,
        Number(row.qty),
      );
    for (const row of dayRows) {
      const card = cardOf(row.warehouseId, row.supplierPartyId, row.releaseCode);
      let day = card.dayMap.get(row.day);
      if (!day) {
        day = { day: row.day, inQty: {}, outQty: {}, balance: {} };
        card.dayMap.set(row.day, day);
      }
      add(day.inQty, row.productId, Number(row.inQty));
      add(day.outQty, row.productId, Number(row.outQty));
    }

    const alerts: DailyStockAlert[] = [];
    const stockTotal: QtyByProduct = {};
    const stockByCode: Record<ReleaseCode, QtyByProduct> = { TP: {}, NCC: {}, NONE: {} };
    const stockCards: SupplierWarehouseCard[] = [];
    for (const card of cards.values()) {
      const running: QtyByProduct = { ...card.opening };
      const negativeAt = new Map<string, { day: string; qty: number }>();
      for (const [productId, qty] of Object.entries(running)) {
        if (round(qty) < 0) negativeAt.set(productId, { day: period.from, qty });
      }
      card.days = [...card.dayMap.values()].sort((left, right) =>
        left.day.localeCompare(right.day),
      );
      for (const day of card.days) {
        for (const productId of new Set([...Object.keys(day.inQty), ...Object.keys(day.outQty)])) {
          running[productId] =
            (running[productId] ?? 0) + (day.inQty[productId] ?? 0) - (day.outQty[productId] ?? 0);
        }
        day.balance = Object.fromEntries(
          Object.entries(running).map(([productId, qty]) => [productId, round(qty)]),
        );
        for (const [productId, qty] of Object.entries(running)) {
          if (round(qty) < 0 && !negativeAt.has(productId))
            negativeAt.set(productId, { day: day.day, qty });
        }
      }
      card.closing = Object.fromEntries(
        Object.entries(running).map(([productId, qty]) => [productId, round(qty)]),
      );
      const hasMovement = card.days.length > 0;
      if (!hasMovement && !nonZero(card.closing)) continue;

      card.sheetName = nameSheet(
        `${card.supplier?.code || 'KHONG RO NCC'}-${card.warehouse.code}-${RELEASE_SHEET_SUFFIX[card.releaseCode]}`,
      );
      for (const [productId, qty] of Object.entries(card.closing)) {
        add(stockTotal, productId, qty);
        add(stockByCode[card.releaseCode], productId, qty);
        const product = productById.get(productId);
        if (card.releaseCode === 'NONE' && product && Math.abs(qty) >= 0.0005) {
          alerts.push({
            type: 'UNCLASSIFIED_RELEASE',
            supplier: card.supplier,
            warehouse: card.warehouse,
            product,
            qty,
            sheetName: card.sheetName,
          });
        }
      }
      for (const [productId, at] of negativeAt) {
        const product = productById.get(productId);
        if (!product) continue;
        alerts.push({
          type: 'NEGATIVE_STOCK',
          supplier: card.supplier,
          warehouse: card.warehouse,
          product,
          day: at.day,
          qty: round(at.qty),
          closingQty: card.closing[productId] ?? 0,
          sheetName: card.sheetName,
        });
      }
      if (!card.supplier) {
        for (const [productId, qty] of Object.entries(card.closing)) {
          const product = productById.get(productId);
          if (product && Math.abs(qty) >= 0.0005) {
            alerts.push({
              type: 'UNKNOWN_SUPPLIER',
              warehouse: card.warehouse,
              product,
              qty,
              sheetName: card.sheetName,
            });
          }
        }
      }
      const { dayMap: _dayMap, ...plain } = card;
      stockCards.push(plain);
    }
    stockCards.sort(
      (left, right) =>
        (left.supplier?.code ?? '~').localeCompare(right.supplier?.code ?? '~', 'vi') ||
        left.warehouse.code.localeCompare(right.warehouse.code, 'vi') ||
        CODE_ORDER[left.releaseCode] - CODE_ORDER[right.releaseCode],
    );

    // ---------- II. Hàng khách gửi theo khách ----------
    const customerCards = new Map<string, CustomerCard & { dayMap: Map<string, ConsignmentDay> }>();
    for (const event of relevantEvents) {
      const cardKey = `${event.customerPartyId}:${event.supplySource}`;
      let card = customerCards.get(cardKey);
      if (!card) {
        const customer = partyById.get(event.customerPartyId) ?? {
          id: event.customerPartyId,
          code: '?',
          name: 'Khách không xác định',
        };
        card = {
          key: cardKey,
          sheetName: '',
          customer,
          releaseCode: event.supplySource,
          opening: {},
          closing: {},
          days: [],
          dayMap: new Map(),
        };
        customerCards.set(cardKey, card);
      }
      if (event.day < period.from) {
        add(card.opening, event.productId, event.side === 'PURCHASED' ? event.qty : -event.qty);
        continue;
      }
      let day = card.dayMap.get(event.day);
      if (!day) {
        day = { day: event.day, purchased: {}, withdrawn: {}, balance: {} };
        card.dayMap.set(event.day, day);
      }
      add(event.side === 'PURCHASED' ? day.purchased : day.withdrawn, event.productId, event.qty);
    }
    const consignmentTotal: QtyByProduct = {};
    const consignmentByCode: Record<ReleaseCode, QtyByProduct> = { TP: {}, NCC: {}, NONE: {} };
    const consignmentCards: CustomerCard[] = [];
    for (const card of customerCards.values()) {
      const running: QtyByProduct = { ...card.opening };
      card.days = [...card.dayMap.values()].sort((left, right) =>
        left.day.localeCompare(right.day),
      );
      for (const day of card.days) {
        for (const productId of new Set([
          ...Object.keys(day.purchased),
          ...Object.keys(day.withdrawn),
        ])) {
          running[productId] =
            (running[productId] ?? 0) +
            (day.purchased[productId] ?? 0) -
            (day.withdrawn[productId] ?? 0);
        }
        day.balance = Object.fromEntries(
          Object.entries(running).map(([productId, qty]) => [productId, round(qty)]),
        );
      }
      card.closing = Object.fromEntries(
        Object.entries(running).map(([productId, qty]) => [productId, round(qty)]),
      );
      // Khách đã rút hết từ trước kỳ và không phát sinh gì: không cần một sheet trống.
      if (!card.days.length && !nonZero(card.closing)) continue;
      card.sheetName = nameSheet(
        `KH-${card.customer.code || card.customer.name}-${RELEASE_SHEET_SUFFIX[card.releaseCode]}`,
      );
      for (const [productId, qty] of Object.entries(card.closing)) {
        add(consignmentTotal, productId, qty);
        add(consignmentByCode[card.releaseCode], productId, qty);
        const product = productById.get(productId);
        if (product && round(qty) < 0) {
          alerts.push({
            type: 'NEGATIVE_CONSIGNMENT',
            customer: card.customer,
            product,
            qty,
            sheetName: card.sheetName,
          });
        }
      }
      const { dayMap: _dayMap, ...plain } = card;
      consignmentCards.push(plain);
    }
    consignmentCards.sort(
      (left, right) =>
        left.customer.code.localeCompare(right.customer.code, 'vi') ||
        CODE_ORDER[left.releaseCode] - CODE_ORDER[right.releaseCode],
    );

    // ---------- III. Tồn còn lại ----------
    const remaining: QtyByProduct = {};
    for (const productId of new Set([
      ...Object.keys(stockTotal),
      ...Object.keys(consignmentTotal),
    ])) {
      remaining[productId] = round(
        (stockTotal[productId] ?? 0) - (consignmentTotal[productId] ?? 0),
      );
      const product = productById.get(productId);
      if (!product) continue;
      // Khách mua hàng mã nào thì phải trả bằng hàng mã đó: thiếu hàng xét riêng từng mã.
      for (const code of ['TP', 'NCC'] as const) {
        const stockQty = round(stockByCode[code][productId] ?? 0);
        const consignedQty = round(consignmentByCode[code][productId] ?? 0);
        if (consignedQty > 0 && consignedQty > stockQty) {
          alerts.push({
            type: 'CONSIGNMENT_SHORTAGE',
            product,
            releaseCode: code,
            stockQty,
            consignedQty,
            shortageQty: round(consignedQty - stockQty),
          });
        }
      }
    }

    // ---------- Được bán / được xuất: chỉ có nghĩa tại lúc tải ----------
    const sellable: QtyByProduct = {};
    const issuable: QtyByProduct = {};
    if (period.isToday) {
      const stateMap = await this.inventory.stockStates(this.prisma, {
        ownerPartyIds: ownPartyIds,
      });
      for (const [key, state] of stateMap.entries()) {
        const productId = key.split(':')[1];
        add(sellable, productId, Number(state.sellableQty));
        add(issuable, productId, Number(state.issuableQty));
      }
    }

    // ---------- Phát sinh trong ngày dateTo ----------
    const dayIn: QtyByProduct = {};
    const dayOut: QtyByProduct = {};
    for (const row of dayRows) {
      if (row.day !== period.to) continue;
      add(dayIn, row.productId, Number(row.inQty));
      add(dayOut, row.productId, Number(row.outQty));
    }

    // Chỉ giữ mặt hàng có số; dầu trước, xăng sau, cùng nhóm theo mã.
    const usedProductIds = new Set<string>();
    const collect = (values: QtyByProduct) => {
      for (const [productId, qty] of Object.entries(values))
        if (Math.abs(qty) >= 0.0005) usedProductIds.add(productId);
    };
    for (const values of [stockTotal, consignmentTotal, sellable, issuable, dayIn, dayOut])
      collect(values);
    for (const card of stockCards) {
      for (const day of card.days) {
        collect(day.inQty);
        collect(day.outQty);
      }
    }
    for (const card of consignmentCards) {
      for (const day of card.days) {
        collect(day.purchased);
        collect(day.withdrawn);
      }
    }
    const missingProductIds = [...usedProductIds].filter((id) => !productById.has(id));
    if (missingProductIds.length) {
      const extra = await this.prisma.product.findMany({
        where: { id: { in: missingProductIds } },
        select: { id: true, code: true, name: true, uom: true },
      });
      for (const product of extra)
        productById.set(product.id, { ...product, code: product.code ?? '' });
    }
    const group = (name: string) => (/^dầu/i.test(name.trim()) ? 0 : 1);
    const products = [...usedProductIds]
      .map((id) => productById.get(id))
      .filter((product): product is NonNullable<typeof product> => Boolean(product))
      .sort(
        (left, right) =>
          group(left.name) - group(right.name) || left.code.localeCompare(right.code, 'vi'),
      )
      .map((product) => ({ ...product, shortName: productShortName(product.name, product.code) }));

    const value = (values: QtyByProduct, productId: string) => round(values[productId] ?? 0);
    const byCode = (
      source: Record<ReleaseCode, QtyByProduct>,
      productId: string,
    ): Record<ReleaseCode, number> => ({
      TP: value(source.TP, productId),
      NCC: value(source.NCC, productId),
      NONE: value(source.NONE, productId),
    });
    const overview: ProductOverviewRow[] = products.map((product) => {
      const stock = byCode(stockByCode, product.id);
      const consigned = byCode(consignmentByCode, product.id);
      return {
        productId: product.id,
        stockQty: value(stockTotal, product.id),
        stockByCode: stock,
        consignedQty: value(consignmentTotal, product.id),
        consignedByCode: consigned,
        remainingQty: round(value(stockTotal, product.id) - value(consignmentTotal, product.id)),
        remainingByCode: {
          TP: round(stock.TP - consigned.TP),
          NCC: round(stock.NCC - consigned.NCC),
          NONE: stock.NONE,
        },
        sellableQty: period.isToday ? value(sellable, product.id) : null,
        issuableQty: period.isToday ? value(issuable, product.id) : null,
        inQty: value(dayIn, product.id),
        outQty: value(dayOut, product.id),
      };
    });

    return {
      dateFrom: period.from,
      dateTo: period.to,
      generatedAt: generatedAt.toISOString(),
      generatedBy: user ? (user.name ?? user.username) : null,
      isToday: period.isToday,
      products,
      hasUnclassified: overview.some((row) => Math.abs(row.stockByCode.NONE) >= 0.0005),
      overview,
      stock: { rows: stockCards, total: stockTotal },
      consignment: { rows: consignmentCards, customers: groupCustomerBalances(consignmentCards), total: consignmentTotal },
      remaining,
      alerts,
    };
  }

  /** Chỉ gửi số dư và chi tiết nguồn; bỏ lịch sử phát sinh từng ngày của các thẻ. */
  summarize(report: DailyStockReport) {
    return {
      ...report,
      stock: {
        ...report.stock,
        rows: report.stock.rows.map(({ days: _days, ...row }) => ({
          ...row,
          dayCount: _days.length,
        })),
      },
      consignment: {
        ...report.consignment,
        rows: report.consignment.rows.map(({ days: _days, ...row }) => ({
          ...row,
          dayCount: _days.length,
        })),
      },
    };
  }
}
