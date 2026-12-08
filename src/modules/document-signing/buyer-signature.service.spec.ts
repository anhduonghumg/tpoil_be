import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { EasySignClient } from 'src/infra/easysign/easysign-client'
import { BuyerSignatureService } from './buyer-signature.service'
import * as signatureCheck from './pdf-signature-check'
import { sha256 } from './pdf-signature-check'
import { SigningSettingsService } from './signing-settings.service'
import { SigningStorageService } from './signing-storage.service'
import { SigningTrustService } from './signing-trust.service'

jest.mock('src/audit/audit-record', () => ({ recordAudit: jest.fn() }))

const fixture = (name: string) => readFileSync(join(__dirname, '__fixtures__', name))
const seller = fixture('easysign-demo-signed.pdf')
const buyerPdf = fixture('easysign-demo-buyer-signed.pdf')
const DEMO_MST = '11223344'

describe('BuyerSignatureService', () => {
    const db = {
        signingDocument: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
        party: { findUnique: jest.fn() },
    }
    const storage = { save: jest.fn(), queueDriveSync: jest.fn() }
    const trust = { validateChain: jest.fn(), revocation: jest.fn() }
    const settings = { activeEnvironment: jest.fn(), connection: jest.fn() }
    const easySign = { verifyPdf: jest.fn() }
    const service = new BuyerSignatureService(
        db as unknown as PrismaService,
        storage as unknown as SigningStorageService,
        trust as unknown as SigningTrustService,
        settings as unknown as SigningSettingsService,
        easySign as unknown as EasySignClient,
    )
    const sellerRow = {
        id: 'seller-1',
        signedHash: sha256(seller),
        fileSize: seller.length,
        sourceHash: 's'.repeat(64),
        title: 'Đơn đặt hàng lẻ BH001',
        documentNo: 'BH001',
        customerPartyId: 'cus-1',
        driveFolderId: 'folder-bh001',
        storageKey: `blob:${sha256(seller)}`,
        drivePath: 'BAN HANG/KH01/DON HANG/2026/11',
    }
    const input = {
        sourceType: 'SALES_ORDER',
        sourceKey: 'order',
        expectedTaxCode: DEMO_MST,
        pdf: buyerPdf,
        originalFilename: 'BH001-da-ky.pdf',
        channel: 'STAFF_UPLOAD' as const,
        userId: 'bob',
    }
    const lastCreate = (): Record<string, any> => (db.signingDocument.create.mock.calls.at(-1) as [{ data: Record<string, any> }])[0].data

    beforeEach(() => {
        jest.resetAllMocks()
        db.signingDocument.findFirst.mockResolvedValue(null)
        db.signingDocument.findMany.mockResolvedValue([sellerRow])
        db.signingDocument.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'buyer-1', ...data }))
        storage.save.mockImplementation((pdf: Buffer) =>
            Promise.resolve({ storageKey: `delta:${sha256(seller)}:${sha256(pdf)}`, fileSize: pdf.length, signedHash: sha256(pdf) }),
        )
        trust.validateChain.mockResolvedValue({ status: 'TRUSTED', chain: [], issuer: {}, warnings: [] })
        trust.revocation.mockResolvedValue({ status: 'GOOD', source: 'OCSP' })
        settings.activeEnvironment.mockResolvedValue(null)
    })

    // Chứng thư demo hết hạn 19/04/2026: đặt "giờ nhận file" trước đó để đi hết luồng hợp lệ.
    const at = (iso: string) => jest.spyOn(service as unknown as { now: () => Date }, 'now').mockReturnValue(new Date(iso))

    it('rejects a file that does not contain the company-signed copy', async () => {
        await expect(service.receive({ ...input, pdf: Buffer.concat([Buffer.from('%PDF-1.7\n'), buyerPdf]) })).rejects.toThrow(
            'Không phải bản công ty đã gửi',
        )
        expect(lastCreate()).toMatchObject({ status: 'INVALID', party: 'BUYER', sourceKey: 'order' })
        expect(storage.save).not.toHaveBeenCalled()
    })

    it('rejects the unchanged company copy', async () => {
        await expect(service.receive({ ...input, pdf: seller })).rejects.toThrow('khách chưa ký')
    })

    it('rejects a certificate that was not valid at signing time', async () => {
        // Không cố định giờ: chữ ký demo có signingTime 05/12/2026, sau khi chứng thư hết hạn.
        await expect(service.receive(input)).rejects.toThrow('không còn hiệu lực lúc ký')
        expect(storage.save).not.toHaveBeenCalled()
    })

    it('rejects a non-PDF and a repeated upload', async () => {
        await expect(service.receive({ ...input, pdf: Buffer.from('hello') })).rejects.toThrow('không phải PDF')
        db.signingDocument.findFirst.mockResolvedValue({ createdAt: new Date() })
        await expect(service.receive(input)).rejects.toThrow('đã nhận')
    })

    describe('with the demo certificate still valid', () => {
        // Bản ký demo ghi signingTime 05/12/2026 — lúc đó chứng thư đã hết hạn — nên đo "hiệu lực lúc ký"
        // phải giả lập chứng thư còn hạn: bỏ signingTime (dùng giờ nhận file).
        const withoutSigningTime = () => {
            const real = signatureCheck.verifyPdfSignature
            const spy = jest.spyOn(signatureCheck, 'verifyPdfSignature')
            spy.mockImplementation((pdf, range) => {
                const result = real(pdf, range)
                return { ...result, info: { ...result.info, signingTime: null } }
            })
            return spy
        }

        it('accepts a valid customer signature, stores only the appended part and queues the Drive copy', async () => {
            const spy = withoutSigningTime()
            at('2026-03-01T03:00:00Z')
            const saved = await service.receive(input)
            spy.mockRestore()
            expect(saved).toMatchObject({ status: 'VALID', party: 'BUYER', parentId: 'seller-1', signerTaxCode: DEMO_MST, drivePath: 'BAN HANG/KH01/DON HANG/2026/11' })
            expect(storage.save).toHaveBeenCalledWith(buyerPdf, expect.objectContaining({ storageKey: `blob:${sha256(seller)}` }))
            expect(String(lastCreate().fileName)).toMatch(/^BH001_KS_KhachKy_\d{8}_\d{4}\.pdf$/)
            expect(storage.queueDriveSync).toHaveBeenCalledWith('buyer-1')
            expect(lastCreate()).toMatchObject({ title: 'Đơn đặt hàng lẻ BH001 — bản khách ký', customerPartyId: 'cus-1', documentNo: 'BH001' })
        })

        it("takes the customer's tax code from the document when none is given", async () => {
            const spy = withoutSigningTime()
            at('2026-03-01T03:00:00Z')
            db.party.findUnique.mockResolvedValue({ taxCode: ' 0101234567 ' })
            const saved = await service.receive({ ...input, expectedTaxCode: undefined })
            spy.mockRestore()
            expect(db.party.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'cus-1' } }))
            expect(saved.status).toBe('NEEDS_REVIEW')
            expect(lastCreate().verification.reviewReasons.join(' ')).toContain('0101234567')
        })

        it('asks for review when no trusted root is configured', async () => {
            const spy = withoutSigningTime()
            at('2026-03-01T03:00:00Z')
            trust.validateChain.mockResolvedValue({ status: 'NO_ANCHORS', chain: [], issuer: null, warnings: [] })
            trust.revocation.mockResolvedValue({ status: 'UNKNOWN', source: 'NONE', detail: 'Không có chứng thư cấp trên' })
            const saved = await service.receive(input)
            spy.mockRestore()
            expect(saved.status).toBe('NEEDS_REVIEW')
            const reasons = lastCreate().verification.reviewReasons.join(' ')
            expect(reasons).toContain('chưa cấu hình chứng thư gốc')
            expect(reasons).toContain('chưa kiểm tra được thu hồi')
        })

        it('rejects a revoked certificate', async () => {
            const spy = withoutSigningTime()
            at('2026-03-01T03:00:00Z')
            trust.revocation.mockResolvedValue({ status: 'REVOKED', source: 'OCSP', revokedAt: '2026-01-01T00:00:00Z' })
            await expect(service.receive(input)).rejects.toThrow('đã bị thu hồi (2026-01-01)')
            spy.mockRestore()
            expect(lastCreate().status).toBe('INVALID')
            expect(storage.save).not.toHaveBeenCalled()
        })

        it('does not queue a Drive copy if the record cannot be saved', async () => {
            const spy = withoutSigningTime()
            at('2026-03-01T03:00:00Z')
            db.signingDocument.create.mockRejectedValue(new Error('db down'))
            await expect(service.receive(input)).rejects.toThrow('db down')
            spy.mockRestore()
            expect(storage.queueDriveSync).not.toHaveBeenCalled()
        })
    })

    describe('nhận cả gói (tự nhận diện chứng từ)', () => {
        it('finds the company copy a customer file was built on, whatever its name', async () => {
            db.signingDocument.findFirst.mockResolvedValue({ sourceType: 'SALES_ORDER', sourceKey: 'order' })
            await expect(service.matchSource(buyerPdf)).resolves.toEqual({ sourceType: 'SALES_ORDER', sourceKey: 'order' })
            const hashes = db.signingDocument.findFirst.mock.calls[0][0].where.signedHash.in as string[]
            expect(hashes).toContain(sha256(seller))
        })

        it('reports files that match nothing, already-received files and invalid ones, per file', async () => {
            const matchSpy = jest
                .spyOn(service, 'matchSource')
                .mockResolvedValueOnce(null)
                .mockResolvedValue({ sourceType: 'SALES_ORDER', sourceKey: 'order' })
            db.signingDocument.findFirst.mockResolvedValueOnce({ createdAt: new Date() }) // file thứ 2 đã nhận rồi
            const result = await service.receiveMany(
                [
                    { name: 'la.pdf', buffer: buyerPdf },
                    { name: 'BH001.pdf', buffer: buyerPdf },
                    { name: 'BH001-ban-cong-ty.pdf', buffer: seller },
                    { name: 'anh.jpg', buffer: Buffer.from('xx') },
                ],
                'bob',
            )
            matchSpy.mockRestore()
            expect(result.results.map((r) => [r.fileName, r.result])).toEqual([
                ['anh.jpg', 'SKIPPED'],
                ['la.pdf', 'UNMATCHED'],
                ['BH001.pdf', 'DUPLICATE'],
                ['BH001-ban-cong-ty.pdf', 'INVALID'],
            ])
            expect(result.summary).toMatchObject({ received: 0, unmatched: 1, duplicate: 1, invalid: 1, skipped: 1 })
        })
    })

    it('requires a reason and a pending review', async () => {
        await expect(service.review({ documentId: 'd', accept: true, note: 'ok', userId: 'u' })).rejects.toThrow('Ghi rõ lý do')
        db.signingDocument.findFirst.mockResolvedValue({ id: 'd', status: 'VALID', title: 't', sourceKey: 'o' })
        db.signingDocument.updateMany.mockResolvedValue({ count: 0 })
        await expect(service.review({ documentId: 'd', accept: true, note: 'Chi nhánh dùng MST công ty mẹ', userId: 'u' })).rejects.toThrow(
            'không còn chờ xem lại',
        )
    })
})
