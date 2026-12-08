import { Body, Controller, Post, UseGuards } from '@nestjs/common'
import { ArrayMaxSize, IsArray, IsUUID } from 'class-validator'
import { PERMISSIONS } from 'src/common/auth/permissions.constant'
import { RequirePermissions } from 'src/common/auth/permissions.decorator'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { LoggedInGuard } from '../auth/guards/logged-in.guard'
import { IncomingOtherService } from './incoming-other.service'

class IncomingOtherLookupDto {
    @IsArray()
    @ArrayMaxSize(500)
    @IsUUID('all', { each: true })
    transactionIds!: string[]
}

/** "Tiền vào khác" ở tab Tiền vào: gợi ý NCC hoàn tiền / giải ngân cho dòng sao kê, nhãn dòng đã khớp. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('banking')
export class IncomingOtherController {
    constructor(private readonly incoming: IncomingOtherService) {}

    /** POST vì danh sách id dài (tối đa 500); chỉ đọc, không ghi gì. */
    @Post('incoming/other')
    @RequirePermissions(PERMISSIONS.banking.view)
    lookup(@Body() dto: IncomingOtherLookupDto) {
        return this.incoming.lookup(dto.transactionIds)
    }
}
