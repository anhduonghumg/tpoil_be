import { termFileName } from '../purchase-term/purchase-term-files.service'
import { COMMERCIAL_LOT_DOSSIER_SLUGS, CommercialLotFilesService } from './commercial-lot-dossier.service'

describe('Hồ sơ đơn lô: tên file và thư mục Drive giống TERM', () => {
    const at = new Date('2026-11-13T03:00:00Z')

    it('đặt tên file theo 4 mục của đơn lô', () => {
        const name = (itemNo: number, seq = 1, originalName = 'scan.PDF') =>
            termFileName({ orderNo: 'TM26110002ANHPHATPETRO', itemNo, originalName, at, seq, slugs: COMMERCIAL_LOT_DOSSIER_SLUGS })
        expect(name(1)).toBe('TM26110002ANHPHATPETRO_01_DonDatHang_20261113.pdf')
        expect(name(2)).toBe('TM26110002ANHPHATPETRO_02_DeNghiTT_20261113.pdf')
        expect(name(3, 2, 'hd.xml.pdf')).toBe('TM26110002ANHPHATPETRO_03_HoaDon_20261113_2.pdf')
        expect(name(4, 1, 'unc.jpg')).toBe('TM26110002ANHPHATPETRO_04_UNC_20261113.jpg')
    })

    it('thư mục: MUA HANG TM / năm / mã NCC / số đơn', () => {
        const service = new CommercialLotFilesService(null as any, null as any, null as any, null as any)
        expect(service.folderPath({ orderNo: 'TM26110002ANHPHATPETRO', orderDate: new Date('2026-11-09T02:00:00Z'), supplierCode: 'ANHPHATPETRO' })).toBe(
            'MUA HANG TM/2026/ANHPHATPETRO/TM26110002ANHPHATPETRO',
        )
    })
})
