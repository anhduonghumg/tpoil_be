import { ForbiddenException } from '@nestjs/common'

/**
 * Maker-checker (spec v1.2 D5): người lập/gửi chứng từ không được tự duyệt nó. Quản trị hệ
 * thống được miễn; tắt toàn bộ bằng SALES_MAKER_CHECKER=0 (môi trường thử).
 *
 * Đơn bán và phiếu rút đã tự kiểm tra từ trước; hàm này dùng cho các chứng từ duyệt khác
 * (phiếu điều chỉnh đơn bán, điều chỉnh giảm đơn lô) để luật giống nhau ở mọi nơi.
 */
export function assertNotMaker(
    actor: { userId?: string | null; permissions?: string[] },
    makerIds: Array<string | null | undefined>,
    documentLabel: string,
) {
    if (process.env.SALES_MAKER_CHECKER === '0') return
    if (!actor.userId) return
    if (new Set(actor.permissions ?? []).has('system.rbac.admin')) return
    if (makerIds.some((id) => id && id === actor.userId)) {
        throw new ForbiddenException({
            code: 'SALES_APPROVAL_MAKER_CHECKER',
            message: `Người lập ${documentLabel} không được tự duyệt ${documentLabel} của mình.`,
        })
    }
}
