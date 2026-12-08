// src/modules/settlements/supplier-settlements/supplier-settlements.module.ts
import { Module } from '@nestjs/common'
import { SupplierSettlementsController } from './supplier-settlements.controller'
import { SupplierSettlementsService } from './supplier-settlements.service'
import { SupplierPayablesController } from './supplier-payables.controller'
import { SupplierPayablesService } from './supplier-payables.service'

@Module({
    controllers: [SupplierSettlementsController, SupplierPayablesController],
    providers: [SupplierSettlementsService, SupplierPayablesService],
    exports: [SupplierSettlementsService],
})
export class SupplierSettlementsModule {}
