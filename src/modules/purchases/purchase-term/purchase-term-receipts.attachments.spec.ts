import { PurchaseTermReceiptsService } from './purchase-term-receipts.service'

function setup() {
    const receipt = { id: 'receipt', receiptNo: 'GRTERM202611-0002', purchaseOrderId: 'order', sourceFileUrl: '/old.pdf', sourceFileName: 'Original.pdf', sourceFileChecksum: 'old' }
    const stored: any[] = []
    const tx = { purchaseTermDossierFile: { create: jest.fn(async ({ data }: any) => { const row = { id: `file-${stored.length}`, ...data }; stored.push(row); return row }) } }
    const prisma = { purchaseTermDossierFile: { findMany: jest.fn(async () => stored) }, $transaction: jest.fn(async (fn) => fn(tx)) }
    const files = {
        assertAllowed: jest.fn(), checksum: jest.fn((buffer) => buffer.toString()), orderInfo: jest.fn().mockResolvedValue({}),
        upload: jest.fn(async (_info, file) => ({ originalName: file.originalname, url: `/new/${file.originalname}`, checksum: file.buffer.toString(), mimeType: file.mimetype, sizeBytes: 10 })),
        remove: jest.fn().mockResolvedValue(undefined),
    }
    const service = new PurchaseTermReceiptsService(prisma as any, {} as any, {} as any, {} as any, {} as any, files as any, {} as any, {} as any)
    jest.spyOn(service, 'findById').mockResolvedValue(receipt as any)
    jest.spyOn(service as any, 'receiptForFile').mockResolvedValue(receipt)
    return { service, files, tx, stored }
}
const file = (name: string, content = name) => ({ originalname: name, buffer: Buffer.from(content), mimetype: 'application/pdf', size: 10 }) as Express.Multer.File

describe('extra receipt attachments', () => {
    it('adds multiple files and keeps the legacy source file', async () => {
        const { service, files, stored } = setup()
        const result = await service.addAttachments('receipt', [file('A.pdf'), file('B.pdf')])
        expect(result.map((row) => row.fileName)).toEqual(['Original.pdf', 'A.pdf', 'B.pdf'])
        expect(stored.every((row) => row.itemNo === 10 && row.note === 'Phiếu giao nhận GRTERM202611-0002')).toBe(true)
        expect(files.remove).not.toHaveBeenCalled()
    })

    it('skips duplicate uploads, including the original document', async () => {
        const { service, files } = setup()
        await service.addAttachments('receipt', [file('Original.pdf', 'old'), file('A.pdf'), file('copy.pdf', 'A.pdf')])
        await service.addAttachments('receipt', [file('A.pdf')])
        expect(files.upload).toHaveBeenCalledTimes(1)
    })

    it('removes only newly uploaded files if saving their metadata fails', async () => {
        const { service, files, tx } = setup()
        tx.purchaseTermDossierFile.create.mockRejectedValueOnce(new Error('DB failed'))
        await expect(service.addAttachments('receipt', [file('A.pdf')])).rejects.toThrow('DB failed')
        expect(files.remove).toHaveBeenCalledWith(['/new/A.pdf'])
    })

    it('checks the receipt is editable before uploading files', async () => {
        const { service, files } = setup()
        jest.spyOn(service as any, 'receiptForFile').mockRejectedValueOnce(new Error('VOID'))
        await expect(service.addAttachments('receipt', [file('A.pdf')])).rejects.toThrow('VOID')
        expect(files.upload).not.toHaveBeenCalled()
    })
})
