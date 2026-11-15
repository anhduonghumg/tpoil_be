import { Prisma, SalesOrderKind, SalesOrderStatus } from '@prisma/client'
import { SalesOrderWorkflowService } from './sales-order-workflow.service'

/**
 * Đơn lẻ nằm ở nháp (số N…) cho Sale gộp các "Đơn 1, 2, 3…" của khách thành một đơn,
 * rồi mới gửi duyệt và nhận số BH chính thức.
 */

const actor = { userId: 'u1', permissions: [] } as any
const day = new Date('2026-10-22T00:00:00.000Z')
const noHistory = {
    deliveries: 0,
    invoices: 0,
    purchaseOrders: 0,
    adjustments: 0,
    withdrawals: 0,
    reservations: 0,
}

function line(id: string, lineNo: number, extra: Record<string, unknown> = {}) {
    return {
        id,
        lineNo,
        transportFeeUnitPrice: new Prisma.Decimal(0),
        ...extra,
    }
}

function draft(id: string, seq: number, extra: Record<string, unknown> = {}) {
    return {
        id,
        orderNo: `N${seq}`,
        draftNo: `N${seq}`,
        kind: SalesOrderKind.SINGLE,
        status: SalesOrderStatus.DRAFT,
        version: 1,
        customerPartyId: 'kh-thuy-duong',
        legalEntityId: 'le',
        contractId: 'hd',
        currency: 'VND',
        orderDate: day,
        createdAt: new Date(day.getTime() + seq * 1000),
        paymentTermType: 'SAME_DAY',
        paymentTermDays: null,
        paymentPlans: [],
        hasTransportFee: false,
        transportVehiclePlate: null,
        transportDriverName: null,
        note: null,
        salesOwnerEmpId: null,
        lines: [line(`${id}-l1`, 1)],
        _count: noHistory,
        ...extra,
    }
}

function workflowWith(tx: any) {
    const workflow = Object.create(SalesOrderWorkflowService.prototype) as any
    workflow.prisma = { $transaction: (fn: any) => fn(tx) }
    workflow.events = { record: jest.fn() }
    workflow.notificationOutbox = { emit: jest.fn() }
    workflow.orders = {
        detail: jest.fn().mockImplementation((id: string) => ({ id, orderNo: 'detail' })),
        generateDraftNo: jest.fn().mockResolvedValue('N99'),
        generateOrderNo: jest.fn().mockResolvedValue('BH25100001TDUONG'),
    }
    workflow.logger = { warn: jest.fn() }
    return workflow
}

function mergeTx(orders: any[]) {
    return {
        salesOrder: {
            findMany: jest.fn().mockResolvedValue(orders),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            update: jest.fn(),
        },
        salesOrderLine: { update: jest.fn() },
        salesOrderPaymentPlan: { deleteMany: jest.fn() },
    }
}

describe('SalesOrderWorkflowService.mergeDrafts', () => {
    it('giữ số của đơn cũ nhất, dời dòng các đơn kia sang và đánh dấu "Đã gộp"', async () => {
        const n2 = draft('so2', 2, { lines: [line('so2-l1', 1), line('so2-l2', 2)] })
        const n3 = draft('so3', 3)
        const n1 = draft('so1', 1)
        const tx = mergeTx([n2, n3, n1])
        const workflow = workflowWith(tx)

        await workflow.mergeDrafts(['so2', 'so3', 'so1'], actor)

        // Đơn đích là N1 (tạo sớm nhất): dòng của N2, N3 nối tiếp sau dòng 1 của N1.
        expect(tx.salesOrderLine.update.mock.calls.map(([call]: any) => [call.where.id, call.data])).toEqual([
            ['so2-l1', { salesOrderId: 'so1', lineNo: 2 }],
            ['so2-l2', { salesOrderId: 'so1', lineNo: 3 }],
            ['so3-l1', { salesOrderId: 'so1', lineNo: 4 }],
        ])
        for (const sourceId of ['so2', 'so3']) {
            expect(tx.salesOrder.update).toHaveBeenCalledWith({
                where: { id: sourceId },
                data: expect.objectContaining({
                    status: SalesOrderStatus.CANCELLED,
                    mergedIntoOrderId: 'so1',
                }),
            })
        }
        expect(workflow.orders.detail).toHaveBeenCalledWith('so1')
    })

    it('đơn đã có số BH (kéo về nháp) được giữ làm đơn đích', async () => {
        const n1 = draft('so1', 1)
        const recalled = draft('so5', 5, { orderNo: 'BH25100007TDUONG' })
        const tx = mergeTx([n1, recalled])
        const workflow = workflowWith(tx)

        await workflow.mergeDrafts(['so1', 'so5'], actor)

        expect(tx.salesOrderLine.update).toHaveBeenCalledWith({
            where: { id: 'so1-l1' },
            data: { salesOrderId: 'so5', lineNo: 2 },
        })
    })

    it.each([
        ['khách hàng', { customerPartyId: 'kh-khac' }],
        ['ngày đơn', { orderDate: new Date('2026-10-23T00:00:00.000Z') }],
        ['loại đơn', { kind: SalesOrderKind.DAY_TRADE }],
    ])('không gộp đơn khác %s', async (label, extra) => {
        const tx = mergeTx([draft('so1', 1), draft('so2', 2, extra)])
        const workflow = workflowWith(tx)

        await expect(workflow.mergeDrafts(['so1', 'so2'], actor)).rejects.toMatchObject({
            response: { code: 'SALES_ORDER_MERGE_MISMATCH', message: `Không gộp được: các đơn khác ${label}.` },
        })
        expect(tx.salesOrderLine.update).not.toHaveBeenCalled()
    })

    it('không gộp đơn đã gửi duyệt', async () => {
        const tx = mergeTx([draft('so1', 1), draft('so2', 2, { status: SalesOrderStatus.PENDING_REVIEW })])
        await expect(workflowWith(tx).mergeDrafts(['so1', 'so2'], actor)).rejects.toMatchObject({
            response: { code: 'SALES_ORDER_NOT_DRAFT' },
        })
    })

    it('không gộp đơn lô', async () => {
        const tx = mergeTx([draft('so1', 1, { kind: SalesOrderKind.LOT }), draft('so2', 2, { kind: SalesOrderKind.LOT })])
        await expect(workflowWith(tx).mergeDrafts(['so1', 'so2'], actor)).rejects.toMatchObject({
            response: { code: 'SALES_ORDER_KIND_NOT_REGROUPABLE' },
        })
    })

    it('không gộp hai đơn có cước vận chuyển bằng hai xe khác nhau', async () => {
        const withFee = (plate: string) => ({
            hasTransportFee: true,
            transportVehiclePlate: plate,
            transportDriverName: 'Tài xế',
        })
        const tx = mergeTx([draft('so1', 1, withFee('29C-11111')), draft('so2', 2, withFee('29C-22222'))])
        await expect(workflowWith(tx).mergeDrafts(['so1', 'so2'], actor)).rejects.toMatchObject({
            response: { code: 'SALES_ORDER_MERGE_TRANSPORT_CONFLICT' },
        })
    })

    it('đơn vừa bị người khác sửa thì dừng cả lượt gộp', async () => {
        const tx = mergeTx([draft('so1', 1), draft('so2', 2)])
        tx.salesOrder.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
        await expect(workflowWith(tx).mergeDrafts(['so1', 'so2'], actor)).rejects.toMatchObject({
            response: { code: 'SALES_ORDER_CHANGED' },
        })
        expect(tx.salesOrderLine.update).not.toHaveBeenCalled()
    })
})

describe('SalesOrderWorkflowService.splitDraft', () => {
    function splitTx(order: any) {
        return {
            salesOrder: {
                findUnique: jest.fn().mockResolvedValue(order),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                update: jest.fn(),
                create: jest.fn().mockResolvedValue({ id: 'so-new', orderNo: 'N99' }),
            },
            salesOrderLine: { update: jest.fn() },
        }
    }

    it('tách các dòng đã chọn sang đơn nháp mới số N mới, đánh lại số dòng đơn gốc', async () => {
        const order = draft('so1', 1, { lines: [line('l1', 1), line('l2', 2), line('l3', 3)] })
        const tx = splitTx(order)
        const workflow = workflowWith(tx)

        await workflow.splitDraft('so1', ['l2'], actor)

        expect(tx.salesOrder.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    orderNo: 'N99',
                    draftNo: 'N99',
                    status: SalesOrderStatus.DRAFT,
                    customerPartyId: 'kh-thuy-duong',
                }),
            }),
        )
        expect(tx.salesOrderLine.update).toHaveBeenCalledWith({
            where: { id: 'l2' },
            data: { salesOrderId: 'so-new', lineNo: 1 },
        })
        // l3 lên làm dòng 2 của đơn gốc (qua bước trung gian để không đụng khóa duy nhất).
        expect(tx.salesOrderLine.update).toHaveBeenLastCalledWith({ where: { id: 'l3' }, data: { lineNo: 2 } })
        expect(workflow.orders.detail).toHaveBeenCalledWith('so-new')
    })

    it('nháp tách ra được giữ riêng, đơn sau trong ngày không tự nối vào', async () => {
        const order = draft('so1', 1, { lines: [line('l1', 1), line('l2', 2)] })
        const tx = splitTx(order)
        await workflowWith(tx).splitDraft('so1', ['l2'], actor)
        expect(tx.salesOrder.create.mock.calls[0][0].data.keepSeparate).toBe(true)
    })

    it('không cho tách hết dòng', async () => {
        const order = draft('so1', 1, { lines: [line('l1', 1), line('l2', 2)] })
        await expect(workflowWith(splitTx(order)).splitDraft('so1', ['l1', 'l2'], actor)).rejects.toMatchObject({
            response: { code: 'SALES_ORDER_SPLIT_NEEDS_BOTH_SIDES' },
        })
    })
})

describe('SalesOrderWorkflowService.appendToDayDraft — tự nối đơn lẻ trong ngày', () => {
    function appendTx(sameDay: any[]) {
        return {
            $executeRaw: jest.fn(),
            salesOrder: {
                findMany: jest.fn().mockResolvedValue(sameDay),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                update: jest.fn(),
            },
            salesOrderLine: { createMany: jest.fn() },
        }
    }

    const input = (extra: Record<string, unknown> = {}) => ({
        customerPartyId: 'kh-thuy-duong',
        orderDate: day,
        kind: SalesOrderKind.SINGLE,
        legalEntityId: 'le',
        contractId: 'hd',
        currency: 'VND',
        paymentTermType: 'SAME_DAY',
        paymentTermDays: null,
        plans: [],
        note: null,
        lines: [{ lineNo: 1, productId: 'do', customerOrderRef: 'Đơn 2' }],
        ...extra,
    })

    const withLines = (order: any, lineNos: number[]) => ({
        ...order,
        lines: lineNos.map((lineNo) => ({ lineNo })),
    })

    it('nối dòng vào nháp cùng khách cùng ngày, đánh số dòng tiếp theo', async () => {
        const tx = appendTx([withLines(draft('so1', 1), [1, 2])])
        const result = await workflowWith(tx).appendToDayDraft(tx, input(), actor)

        expect(result).toEqual({ target: { id: 'so1', orderNo: 'N1' } })
        expect(tx.$executeRaw).toHaveBeenCalled()
        expect(tx.salesOrderLine.createMany).toHaveBeenCalledWith({
            data: [{ lineNo: 3, productId: 'do', customerOrderRef: 'Đơn 2', salesOrderId: 'so1' }],
        })
    })

    it('ưu tiên đơn đã có số BH (kéo về nháp), bỏ qua nháp có cước và nháp giữ riêng', async () => {
        const tx = appendTx([
            withLines(draft('so1', 1, { hasTransportFee: true }), [1]),
            withLines(draft('so2', 2, { keepSeparate: true }), [1]),
            withLines(draft('so3', 3), [1]),
            withLines(draft('so4', 4, { orderNo: 'BH25100007TDUONG' }), [1]),
        ])
        const result = await workflowWith(tx).appendToDayDraft(tx, input(), actor)
        expect(result.target).toEqual({ id: 'so4', orderNo: 'BH25100007TDUONG' })
    })

    it('khác điều khoản thanh toán thì để nháp riêng và nói lý do', async () => {
        const tx = appendTx([withLines(draft('so1', 1, { paymentTermType: 'NET_DAYS', paymentTermDays: 7 }), [1])])
        const result = await workflowWith(tx).appendToDayDraft(tx, input(), actor)

        expect(result).toEqual({ reason: 'Khác điều khoản thanh toán với nháp N1 — để nháp riêng.' })
        expect(tx.salesOrderLine.createMany).not.toHaveBeenCalled()
    })

    it('khách đã gửi duyệt đơn trong ngày thì để nháp riêng', async () => {
        const tx = appendTx([
            withLines(draft('so1', 1, { status: SalesOrderStatus.PENDING_REVIEW, orderNo: 'BH25100001TDUONG' }), [1]),
        ])
        const result = await workflowWith(tx).appendToDayDraft(tx, input(), actor)
        expect(result).toEqual({
            reason: 'Khách đã có đơn BH25100001TDUONG gửi duyệt trong ngày — đơn này để nháp riêng.',
        })
    })

    it('đơn đầu tiên trong ngày thì tạo nháp mới, không báo gì', async () => {
        const tx = appendTx([])
        expect(await workflowWith(tx).appendToDayDraft(tx, input(), actor)).toEqual({})
    })

    it('nháp vừa bị người khác sửa thì thôi nối', async () => {
        const tx = appendTx([withLines(draft('so1', 1), [1])])
        tx.salesOrder.updateMany.mockResolvedValueOnce({ count: 0 })
        const result = await workflowWith(tx).appendToDayDraft(tx, input(), actor)
        expect(result.target).toBeUndefined()
        expect(tx.salesOrderLine.createMany).not.toHaveBeenCalled()
    })
})

describe('SalesOrderWorkflowService.splitPendingVehicleForTransport — thêm cước lúc duyệt', () => {
    const truck = (id: string, lineNo: number, plate: string | null) =>
        line(id, lineNo, { vehiclePlate: plate, driverName: plate ? 'Tài xế' : null })

    function pendingTx(order: any) {
        return {
            salesOrderLine: { findUnique: jest.fn().mockResolvedValue({ salesOrderId: order.id }), update: jest.fn() },
            salesOrder: {
                findUnique: jest.fn().mockResolvedValue(order),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                update: jest.fn(),
                create: jest.fn().mockResolvedValue({ id: 'so-new' }),
            },
            salesApprovalRequest: { updateMany: jest.fn() },
            salesHoldReallocation: { updateMany: jest.fn() },
        }
    }

    function pendingWorkflow(tx: any) {
        const workflow = workflowWith(tx)
        workflow.submit = jest
            .fn()
            .mockResolvedValueOnce({ orderNo: 'BH26110003TDUONG' })
            .mockResolvedValueOnce({ orderNo: 'BH26110004TDUONG' })
        return workflow
    }

    const pendingOrder = (lines: any[]) =>
        draft('so1', 1, {
            orderNo: 'BH26110003TDUONG',
            status: SalesOrderStatus.PENDING_REVIEW,
            createdById: 'sale-linh',
            lines,
        })

    it('tách các dòng cùng xe sang đơn mới có cước, cả hai đơn gửi duyệt lại', async () => {
        const order = pendingOrder([
            truck('l1', 1, '29C-111.11'),
            truck('l2', 2, '29C-222.22'),
            truck('l3', 3, '29c 22222'),
        ])
        const tx = pendingTx(order)
        const workflow = pendingWorkflow(tx)

        const result = await workflow.splitPendingVehicleForTransport('l2', 200, actor)

        expect(tx.salesOrder.create.mock.calls[0][0].data).toEqual(
            expect.objectContaining({
                hasTransportFee: true,
                transportVehiclePlate: '29C-222.22',
                keepSeparate: true,
                createdById: 'sale-linh',
            }),
        )
        // Cả hai dòng của xe 29C-222.22 đi sang, chỉ dòng vừa nhập mang cước.
        expect(tx.salesOrderLine.update).toHaveBeenCalledWith({
            where: { id: 'l2' },
            data: expect.objectContaining({ salesOrderId: 'so-new', lineNo: 1, transportFeeUnitPrice: new Prisma.Decimal(200) }),
        })
        expect(tx.salesOrderLine.update).toHaveBeenCalledWith({
            where: { id: 'l3' },
            data: { salesOrderId: 'so-new', lineNo: 2 },
        })
        expect(tx.salesApprovalRequest.updateMany).toHaveBeenCalled()
        expect(workflow.submit.mock.calls.map(([id]: any) => id)).toEqual(['so1', 'so-new'])
        expect(result).toEqual(
            expect.objectContaining({ newOrderNo: 'BH26110004TDUONG', originalOrderNo: 'BH26110003TDUONG', resubmitted: true }),
        )
    })

    it('đơn chỉ một xe thì không tách, để sửa cước tại chỗ', async () => {
        const tx = pendingTx(pendingOrder([truck('l1', 1, '29C-111.11'), truck('l2', 2, '29C-111.11')]))
        expect(await pendingWorkflow(tx).splitPendingVehicleForTransport('l2', 200, actor)).toBeNull()
        expect(tx.salesOrder.create).not.toHaveBeenCalled()
    })

    it('bỏ cước (về 0) thì không tách', async () => {
        const tx = pendingTx(pendingOrder([truck('l1', 1, 'A'), truck('l2', 2, 'B')]))
        expect(await pendingWorkflow(tx).splitPendingVehicleForTransport('l2', 0, actor)).toBeNull()
        expect(tx.salesOrderLine.findUnique).not.toHaveBeenCalled()
    })

    it('dòng chưa có BKS/lái xe thì báo, không tách', async () => {
        const tx = pendingTx(pendingOrder([truck('l1', 1, '29C-111.11'), truck('l2', 2, null)]))
        await expect(pendingWorkflow(tx).splitPendingVehicleForTransport('l2', 200, actor)).rejects.toMatchObject({
            response: { code: 'TRANSPORT_VEHICLE_DRIVER_REQUIRED' },
        })
    })
})

describe('SalesOrderWorkflowService.submit — cấp số BH', () => {
    function submitTx(order: any) {
        return {
            salesOrder: { findUnique: jest.fn().mockResolvedValue(order), update: jest.fn() },
            salesApprovalRequest: { updateMany: jest.fn(), create: jest.fn() },
            salesOrderTransportRequest: { updateMany: jest.fn() },
        }
    }

    function submitWorkflow(tx: any) {
        const workflow = workflowWith(tx)
        workflow.validateSubmittable = jest.fn()
        workflow.checks = { run: jest.fn().mockResolvedValue({ violations: [], warnings: [], orderValue: '0' }) }
        workflow.orders.detail = jest.fn().mockResolvedValue({ id: 'so1' })
        return workflow
    }

    const orderFields = {
        approvalCycle: 0,
        customer: { id: 'kh', name: 'Thụy Dương' },
        contract: null,
        lines: [],
    }

    it('nháp lần đầu gửi đi được cấp số BH ngay trong giao dịch gửi duyệt', async () => {
        const tx = submitTx({ ...draft('so1', 1), ...orderFields })
        const workflow = submitWorkflow(tx)

        await workflow.submit('so1', actor)

        expect(workflow.orders.generateOrderNo).toHaveBeenCalledWith('kh-thuy-duong', day, tx)
        expect(tx.salesOrder.update).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    orderNo: 'BH25100001TDUONG',
                    status: SalesOrderStatus.PENDING_REVIEW,
                }),
            }),
        )
    })

    it('đơn đã có số BH (kéo về nháp rồi gửi lại) giữ nguyên số', async () => {
        const tx = submitTx({ ...draft('so1', 1, { orderNo: 'BH25100007TDUONG' }), ...orderFields })
        const workflow = submitWorkflow(tx)

        await workflow.submit('so1', actor)

        expect(workflow.orders.generateOrderNo).not.toHaveBeenCalled()
        expect(tx.salesOrder.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ orderNo: 'BH25100007TDUONG' }) }),
        )
    })
})

describe('SalesOrderWorkflowService.submitMany', () => {
    it('đơn vướng thì báo lý do, các đơn khác vẫn gửi đi', async () => {
        const workflow = workflowWith({})
        workflow.prisma.salesOrder = {
            findMany: jest.fn().mockResolvedValue([
                { id: 'so1', orderNo: 'N1' },
                { id: 'so2', orderNo: 'N2' },
            ]),
        }
        workflow.submit = jest
            .fn()
            .mockResolvedValueOnce({ orderNo: 'BH25100001TDUONG' })
            .mockRejectedValueOnce(new Error('Đơn lấy 1 lần: dòng 1 phải có BKS và lái xe.'))

        const result = await workflow.submitMany(['so1', 'so2'], actor)

        expect(result).toEqual({
            submitted: 1,
            failed: 1,
            results: [
                { id: 'so1', draftNo: 'N1', ok: true, orderNo: 'BH25100001TDUONG' },
                { id: 'so2', draftNo: 'N2', ok: false, message: 'Đơn lấy 1 lần: dòng 1 phải có BKS và lái xe.' },
            ],
        })
    })
})
