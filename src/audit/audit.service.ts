import { Injectable } from '@nestjs/common'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { recordAudit, type AuditRecordInput } from './audit-record'

/** Ghi nhật ký hệ thống. Trong transaction nghiệp vụ thì gọi thẳng `recordAudit(tx, …)`. */
@Injectable()
export class AuditService {
    constructor(private readonly prisma: PrismaService) {}

    record(input: AuditRecordInput) {
        return recordAudit(this.prisma, input)
    }
}
