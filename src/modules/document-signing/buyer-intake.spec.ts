import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { extractPdfs } from './buyer-intake'

const fixture = (name: string) => readFileSync(join(__dirname, '__fixtures__', name))
const buyer = fixture('easysign-demo-buyer-signed.pdf')
const seller = fixture('easysign-demo-signed.pdf')

describe('extractPdfs (đọc gói khách gửi lại)', () => {
    it('takes a plain PDF as is', async () => {
        const { pdfs, skipped } = await extractPdfs([{ name: 'BH001.pdf', buffer: buyer }])
        expect(pdfs).toHaveLength(1)
        expect(pdfs[0].buffer.equals(buyer)).toBe(true)
        expect(skipped).toEqual([])
    })

    it('opens a ZIP with folders, keeps PDFs and explains what it skipped', async () => {
        const zip = Buffer.from(
            zipSync({
                'thang 11/BH001.pdf': new Uint8Array(buyer),
                'thang 11/BH002.pdf': new Uint8Array(seller),
                'thang 11/anh-chup.jpg': new Uint8Array([1, 2, 3]),
                'long-nhau.zip': zipSync({ 'a.pdf': new Uint8Array(buyer) }),
            }),
        )
        const { pdfs, skipped } = await extractPdfs([{ name: 'khach-gui.zip', buffer: zip }])
        expect(pdfs.map((p) => p.name).sort()).toEqual(['BH001.pdf', 'BH002.pdf'])
        expect(pdfs.find((p) => p.name === 'BH001.pdf')!.buffer.equals(buyer)).toBe(true)
        expect(pdfs[0].from).toBe('khach-gui.zip')
        expect(skipped.map((s) => s.reason).join(' | ')).toMatch(/Không phải PDF.*lồng trong file nén|lồng trong file nén.*Không phải PDF/)
    })

    it('opens a RAR made by WinRAR', async () => {
        const { pdfs, skipped } = await extractPdfs([{ name: 'khach-gui.rar', buffer: fixture('khach-gui.rar') }])
        expect(pdfs).toHaveLength(1)
        expect(pdfs[0].name).toBe('BH001-da-ky.pdf')
        expect(pdfs[0].buffer.equals(buyer)).toBe(true)
        expect(skipped).toEqual([expect.objectContaining({ reason: 'Không phải PDF.' })])
    })

    it('reports a password-protected RAR instead of failing', async () => {
        const { pdfs, skipped } = await extractPdfs([{ name: 'co-mat-khau.rar', buffer: fixture('co-mat-khau.rar') }])
        expect(pdfs).toHaveLength(0)
        expect(skipped[0].reason).toMatch(/mật khẩu/)
    })

    it('rejects files that only pretend to be PDF and unknown formats', async () => {
        const zip = Buffer.from(zipSync({ 'gia.pdf': new TextEncoder().encode('not a pdf') }))
        const { pdfs, skipped } = await extractPdfs([
            { name: 'gia.zip', buffer: zip },
            { name: 'bang.xlsx', buffer: Buffer.from('xx') },
            { name: 'goi.7z', buffer: Buffer.from('7z\xbc\xaf') },
        ])
        expect(pdfs).toHaveLength(0)
        expect(skipped.map((s) => s.reason)).toEqual(['Tên .pdf nhưng không phải PDF.', 'Không phải PDF, ZIP hay RAR.', 'Chưa nhận file 7z — nén lại bằng ZIP hoặc RAR.'])
    })

    it('stops a ZIP bomb before inflating it', async () => {
        // 201 MB toàn số 0 nén còn vài trăm KB — phải bị chặn theo kích thước ghi trong file nén.
        const bomb = Buffer.from(zipSync({ 'to.pdf': new Uint8Array(201 * 1024 * 1024) }, { level: 9 }))
        expect(bomb.length).toBeLessThan(2 * 1024 * 1024)
        await expect(extractPdfs([{ name: 'bom.zip', buffer: bomb }])).rejects.toThrow('quá lớn')
    })
})
