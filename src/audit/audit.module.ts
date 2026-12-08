import { Module } from '@nestjs/common'
import { AuditService } from './audit.service'
import { AuditQueryService } from './audit-query.service'
import { AuditController } from './audit.controller'
import { PrismaModule } from 'src/infra/prisma/prisma.module'

@Module({
    imports: [PrismaModule],
    controllers: [AuditController],
    providers: [AuditService, AuditQueryService],
    exports: [AuditService],
})
export class AuditModule {}
