/**
 * Mẫu in chứng từ bán hàng. Bố cục (đầu trang, khối thông tin các bên, bảng số liệu) cố định theo loại;
 * câu chữ người dùng sửa được: tiêu đề, dòng phụ dưới tiêu đề, căn cứ, câu mở đầu, điều khoản, ô ký.
 *
 * Câu chữ có thể dùng:
 *  - {cho_dien}: thay bằng số liệu khi in (chưa có số thì in dòng chấm để điền tay);
 *  - **chữ đậm**;
 *  - [ ] : ô vuông để đánh dấu tay;
 *  - 3 dấu cách trở lên giữa dòng: chia dòng thành hai cột (cột sau ở nửa phải), dòng bắt đầu bằng
 *    3 dấu cách thì cột trái để trống — dùng cho các lựa chọn đánh dấu xếp thẳng hàng như mẫu giấy.
 */

export const SALES_PRINT_KINDS = [
    'RETAIL_ORDER',
    'RETAIL_FREIGHT_ORDER',
    'LOT_ORDER',
    'LOT_PROGRESS_ORDER',
    'ORDER_LIST',
    'CONSIGNMENT_STATEMENT',
    'DEBT_RECONCILIATION',
    'LOT_DELIVERY_LIST',
] as const
export type SalesPrintKind = (typeof SALES_PRINT_KINDS)[number]

/** Các mẫu in từng tờ đơn. */
export const ORDER_PRINT_KINDS = ['RETAIL_ORDER', 'RETAIL_FREIGHT_ORDER', 'LOT_ORDER', 'LOT_PROGRESS_ORDER'] as const satisfies readonly SalesPrintKind[]
export type OrderPrintKind = (typeof ORDER_PRINT_KINDS)[number]
export const ORDER_KIND_LABELS: Record<OrderPrintKind, string> = {
    RETAIL_ORDER: 'Lẻ',
    RETAIL_FREIGHT_ORDER: 'Lẻ theo cước',
    LOT_ORDER: 'Lô xuất ngay',
    LOT_PROGRESS_ORDER: 'Lô theo tiến độ',
}

export const REPRESENTATIVE_SOURCES = ['SALES_OWNER', 'ACCOUNTING_OWNER', 'DOCUMENT_OWNER', 'LEGAL_OWNER', 'NONE'] as const
export type RepresentativeSource = (typeof REPRESENTATIVE_SOURCES)[number]

export const REPRESENTATIVE_LABELS: Record<RepresentativeSource, string> = {
    SALES_OWNER: 'Người phụ trách kinh doanh của khách',
    ACCOUNTING_OWNER: 'Người phụ trách kế toán của khách',
    DOCUMENT_OWNER: 'Người phụ trách chứng từ của khách',
    LEGAL_OWNER: 'Người phụ trách pháp chế của khách',
    NONE: 'Không in (để dòng chấm)',
}

/** Phần câu chữ của một mẫu (đã hoặc chưa điền số liệu). */
export type SalesPrintContent = {
    title: string
    subtitle: string | null
    bases: string[]
    intro: string[]
    clauses: string[]
    signLeft: string
    signRight: string
    /** Cột chữ ký số của công ty; cột còn lại là ô ký trống cho khách. */
    companySignSide: SignSide
    representativeSource: RepresentativeSource
}

export const SIGN_SIDES = ['LEFT', 'RIGHT'] as const
export type SignSide = (typeof SIGN_SIDES)[number]

type KindDefinition = {
    label: string
    /** Mô tả ngắn: in từ đâu, áp dụng cho chứng từ nào. */
    description: string
    /** Các phần câu chữ mẫu này dùng (phần không dùng ẩn khỏi màn sửa mẫu). */
    sections: Array<'subtitle' | 'bases' | 'intro' | 'clauses' | 'representative'>
    placeholders: Record<string, string>
    defaults: SalesPrintContent
}

const PARTIES = {
    ben_ban: 'Tên công ty mình (bên bán)',
    ben_mua: 'Tên khách hàng (bên mua)',
}

const ORDER_PLACEHOLDERS = {
    ...PARTIES,
    so_don: 'Số đơn',
    ngay_don: 'Ngày đơn (ngày … tháng … năm …)',
    ngay_nhan: 'Ngày nhận hàng (ngày … tháng … năm …)',
    tong_tien: 'Tổng tiền',
    don_vi_tinh: 'Đơn vị tính',
}

const ORDER_SIGNS = { signLeft: 'XÁC NHẬN BÊN BÁN', signRight: 'XÁC NHẬN BÊN MUA', companySignSide: 'LEFT' as SignSide }

const RETAIL_CLAUSES = [
    '2. Ngày nhận hàng: {ngay_nhan}',
    '3. Hình thức thanh toán: Chuyển khoản',
    '4. Đơn đặt hàng qua fax, zalo, viber hoặc email có giá trị pháp lý như bản chính.',
]

const lotClauses = (invoiceTiming: string, paymentOption: string) => [
    '**Bằng đơn đặt hàng này bên mua và bên bán cam kết không hủy ngang.**',
    'Trong trường hợp bên mua/ bên bán có yêu cầu hủy ngang đơn hàng của lô trên, bên yêu cầu hủy sẽ đồng ý bồi thường 3% tổng giá trị lô hàng trên.',
    'Thời gian chuyển tiền bồi thường là 24h làm việc kể từ khi báo hủy đơn hàng.',
    `1. Thời gian xuất hóa đơn : ${invoiceTiming}`,
    `2. Thời gian thanh toán:   [ ] ${paymentOption}`,
    '   [ ] Thoả thuận khác:........................................................',
    '3. Phương thức thanh toán : Bên mua thanh toán cho bên bán bằng chuyển khoản.',
    '4. Thời gian nhận hàng: ..........................................................................................................',
    '5. Phương thức nhận hàng: .......................................................................................................',
    '6. Đơn đặt hàng qua fax, zalo, viber hoặc email có giá trị pháp lý như bản chính.',
]

const LOT_BASES = [
    'Căn cứ hợp đồng mua bán xăng dầu giữa **{ben_mua}** và **{ben_ban}**',
    'Công ty chúng tôi có nhu cầu đặt hàng lô với số lượng và đơn giá cụ thể như sau:',
]

export const SALES_PRINT_DEFINITIONS: Record<SalesPrintKind, KindDefinition> = {
    RETAIL_ORDER: {
        label: 'Đơn đặt hàng lẻ',
        description: 'Đơn bán lẻ không thu cước vận chuyển.',
        sections: ['bases', 'clauses'],
        placeholders: ORDER_PLACEHOLDERS,
        defaults: {
            title: 'ĐƠN ĐẶT HÀNG',
            subtitle: null,
            bases: [
                'Căn cứ hợp đồng mua bán xăng dầu giữa **{ben_mua}** và **{ben_ban}**.',
                '1. Công ty chúng tôi có nhu cầu đặt hàng **{ben_ban}**, cụ thể như sau:',
            ],
            intro: [],
            clauses: RETAIL_CLAUSES,
            ...ORDER_SIGNS,
            representativeSource: 'NONE',
        },
    },
    RETAIL_FREIGHT_ORDER: {
        label: 'Đơn đặt hàng lẻ theo cước',
        description: 'Đơn bán lẻ có thu cước vận chuyển (giá bán đã gồm cước).',
        sections: ['bases', 'clauses'],
        placeholders: {
            ...ORDER_PLACEHOLDERS,
            dia_diem_giao: 'Địa điểm giao nhận (tỉnh/thành của kho nhận)',
            lai_xe: 'Tên các lái xe trên đơn',
        },
        defaults: {
            title: 'ĐƠN ĐẶT HÀNG',
            subtitle: null,
            bases: [
                'Căn cứ hợp đồng mua bán xăng dầu giữa **{ben_mua}** và **{ben_ban}**.',
                '1. Công ty chúng tôi có nhu cầu đặt hàng **{ben_ban}**, cụ thể như sau:',
            ],
            intro: [],
            clauses: [
                ...RETAIL_CLAUSES,
                '5. Địa điểm giao nhận hàng: {dia_diem_giao}.',
                '6. Giá bán đã bao gồm cước vận chuyển.',
                '7. Công ty {ben_mua} ủy quyền cho lái xe là ông {lai_xe} ký biên bản giao nhận.',
            ],
            ...ORDER_SIGNS,
            representativeSource: 'NONE',
        },
    },
    LOT_ORDER: {
        label: 'Đơn đặt hàng lô xuất ngay',
        description: 'Đơn lô xuất hóa đơn ngay sau khi xác nhận đơn.',
        sections: ['bases', 'clauses'],
        placeholders: ORDER_PLACEHOLDERS,
        defaults: {
            title: 'ĐƠN ĐẶT HÀNG LÔ',
            subtitle: null,
            bases: LOT_BASES,
            intro: [],
            clauses: lotClauses('Ngay sau khi xác nhận đơn hàng', 'Thanh toán cùng ngày đặt hàng cũng như ngày nhận hóa đơn của lô hàng'),
            ...ORDER_SIGNS,
            representativeSource: 'NONE',
        },
    },
    LOT_PROGRESS_ORDER: {
        label: 'Đơn đặt hàng lô theo tiến độ',
        description: 'Đơn lô xuất hóa đơn theo tiến độ rút hàng.',
        sections: ['bases', 'clauses'],
        placeholders: ORDER_PLACEHOLDERS,
        defaults: {
            title: 'ĐƠN ĐẶT HÀNG LÔ',
            subtitle: null,
            bases: LOT_BASES,
            intro: [],
            clauses: lotClauses('Xuất hóa đơn theo tiến độ rút hàng', 'Thanh toán cùng ngày đặt hàng.'),
            ...ORDER_SIGNS,
            representativeSource: 'NONE',
        },
    },
    ORDER_LIST: {
        label: 'Bảng kê đơn đặt hàng',
        description: 'Các đơn của khách trong kỳ, mỗi đơn một dòng, để đối chiếu cuối tháng.',
        sections: ['subtitle', 'bases', 'intro', 'clauses', 'representative'],
        placeholders: {
            ...PARTIES,
            tu_ngay: 'Ngày đầu kỳ (ngày … tháng … năm …)',
            den_ngay: 'Ngày cuối kỳ (ngày … tháng … năm …)',
            ngay_lap: 'Ngày lập (ngày … tháng … năm …)',
            so_don: 'Số đơn trong bảng kê',
            tong_tien: 'Tổng tiền',
            bang_chu: 'Tổng tiền bằng chữ',
        },
        defaults: {
            title: 'BẢNG KÊ ĐƠN ĐẶT HÀNG',
            subtitle: '(Từ {tu_ngay} đến {den_ngay})',
            bases: [],
            intro: ['Hai bên thống nhất các đơn đặt hàng trong kỳ như sau:'],
            clauses: [
                'Tổng giá trị đơn đặt hàng bằng chữ: **{bang_chu}**.',
                'Bảng kê được lập thành 02 bản có giá trị pháp lý như nhau, mỗi bên giữ 01 bản để theo dõi và quản lý.',
            ],
            signLeft: 'XÁC NHẬN BÊN BÁN',
            signRight: 'XÁC NHẬN BÊN MUA',
            companySignSide: 'LEFT',
            representativeSource: 'SALES_OWNER',
        },
    },
    CONSIGNMENT_STATEMENT: {
        label: 'Bảng kê giao nhận kiêm đối chiếu hàng gửi',
        description: 'Theo tháng: tổng hợp hàng gửi theo chủng loại và kê từng chuyến xuất trả.',
        sections: ['subtitle', 'bases', 'intro', 'clauses', 'representative'],
        placeholders: {
            ...PARTIES,
            thang: 'Tháng (2 chữ số)',
            nam: 'Năm',
            tu_ngay: 'Ngày đầu kỳ (ngày … tháng … năm …)',
            den_ngay: 'Ngày cuối kỳ (ngày … tháng … năm …)',
            ngay_lap: 'Ngày lập (ngày … tháng … năm …)',
        },
        defaults: {
            title: 'BẢNG KÊ CHI TIẾT GIAO NHẬN HÀNG\nKIÊM ĐỐI CHIẾU HÀNG GỬI THÁNG {thang} NĂM {nam}',
            subtitle: '(Từ {tu_ngay} đến {den_ngay})',
            bases: [
                'Căn cứ vào hợp đồng và các phụ lục hợp đồng đã ký giữa {ben_ban} và {ben_mua};',
                'Căn cứ vào tình hình mua bán hàng hóa;',
                'Hôm nay, {ngay_lap}, chúng tôi gồm:',
            ],
            intro: ['Hai bên cùng tiến hành đối chiếu hàng hóa mua bán giao nhận hàng trong kỳ và tồn hàng gửi cuối kỳ, cụ thể như sau:'],
            clauses: ['Biên bản này được lập thành 02 bản, mỗi bên giữ 01 bản và có giá trị về pháp lý như nhau.'],
            signLeft: 'ĐẠI DIỆN BÊN A',
            signRight: 'ĐẠI DIỆN BÊN B',
            companySignSide: 'LEFT',
            representativeSource: 'DOCUMENT_OWNER',
        },
    },
    DEBT_RECONCILIATION: {
        label: 'Biên bản đối chiếu công nợ',
        description: 'Đối chiếu và xác nhận công nợ phải thu của khách trong một khoảng ngày.',
        sections: ['bases', 'intro', 'clauses', 'representative'],
        placeholders: {
            ...PARTIES,
            tu_ngay: 'Ngày đầu kỳ (ngày … tháng … năm …)',
            den_ngay: 'Ngày cuối kỳ (ngày … tháng … năm …)',
            ngay_lap: 'Ngày lập (ngày … tháng … năm …)',
            cong_no_dau_ky: 'Công nợ đầu kỳ',
            cong_no_cuoi_ky: 'Công nợ cuối kỳ',
            bang_chu: 'Công nợ cuối kỳ bằng chữ',
        },
        defaults: {
            title: 'BIÊN BẢN\nĐỐI CHIẾU VÀ XÁC NHẬN CÔNG NỢ',
            subtitle: null,
            bases: ['Căn cứ hợp đồng đã ký và tình hình mua bán giữa {ben_ban} và {ben_mua}', 'Hôm nay, {ngay_lap}, chúng tôi gồm:'],
            intro: ['Hai bên cùng nhau tiến hành đối chiếu công nợ mua bán hàng hóa, dịch vụ từ {tu_ngay} đến {den_ngay} như sau:'],
            clauses: [
                '**2. Kết luận**',
                'Như vậy tính hết {den_ngay} {ben_mua} còn nợ {ben_ban} số tiền là: **{cong_no_cuoi_ky} đồng**.',
                '**Bằng chữ: {bang_chu}.**',
                'Hai bên cùng nhau thống nhất nội dung trên và cùng ký tên dưới đây:',
                'Biên bản được lập thành 02 bản ghi có giá trị pháp lý như nhau, mỗi bên giữ 01 bản là cơ sở để thực hiện việc thanh toán giữa hai bên.',
            ],
            signLeft: 'ĐẠI DIỆN BÊN MUA',
            signRight: 'ĐẠI DIỆN BÊN BÁN',
            companySignSide: 'RIGHT',
            representativeSource: 'ACCOUNTING_OWNER',
        },
    },
    LOT_DELIVERY_LIST: {
        label: 'Bảng kê chi tiết giao nhận hàng (lô)',
        description: 'Theo một hóa đơn của đơn lô: kê từng chuyến xe đã giao.',
        sections: ['subtitle', 'intro', 'clauses', 'representative'],
        placeholders: {
            ...PARTIES,
            so_hoa_don: 'Số hóa đơn',
            ngay_hoa_don: 'Ngày hóa đơn (ngày … tháng … năm …)',
            tong_so_luong: 'Tổng số lượng',
        },
        defaults: {
            title: 'BẢNG KÊ CHI TIẾT GIAO NHẬN HÀNG',
            subtitle: '(Theo hóa đơn số {so_hoa_don} {ngay_hoa_don})',
            bases: [],
            intro: ['Bên A đã giao và bên B đã nhận các mặt hàng với chủng loại và số lượng cụ thể như sau:'],
            clauses: [
                'Bên bán đã giao và bên mua đã nhận đầy đủ số lượng hàng như kể trên.',
                'Bảng kê được lập thành 02 bản có giá trị pháp lý như nhau, mỗi bên giữ 01 bản để theo dõi và quản lý.',
            ],
            signLeft: 'XÁC NHẬN BÊN BÁN',
            signRight: 'XÁC NHẬN BÊN MUA',
            companySignSide: 'LEFT',
            representativeSource: 'DOCUMENT_OWNER',
        },
    },
}

/** Thay {cho_dien} bằng giá trị; chưa có số liệu thì in dòng chấm để điền tay; tên lạ giữ nguyên {…} để người sửa mẫu thấy. */
export function fillPlaceholders(text: string, vars: Record<string, string | null | undefined>) {
    return text.replace(/\{([a-z0-9_]+)\}/g, (all, key: string) => {
        const value = vars[key]
        if (!(key in vars)) return all
        return value === null || value === undefined || value === '' ? '..............................' : value
    })
}

export function fillContent(content: SalesPrintContent, vars: Record<string, string | null | undefined>): SalesPrintContent {
    const fill = (text: string) => fillPlaceholders(text, vars)
    return {
        ...content,
        title: fill(content.title),
        subtitle: content.subtitle ? fill(content.subtitle) : null,
        bases: content.bases.map(fill),
        intro: content.intro.map(fill),
        clauses: content.clauses.map(fill),
        signLeft: fill(content.signLeft),
        signRight: fill(content.signRight),
    }
}

/** Ngày theo giờ Việt Nam (chứng từ lưu ngày lịch ở UTC 00:00, giờ VN cộng 7 tiếng vẫn đúng ngày). */
function vnParts(value: Date | string) {
    const date = new Date(new Date(value).getTime() + 7 * 60 * 60 * 1000)
    return {
        day: String(date.getUTCDate()).padStart(2, '0'),
        month: String(date.getUTCMonth() + 1).padStart(2, '0'),
        year: String(date.getUTCFullYear()),
    }
}

/** "ngày 30 tháng 09 năm 2026" — cách ghi ngày trong câu chữ của mọi mẫu in bán hàng. */
export function vnDateWords(value: Date | string | null | undefined) {
    if (!value) return ''
    const { day, month, year } = vnParts(value)
    return `ngày ${day} tháng ${month} năm ${year}`
}

/** "Ngày 30 tháng 09 năm 2026" — đầu dòng. */
export function vnDateWordsCapital(value: Date | string | null | undefined) {
    const text = vnDateWords(value)
    return text ? `N${text.slice(1)}` : ''
}

/** "30-09-2026" — chỉ dùng trong ô bảng (cột hẹp). */
export function vnDateShort(value: Date | string | null | undefined) {
    if (!value) return ''
    const { day, month, year } = vnParts(value)
    return `${day}-${month}-${year}`
}
