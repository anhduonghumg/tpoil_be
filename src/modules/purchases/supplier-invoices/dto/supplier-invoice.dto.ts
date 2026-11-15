import { ArrayMinSize, IsArray, IsDateString, IsNumber, IsOptional, IsString, IsUUID, ValidateNested } from 'class-validator'
import { Type } from 'class-transformer'

export class CreateSupplierInvoiceLineDto {
    // Area-based lot invoices inherit their receiving scope from the source PO line.
    @IsOptional()
    @IsUUID()
    supplierLocationId?: string

    @IsUUID()
    productId!: string

    /**
     * Required whenever the invoice is created from a purchase order.  A product
     * can occur on more than one purchase-order line (for example, at different
     * supplier depots), so productId alone is not a safe way to identify its
     * source line.
     */
    @IsOptional()
    @IsUUID()
    purchaseOrderLineId?: string

    @IsNumber()
    qty!: number

    @IsOptional()
    @IsNumber()
    tempC?: number

    @IsOptional()
    @IsNumber()
    density?: number

    @IsOptional()
    @IsNumber()
    standardQtyV15?: number

    @IsOptional()
    @IsNumber()
    unitPrice?: number

    @IsOptional()
    @IsNumber()
    taxRate?: number

    @IsOptional()
    @IsNumber()
    discountAmount?: number

    @IsOptional()
    @IsUUID()
    goodsReceiptId?: string
}

export class CreateSupplierInvoiceDto {
    @IsUUID()
    supplierCustomerId!: string

    @IsOptional()
    @IsUUID()
    purchaseOrderId?: string

    @IsString()
    invoiceNo!: string

    @IsOptional()
    @IsString()
    invoiceSymbol?: string

    @IsOptional()
    @IsString()
    invoiceTemplate?: string

    @IsDateString()
    invoiceDate!: string

    @IsOptional()
    @IsString()
    note?: string

    @IsOptional()
    @IsString()
    sourceFileId?: string

    @IsOptional()
    @IsString()
    sourceFileUrl?: string

    @IsOptional()
    @IsString()
    sourceFileName?: string

    @IsOptional()
    @IsString()
    sourceFileChecksum?: string

    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => CreateSupplierInvoiceLineDto)
    lines!: CreateSupplierInvoiceLineDto[]
}

export class PostSupplierInvoiceDto {
    @IsOptional()
    @IsString()
    note?: string
}

export class VoidSupplierInvoiceDto {
    @IsOptional()
    @IsString()
    reason?: string
}

/** Sửa hóa đơn nháp: NCC và đơn mua giữ nguyên, thay toàn bộ phần đầu và các dòng. */
export class UpdateSupplierInvoiceDto {
    @IsString()
    invoiceNo!: string

    @IsOptional()
    @IsString()
    invoiceSymbol?: string

    @IsOptional()
    @IsString()
    invoiceTemplate?: string

    @IsDateString()
    invoiceDate!: string

    @IsOptional()
    @IsString()
    note?: string

    @IsOptional()
    @IsString()
    sourceFileId?: string | null

    @IsOptional()
    @IsString()
    sourceFileUrl?: string | null

    @IsOptional()
    @IsString()
    sourceFileName?: string | null

    @IsOptional()
    @IsString()
    sourceFileChecksum?: string | null

    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => CreateSupplierInvoiceLineDto)
    lines!: CreateSupplierInvoiceLineDto[]
}
