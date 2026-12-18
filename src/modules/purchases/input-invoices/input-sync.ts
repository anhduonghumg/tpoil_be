import { BadRequestException, ConflictException, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { Prisma, type InputInvoiceConnection } from '@prisma/client'
import type { Worker } from 'bullmq'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { RedisSerialExecutor } from 'src/infra/queue/redis-serial-executor'
import { MisaInput, checkDates, invoiceDay, isoDay, moneyReader, validId, tax, type Direction, type Row } from './misa-input'
import { normalizeOut, rematch } from 'src/modules/sales/output-invoices/output-match'

const queue = 'misa-input-sync'
const active = ['QUEUED', 'RUNNING']
const message = (e: unknown) =>
    e instanceof BadRequestException ? e.message : 'Không thể hoàn tất đồng bộ. Kiểm tra dịch vụ và dữ liệu đầu vào.'
export function normalize(c: InputInvoiceConnection, r: Row) {
    if ((r.OrgId && r.OrgId !== c.org) || (r.SubscriberId && r.SubscriberId !== c.subscriber))
        throw new BadRequestException('Dữ liệu khác tổ chức MISA đã chọn.')
    const externalId = validId(r.InvoiceId ?? r.Id)
    const issued = invoiceDay(r)
    const { currency, money } = moneyReader(r)
    const seller = String(r.SellerName ?? ''),
        sellerTax = String(r.SellerTaxCode ?? ''),
        buyerTax = String(r.BuyerTaxCode ?? ''),
        invoiceNo = String(r.InvoiceNo ?? ''),
        series = String(r.Series ?? ''),
        template = String(r.TemplateNo ?? '')
    const items = Array.isArray(r.Items) ? r.Items : []
    const search = [
        seller,
        sellerTax,
        invoiceNo,
        series,
        r.LicensePlate,
        r.NumberAgreement,
        ...items.flatMap((i) => [String(i.ItemName ?? ''), String(i.TransportLicensePlate ?? '')]),
    ].join(' ')
    const status = r.IsDeleted
        ? 'DELETED'
        : tax(buyerTax) !== tax(c.taxCode)
          ? 'BUYER'
          : [2, 4].includes(Number(r.SellerRiskStatus)) || Number(r.CheckingResult?.Status) === 2
            ? 'RISK'
            : r.IsInvoiceAdjust ||
                r.IsAdjusted ||
                r.IsRelativeInvoice ||
                r.IsCheckedInvoiceReplace ||
                r.InfoChangeInvoice ||
                [2, 3, 4, 5, 6].includes(Number(r.StatusInvoice))
              ? 'CHANGE'
              : 'OTHER'
    return {
        connectionId: c.id,
        externalId,
        issued: new Date(issued),
        seller,
        sellerTax,
        buyerTax,
        invoiceNo,
        series,
        template,
        currency,
        net: money('TotalAmountWithoutVat'),
        vat: money('TotalVATAmount', true),
        total: money('TotalAmount'),
        status,
        hasXml: r.IsHasXml === true,
        hasPdf: r.IsHasPdf === true,
        search,
        payload: r as Prisma.InputJsonObject,
    }
}

@Injectable()
export class InputSync {
    constructor(
        private db: PrismaService,
        private queues: QueueFactory,
        private misa: MisaInput,
        private serial: RedisSerialExecutor,
    ) {}
    async enqueue(id: string, actor: string | null, range?: { from: string; to: string }, direction: Direction = 'IN') {
        const c = await this.db.inputInvoiceConnection.findUniqueOrThrow({ where: { id } })
        if (!c.active) throw new BadRequestException('Cấu hình này chưa được kích hoạt.')
        if (!actor && (!c.automatic || c.environment !== 'PRODUCTION')) return
        const last = direction === 'OUT' ? c.lastOutSync : c.lastSync
        const fromDate = range?.from ?? (last ? isoDay(new Date(last.getTime() - 86400000)) : c.fromDate)
        const toDate = range?.to ?? isoDay()
        checkDates(fromDate, toDate)
        const data = { connectionId: id, direction, actor, fromDate, toDate, byDate: !!range || !last }
        const run = await this.db.inputInvoiceRun.create({ data }).catch((e) => {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
                throw new ConflictException(direction === 'OUT' ? 'Hóa đơn đầu ra đang đồng bộ.' : 'Tổ chức này đang đồng bộ.')
            throw e
        })
        try {
            await this.queues
                .getQueue(queue)
                .add('sync', { id: run.id }, { jobId: run.id, attempts: 1, removeOnComplete: 100, removeOnFail: 100 })
        } catch {
            await this.db.inputInvoiceRun.update({ where: { id: run.id }, data: { state: 'FAILED', error: 'Không thể đưa vào hàng đợi.' } })
            throw new BadRequestException('Không thể đưa vào hàng đợi.')
        }
        return run
    }
    async process(id: string) {
        const run = await this.db.inputInvoiceRun.findUniqueOrThrow({ where: { id } })
        const out = run.direction === 'OUT'
        return this.serial.run('input-run:' + run.connectionId, 0, async () => {
            const claimed = await this.db.inputInvoiceRun.updateMany({ where: { id, state: { in: active } }, data: { state: 'RUNNING' } })
            if (!claimed.count) return
            const c = await this.db.inputInvoiceConnection.findUniqueOrThrow({
                where: { id: run.connectionId },
                include: { entity: { include: { party: true } } },
            })
            try {
                if (!c.active) throw new BadRequestException('Môi trường đã chuyển. Hãy tải lại.')
                if (!run.actor && (!c.automatic || c.environment !== 'PRODUCTION')) throw new BadRequestException('Đã tắt đồng bộ tự động.')
                if (c.environment === 'PRODUCTION' && c.entity.party.taxCode?.trim() && tax(c.entity.party.taxCode) !== tax(c.taxCode))
                    throw new BadRequestException('MST pháp nhân đã thay đổi. Cần kết nối lại.')
                let skip = 0
                let expected: number | null = null
                const seen = new Set<string>()
                for (;;) {
                    const { rows, total } = await this.misa.page(c, {
                        Skip: skip,
                        Take: 100,
                        From: run.fromDate,
                        To: run.toDate,
                        IsFilterInvDate: run.byDate,
                    }, out ? 'OUT' : 'IN')
                    if (total !== null && ((expected !== null && expected !== total) || skip + rows.length > total))
                        throw new BadRequestException('Số lượng hóa đơn thay đổi trong khi đồng bộ. Hãy chạy lại.')
                    expected = total
                    if (!rows.length && total !== null && skip < total)
                        throw new BadRequestException('MISA trả thiếu trang. Hãy đồng bộ lại.')
                    const writes = rows.map((r) => {
                        if (out) {
                            const data = normalizeOut(c, r)
                            if (seen.has(data.externalId)) throw new BadRequestException('Danh sách bị lặp. Hãy đồng bộ lại.')
                            seen.add(data.externalId)
                            return this.db.outputInvoice.upsert({
                                where: { connectionId_externalId: { connectionId: c.id, externalId: data.externalId } },
                                create: data,
                                update: data,
                            })
                        }
                        const data = normalize(c, r)
                        if (seen.has(data.externalId)) throw new BadRequestException('Danh sách bị lặp. Hãy đồng bộ lại.')
                        seen.add(data.externalId)
                        return this.db.inputInvoice.upsert({
                            where: { connectionId_externalId: { connectionId: c.id, externalId: data.externalId } },
                            create: data,
                            update: data,
                        })
                    })
                    skip += rows.length
                    await this.db.$transaction([
                        ...writes,
                        this.db.inputInvoiceRun.update({ where: { id, state: 'RUNNING' }, data: { count: skip } }),
                    ])
                    if (total !== null ? skip >= total : rows.length < 100) break
                    if (skip >= 100000) throw new BadRequestException('Quá nhiều bản ghi. Chọn khoảng ngày ngắn hơn.')
                }
                if (out) await rematch(this.db, c.id, [...seen])
                // A historical rescan must never advance the incremental checkpoint.
                const last = out ? c.lastOutSync : c.lastSync
                const advance = run.toDate === isoDay(run.createdAt) && (!run.byDate || (!last && run.fromDate <= c.fromDate))
                const mark = out ? { lastOutSync: run.createdAt } : { lastSync: run.createdAt }
                await this.db.$transaction([
                    this.db.inputInvoiceRun.update({ where: { id, state: 'RUNNING' }, data: { state: 'DONE' } }),
                    ...(advance ? [this.db.inputInvoiceConnection.update({ where: { id: c.id }, data: mark })] : []),
                ])
            } catch (e) {
                // Lỗi đầu ra chỉ ghi vào lượt chạy, không tắt đồng bộ tự động của hóa đơn đầu vào.
                await this.db.$transaction([
                    this.db.inputInvoiceRun.update({ where: { id }, data: { state: 'FAILED', error: message(e) } }),
                    ...(out ? [] : [this.db.inputInvoiceConnection.update({ where: { id: c.id }, data: { automatic: false } })]),
                ])
                throw new Error(message(e))
            }
        })
    }
}
@Injectable()
export class InputWorker implements OnModuleInit, OnModuleDestroy {
    private worker: Worker
    constructor(
        private queues: QueueFactory,
        private sync: InputSync,
    ) {}
    onModuleInit() {
        this.worker = this.queues.createWorker<{ id: string }>(queue, (job) => this.sync.process(job.data.id), { concurrency: 2 })
    }
    async onModuleDestroy() {
        await this.worker?.close()
    }
}
@Injectable()
export class InputScheduler {
    constructor(
        private db: PrismaService,
        private sync: InputSync,
    ) {}
    @Cron('0 */15 * * * *')
    async schedule() {
        await this.db.inputInvoiceRun.updateMany({
            where: { state: { in: active }, updatedAt: { lt: new Date(Date.now() - 3600000) } },
            data: { state: 'FAILED', error: 'Tác vụ quá hạn. Kiểm tra worker.' },
        })
        const list = await this.db.inputInvoiceConnection.findMany({
            where: { automatic: true, active: true, environment: 'PRODUCTION' },
            select: { id: true },
        })
        for (const c of list)
            for (const direction of ['IN', 'OUT'] as const)
                try {
                    await this.sync.enqueue(c.id, null, undefined, direction)
                } catch (e) {
                    if (!(e instanceof ConflictException)) Logger.warn('Không thể xếp lịch đồng bộ ' + direction + ' ' + c.id, 'InputScheduler')
                }
    }
}
