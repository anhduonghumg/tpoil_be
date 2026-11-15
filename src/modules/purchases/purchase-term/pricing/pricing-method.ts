import { TermPricingMethod } from '@prisma/client'

/**
 * Kiểu giá theo NCC. Hiện chỉ Công ty TNHH Hải Linh (MST 2600261303) tính kiểu riêng:
 * mua lại một phần hàng trên tàu, nhận tại kho NCC. Các NCC khác tính kiểu chuẩn.
 * Nhận diện theo mã số thuế (không đổi), dự phòng theo mã NCC.
 */
const HAI_LINH_TAX_CODES = new Set(['2600261303'])
const HAI_LINH_CODES = new Set(['HAILINH'])

export function pricingMethodOfSupplier(supplier?: { taxCode?: string | null; code?: string | null } | null): TermPricingMethod {
    if (!supplier) return TermPricingMethod.STANDARD
    const tax = supplier.taxCode?.replace(/\D/g, '') ?? ''
    const code = supplier.code?.trim().toUpperCase() ?? ''
    return HAI_LINH_TAX_CODES.has(tax) || HAI_LINH_CODES.has(code) ? TermPricingMethod.HAI_LINH : TermPricingMethod.STANDARD
}
