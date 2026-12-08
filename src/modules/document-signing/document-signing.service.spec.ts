import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { EasySignClient } from 'src/infra/easysign/easysign-client'
import { DocumentSigningService, SignableProvider } from './document-signing.service'
import { SigningSettingsService } from './signing-settings.service'
import { SigningStorageService } from './signing-storage.service'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import * as slot from './signature-slot'
import * as field from './pdf-signature-field'

jest.mock('src/audit/audit-record', () => ({ recordAudit: jest.fn() }))

const fixture = (name: string) => readFileSync(join(__dirname, '__fixtures__', name))
const unsigned = fixture('easysign-demo-unsigned.pdf')
const signed = fixture('easysign-demo-signed.pdf')

describe('DocumentSigningService (hàng chờ ký)', () => {
    const cert = {
        id: 'cert',
        environment: 'TEST',
        label: 'Chữ ký công ty',
        serial: '540110beffa622f3ca84bd2f93f0122c',
        pin: 'sealed',
        templateId: null,
        validTo: new Date('2026-04-19T00:00:00Z'),
        users: [{ userId: 'alice' }],
    }
    const tx = { signingDocument: { findFirst: jest.fn(), update: jest.fn() } }
    const db = {
        signingCertificate: { findFirst: jest.fn() },
        signingDocument: {
            findFirst: jest.fn(),
            findUnique: jest.fn(),
            create: jest.fn(),
            update: jest.fn(),
            updateMany: jest.fn(),
            updateManyAndReturn: jest.fn(),
        },
        $transaction: jest.fn(),
    }
    const easySign = { signPdf: jest.fn(), verifyPdf: jest.fn(), templateImage: jest.fn() }
    const settings = { activeEnvironment: jest.fn(), connection: jest.fn(), certificateToken: jest.fn() }
    const storage = { save: jest.fn(), queueDriveSync: jest.fn(), read: jest.fn() }
    const queue = { addBulk: jest.fn() }
    const queues = { getQueue: jest.fn(() => queue) }
    const service = new DocumentSigningService(
        db as unknown as PrismaService,
        easySign as unknown as EasySignClient,
        settings as unknown as SigningSettingsService,
        storage as unknown as SigningStorageService,
        queues as unknown as QueueFactory,
    )
    const doc = (overrides: Record<string, unknown> = {}) => ({
        sourceKey: 'order-1',
        title: 'Đơn đặt hàng lẻ BH001',
        documentNo: 'BH001',
        customerPartyId: 'cus-1',
        hash: 'a'.repeat(64),
        storage: { folder: ['BAN HANG', 'KH01', 'DON HANG', '2026', '11'], baseName: 'BH001' },
        render: jest.fn().mockResolvedValue(unsigned),
        ...overrides,
    })
    const provider = { type: 'SALES_ORDER', label: 'Đơn đặt hàng', resolve: jest.fn(), currentHash: jest.fn() }
    const pendingRow = {
        id: 'row-1',
        status: 'SIGNING',
        sourceType: 'SALES_ORDER',
        params: { orderId: 'order-1' },
        sourceHash: 'a'.repeat(64),
        title: 'Đơn đặt hàng lẻ BH001',
        documentNo: 'BH001',
    }
    const demoCheck = () => [
        {
            coverWholeDocument: true,
            revision: 1,
            totalRevision: 1,
            signTime: null,
            integrity: false,
            certificateVfDTOs: [
                {
                    issuer: '',
                    subjectDn: '',
                    validFrom: '',
                    validTo: '',
                    revocationStatus: 'GOOD',
                    signTimeStatus: 'EXPIRED',
                    currentStatus: 'EXPIRED',
                    easyCACert: false,
                },
            ],
        },
    ]

    beforeEach(() => {
        jest.resetAllMocks()
        service.register(provider as unknown as SignableProvider)
        jest.spyOn(slot, 'findSignatureSlots').mockResolvedValue({ company: { page: 1, x: 300, y: 100, width: 150, height: 50 }, buyer: null })
        settings.activeEnvironment.mockResolvedValue('TEST')
        settings.connection.mockResolvedValue({ key: 'TEST:1', baseUrl: 'http://x', username: 'u', password: 'p' })
        settings.certificateToken.mockReturnValue({ serial: cert.serial, pin: '1234' })
        db.signingCertificate.findFirst.mockResolvedValue(cert)
        db.signingDocument.updateMany.mockResolvedValue({ count: 0 })
        db.signingDocument.findFirst.mockResolvedValue(null)
        db.signingDocument.findUnique.mockResolvedValue(pendingRow)
        db.signingDocument.updateManyAndReturn.mockResolvedValue([{ id: 'row-1' }])
        db.$transaction.mockImplementation((cb: (t: typeof tx) => unknown) => Promise.resolve(cb(tx)))
        tx.signingDocument.findFirst.mockResolvedValue(null)
        provider.resolve.mockResolvedValue(doc())
        provider.currentHash.mockResolvedValue('a'.repeat(64))
        easySign.signPdf.mockResolvedValue(signed)
        easySign.verifyPdf.mockResolvedValue(demoCheck())
        storage.save.mockImplementation((pdf: Buffer) => Promise.resolve({ storageKey: `blob:${'h'.repeat(64)}`, fileSize: pdf.length, signedHash: 'h'.repeat(64) }))
        queues.getQueue.mockReturnValue(queue)
        queue.addBulk.mockResolvedValue([])
    })

    describe('enqueue', () => {
        it('creates one pending row per document', async () => {
            db.signingDocument.create.mockResolvedValue({ id: 'row-1', title: 'Đơn đặt hàng lẻ BH001' })
            const result = await service.enqueue([{ type: 'SALES_ORDER', params: { orderId: 'order-1' } }], 'bob')
            expect(result.created).toHaveLength(1)
            expect(db.signingDocument.create.mock.calls[0][0].data).toMatchObject({
                status: 'PENDING',
                party: 'SELLER',
                sourceKey: 'order-1',
                documentNo: 'BH001',
                customerPartyId: 'cus-1',
                params: { orderId: 'order-1' },
            })
        })

        it('does not duplicate a pending document and reports an already-signed one', async () => {
            db.signingDocument.findFirst
                .mockResolvedValueOnce({ id: 'p', status: 'PENDING', title: 't' })
                .mockResolvedValueOnce({ id: 's', status: 'SIGNED', title: 't' })
            const result = await service.enqueue(
                [
                    { type: 'SALES_ORDER', params: { orderId: 'order-1' } },
                    { type: 'SALES_ORDER', params: { orderId: 'order-1' } },
                ],
                'bob',
            )
            expect(result.pending).toEqual([{ id: 'p', title: 't' }])
            expect(result.alreadySigned).toEqual([{ id: 's', title: 't' }])
            expect(db.signingDocument.create).not.toHaveBeenCalled()
        })

        it('explains why a document cannot be signed', async () => {
            provider.resolve.mockResolvedValue(doc({ blocked: 'Đơn chưa duyệt, bị từ chối hoặc đã hủy.' }))
            const result = await service.enqueue([{ type: 'SALES_ORDER', params: { orderId: 'order-1' } }], 'bob')
            expect(result.blocked[0].reason).toContain('chưa duyệt')
        })
    })

    describe('sign', () => {
        it('refuses users who are not on the certificate list', async () => {
            db.signingCertificate.findFirst.mockResolvedValue({ ...cert, users: [] })
            await expect(service.sign({ ids: ['row-1'], certificateId: 'cert', userId: 'bob' })).rejects.toThrow('không có trong danh sách')
            expect(db.signingDocument.updateManyAndReturn).not.toHaveBeenCalled()
        })

        it('blocks an expired certificate in production', async () => {
            settings.activeEnvironment.mockResolvedValue('PRODUCTION')
            await expect(service.sign({ ids: ['row-1'], certificateId: 'cert', userId: 'alice' })).rejects.toThrow('đã hết hạn')
        })

        it('says when nothing is waiting', async () => {
            db.signingDocument.updateManyAndReturn.mockResolvedValue([])
            await expect(service.sign({ ids: ['row-1'], certificateId: 'cert', userId: 'alice' })).rejects.toThrow('không còn chờ ký')
        })

        it('signs, keeps the original in the local store and queues the Drive copy', async () => {
            const result = await service.sign({ ids: ['row-1'], certificateId: 'cert', userId: 'alice', wait: true })
            expect(result).toMatchObject({ background: false, results: [{ id: 'row-1', ok: true }] })
            expect(storage.save.mock.calls[0][0].equals(signed)).toBe(true)
            const data = tx.signingDocument.update.mock.calls[0][0].data
            expect(data).toMatchObject({
                status: 'SIGNED',
                storageKey: `blob:${'h'.repeat(64)}`,
                drivePath: 'BAN HANG/KH01/DON HANG/2026/11',
                environment: 'TEST',
                certificateId: 'cert',
            })
            expect(data.fileName).toMatch(/^BH001_KS_BenBanKy_\d{8}_\d{4}\.pdf$/)
            expect(storage.queueDriveSync).toHaveBeenCalledWith('row-1')
            expect(data.verification.warnings.join(' ')).toContain('đã hết hạn')
        })

        it('adds the empty customer signature field before the company signs', async () => {
            const buyerSlot = { page: 1, x: 60, y: 100, width: 150, height: 50 }
            jest.spyOn(slot, 'findSignatureSlots').mockResolvedValue({ company: { page: 1, x: 300, y: 100, width: 150, height: 50 }, buyer: buyerSlot })
            const spy = jest.spyOn(field, 'addEmptySignatureField').mockResolvedValue(unsigned)
            await service.sign({ ids: ['row-1'], certificateId: 'cert', userId: 'alice', wait: true })
            expect(spy).toHaveBeenCalledWith(unsigned, buyerSlot)
            expect(easySign.signPdf).toHaveBeenCalled()
            spy.mockRestore()
        })

        it('notes when the content changed after the row was queued', async () => {
            provider.resolve.mockResolvedValue(doc({ hash: 'b'.repeat(64) }))
            provider.currentHash.mockResolvedValue('b'.repeat(64))
            await service.sign({ ids: ['row-1'], certificateId: 'cert', userId: 'alice', wait: true })
            const data = tx.signingDocument.update.mock.calls[0][0].data
            expect(data.sourceHash).toBe('b'.repeat(64))
            expect(data.verification.warnings[0]).toContain('đã cập nhật')
        })

        it('puts the row back to pending with the reason when saving fails, without a Drive copy', async () => {
            provider.currentHash.mockResolvedValue('c'.repeat(64))
            await expect(service.sign({ ids: ['row-1'], certificateId: 'cert', userId: 'alice', wait: true })).rejects.toThrow('vừa thay đổi')
            expect(storage.queueDriveSync).not.toHaveBeenCalled()
            expect(db.signingDocument.update).toHaveBeenCalledWith(
                expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING', error: expect.stringContaining('vừa thay đổi') }) }),
            )
        })

        it('drops the row when that exact content was signed meanwhile', async () => {
            db.signingDocument.findFirst.mockResolvedValue({ id: 'other' })
            await service.sign({ ids: ['row-1'], certificateId: 'cert', userId: 'alice', wait: true })
            expect(db.signingDocument.update.mock.calls[0][0].data.status).toBe('CANCELLED')
            expect(easySign.signPdf).not.toHaveBeenCalled()
        })

        it('hands large batches to the worker queue', async () => {
            db.signingDocument.updateManyAndReturn.mockResolvedValue([{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }])
            const result = await service.sign({ ids: ['1', '2', '3', '4'], certificateId: 'cert', userId: 'alice', wait: true })
            expect(result).toEqual({ started: 4, background: true })
            expect(queues.getQueue).toHaveBeenCalledWith('signing-batch')
            expect(queue.addBulk.mock.calls[0][0].map((j: { data: { id: string } }) => j.data.id)).toEqual(['1', '2', '3', '4'])
            expect(easySign.signPdf).not.toHaveBeenCalled()
        })

        it('worker job re-checks the certificate and signs the row', async () => {
            await expect(service.processJob({ id: 'row-1', certificateId: 'cert', userId: 'alice' })).resolves.toMatchObject({ ok: true })
            db.signingCertificate.findFirst.mockResolvedValue({ ...cert, users: [] })
            await expect(service.processJob({ id: 'row-1', certificateId: 'cert', userId: 'alice' })).resolves.toMatchObject({ ok: false })
            expect(db.signingDocument.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING' }) }))
        })
    })

    describe('signUploadedFile (tự ký file)', () => {
        const upload = (overrides: Record<string, unknown> = {}) => ({
            pdf: unsigned,
            originalName: 'Hợp đồng mẫu.pdf',
            slot: { page: 1, x: 300, y: 100, width: 150, height: 50 },
            certificateId: 'cert',
            userId: 'alice',
            ...overrides,
        })

        it('signs the uploaded PDF, keeps it locally and queues the Drive copy under TU KY', async () => {
            db.signingDocument.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'up-1', ...data }))
            const row = await service.signUploadedFile(upload())
            expect(easySign.signPdf.mock.calls[0][1]).toMatchObject({ slot: { page: 1, x: 300, y: 100 } })
            expect(row).toMatchObject({ sourceType: 'UPLOAD', status: 'SIGNED', party: 'SELLER', originalFilename: 'Hợp đồng mẫu.pdf', storageKey: `blob:${'h'.repeat(64)}` })
            expect(String((row as Record<string, unknown>).drivePath)).toMatch(/^KY SO\/TU KY\/\d{4}\/\d{2}$/)
            expect(String((row as Record<string, unknown>).fileName)).toMatch(/^Hopdongmau_KS_\d{8}_\d{4}\.pdf$/)
            expect(storage.queueDriveSync).toHaveBeenCalledWith('up-1')
        })

        it('refuses a page that does not exist and a box outside the page', async () => {
            await expect(service.signUploadedFile(upload({ slot: { page: 3, x: 0, y: 0, width: 150, height: 50 } }))).rejects.toThrow('chỉ có 1 trang')
            await expect(service.signUploadedFile(upload({ slot: { page: 1, x: 560, y: 0, width: 150, height: 50 } }))).rejects.toThrow('ngoài trang')
            expect(easySign.signPdf).not.toHaveBeenCalled()
        })

        it('refuses non-PDF files and users without the certificate', async () => {
            await expect(service.signUploadedFile(upload({ pdf: Buffer.from('hello') }))).rejects.toThrow('không phải PDF')
            db.signingCertificate.findFirst.mockResolvedValue({ ...cert, users: [] })
            await expect(service.signUploadedFile(upload())).rejects.toThrow('không có trong danh sách')
        })
    })

    it('cancels only pending rows', async () => {
        db.signingDocument.updateMany.mockResolvedValue({ count: 2 })
        await expect(service.cancel(['a', 'b'], 'bob')).resolves.toEqual({ cancelled: 2 })
        expect(db.signingDocument.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: 'PENDING' }) }))
    })
})
