import { PrismaService } from 'src/infra/prisma/prisma.service'
import { DocumentSigningService, SignableProvider } from 'src/modules/document-signing/document-signing.service'
import { SalesOrderPrintService } from '../sales-order-print.service'
import { SalesConsignmentStatementService } from '../sales-consignment-statement.service'
import { SalesDocumentsPrintService } from '../print-templates/sales-documents-print.service'
import { SalesSignableProviders } from './sales-signable.providers'

describe('SalesSignableProviders', () => {
    const ORDER_ID = '0193a3c4-0000-7000-8000-000000000001'
    const CUSTOMER_ID = '0193a3c4-0000-7000-8000-000000000002'
    const db = { salesOrder: { findUnique: jest.fn() }, party: { findUnique: jest.fn() } }
    const registered = new Map<string, SignableProvider>()
    const signing = { register: (p: SignableProvider) => registered.set(p.type, p) }
    const print = { signableOrder: jest.fn(), renderMergedPdf: jest.fn() }
    const documents = { orderListDocument: jest.fn(), debtReconciliationDocument: jest.fn(), lotDeliveryDocument: jest.fn() }
    const consignment = { document: jest.fn() }
    const providers = new SalesSignableProviders(
        db as unknown as PrismaService,
        signing as unknown as DocumentSigningService,
        print as unknown as SalesOrderPrintService,
        documents as unknown as SalesDocumentsPrintService,
        consignment as unknown as SalesConsignmentStatementService,
    )
    providers.onModuleInit()

    beforeEach(() => {
        jest.clearAllMocks()
        db.salesOrder.findUnique.mockResolvedValue({
            status: 'WAREHOUSE_PROCESSING',
            orderNo: 'BH26100004THUYDUONG',
            orderDate: new Date('2026-10-21T00:00:00Z'),
            customerPartyId: CUSTOMER_ID,
            customer: { code: 'THUYDUONG' },
        })
        print.signableOrder.mockResolvedValue({ printData: { variant: 'RETAIL', orderNo: 'x' }, content: { title: 'ĐƠN ĐẶT HÀNG' }, html: () => '<html/>' })
        db.party.findUnique.mockResolvedValue({ code: 'THUYDUONG' })
    })

    it('registers all five sales document types', () => {
        expect([...registered.keys()].sort()).toEqual(['CONSIGNMENT_STATEMENT', 'DEBT_RECONCILIATION', 'LOT_DELIVERY_LIST', 'ORDER_LIST', 'SALES_ORDER'])
    })

    it('builds an order document with its Drive folder and the template label', async () => {
        const doc = await registered.get('SALES_ORDER')!.resolve({ orderId: ORDER_ID })
        expect(doc).toMatchObject({
            sourceKey: ORDER_ID,
            title: 'Đơn đặt hàng lẻ BH26100004THUYDUONG',
            documentNo: 'BH26100004THUYDUONG',
            customerPartyId: CUSTOMER_ID,
            storage: { folder: ['BAN HANG', 'THUYDUONG', 'DON HANG', '2026', '10'], baseName: 'BH26100004THUYDUONG' },
        })
        expect(doc.blocked).toBeUndefined()
        expect(doc.hash).toMatch(/^[0-9a-f]{64}$/)
    })

    it('blocks orders that are not approved', async () => {
        db.salesOrder.findUnique.mockResolvedValue({ status: 'PENDING_REVIEW', orderNo: 'X', orderDate: new Date(), customerPartyId: CUSTOMER_ID, customer: { code: 'K' } })
        expect((await registered.get('SALES_ORDER')!.resolve({ orderId: ORDER_ID })).blocked).toContain('chưa duyệt')
    })

    it('changes the hash when the template text changes', async () => {
        const first = await registered.get('SALES_ORDER')!.resolve({ orderId: ORDER_ID })
        print.signableOrder.mockResolvedValue({ printData: { variant: 'RETAIL', orderNo: 'x' }, content: { title: 'ĐƠN ĐẶT HÀNG (mới)' }, html: () => '' })
        const second = await registered.get('SALES_ORDER')!.resolve({ orderId: ORDER_ID })
        expect(second.hash).not.toBe(first.hash)
    })

    it('identifies a consignment statement by customer and month', async () => {
        consignment.document.mockResolvedValue({
            data: { summary: [], deliveries: [], hasConsignment: false, partyB: { name: 'KH', taxCode: '01' } },
            content: {},
            html: () => '',
        })
        const doc = await registered.get('CONSIGNMENT_STATEMENT')!.resolve({ customerPartyId: CUSTOMER_ID, month: '2026-11' })
        expect(doc).toMatchObject({
            sourceKey: `${CUSTOMER_ID}:2026-11`,
            documentNo: 'BKGN_2026-11',
            title: 'Bảng kê giao nhận tháng 11/2026',
            storage: { folder: ['BAN HANG', 'THUYDUONG', 'BANG KE GIAO NHAN', '2026', '11'] },
        })
        // Mã nội dung (cho Theo dõi chứng từ) không gồm câu chữ mẫu, khác mã ký số.
        expect(doc.contentHash).toMatch(/^[0-9a-f]{64}$/)
        expect(doc.contentHash).not.toBe(doc.hash)
    })

    it('rejects malformed parameters', async () => {
        await expect(registered.get('DEBT_RECONCILIATION')!.resolve({ customerPartyId: 'x', dateFrom: '1/11', dateTo: '30/11' })).rejects.toThrow(
            'Tham số chứng từ không hợp lệ',
        )
    })

    it('only lists approved orders in a signed order list', async () => {
        documents.orderListDocument.mockResolvedValue({ data: {}, content: {}, html: () => '' })
        await registered.get('ORDER_LIST')!.resolve({
            customerPartyId: CUSTOMER_ID,
            dateFrom: '2026-11-01',
            dateTo: '2026-11-30',
            kinds: ['RETAIL_ORDER'],
            includeUnapproved: true,
        })
        expect(documents.orderListDocument.mock.calls[0][0].includeUnapproved).toBe(false)
    })
})
