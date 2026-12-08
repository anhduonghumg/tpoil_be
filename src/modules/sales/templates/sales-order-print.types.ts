/**
 * Bốn mẫu đơn đặt hàng của kinh doanh, khác nhau ở bảng hàng và câu chữ (câu chữ sửa được ở Mẫu in bán hàng):
 *  RETAIL          — "ĐƠN ĐẶT HÀNG": có phương tiện / lái xe / kho nhận trên từng dòng.
 *  RETAIL_FREIGHT  — "ĐƠN ĐẶT HÀNG" lẻ có thu cước: thêm địa điểm giao, giá đã gồm cước, ủy quyền lái xe.
 *  LOT             — "ĐƠN ĐẶT HÀNG LÔ": xuất hóa đơn ngay sau khi xác nhận đơn hàng.
 *  LOT_BY_PROGRESS — "ĐƠN ĐẶT HÀNG LÔ": xuất hóa đơn theo tiến độ rút hàng.
 */
export type SalesOrderPrintVariant = 'RETAIL' | 'RETAIL_FREIGHT' | 'LOT' | 'LOT_BY_PROGRESS'

export type SalesOrderPrintLine = {
    index: number
    productName: string
    qty: number
    unitPrice: number
    /** Chiết khấu trên mỗi đơn vị — bản in ghi đúng con số này. */
    discountPerUnit: number
    transportFeePerUnit: number
    lineTotal: number
    vehiclePlate: string
    driverName: string
    warehouseName: string
}

export type SalesOrderPrintPaymentPlan = {
    dueDate: Date | string
    percent: number | null
    amount: number
}

export type SalesOrderPrintData = {
    variant: SalesOrderPrintVariant
    orderNo: string
    orderDate: Date | string

    /** Bên mua: khách hàng — đơn đặt hàng viết từ phía họ. */
    customerPartyId?: string
    buyerName: string
    buyerTaxCode: string
    buyerAddress: string

    /** Bên bán: pháp nhân của mình. */
    sellerName: string

    uomText: string
    paymentMethodText: string
    paymentTermType: 'SAME_DAY' | 'NET_DAYS'
    receiveDateText: string
    totalAmount: number
    /** Đơn có cước: tỉnh/thành của kho nhận, dùng cho "Địa điểm giao nhận hàng". */
    deliveryLocation?: string
    /** Đơn có cước: các lái xe trên đơn (bỏ trùng), dùng cho câu ủy quyền ký biên bản giao nhận. */
    driverNames?: string

    lines: SalesOrderPrintLine[]
    paymentPlans: SalesOrderPrintPaymentPlan[]
}
