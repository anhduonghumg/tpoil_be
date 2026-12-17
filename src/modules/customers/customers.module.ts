import { Module } from '@nestjs/common'
import { AuditModule } from 'src/audit/audit.module'
import { PrismaModule } from 'src/infra/prisma/prisma.module'
import { CustomersController } from './customers.controller'
import { CustomersService } from './customers.service'
import { CustomerOverviewService } from './customer-overview.service'
import { ContractsModule } from '../contracts/contracts.module'
import { CustomerAddressesController } from './customer-addresses.controller'
import { CustomerAddressesService } from './customer-addresses.service'
import { CustomerGroupsController } from './customer-groups.controller'
import { CustomerGroupsService } from './customer-groups.service'
import { PartyMerchantService } from './party-merchant.service'
import { CustomerImportController } from './customer-import.controller'
import { CustomerImportService } from './customer-import.service'
import { MerchantTypesController } from './merchant-types.controller'
import { MerchantTypesService } from './merchant-types.service'

@Module({
    imports: [PrismaModule, AuditModule, ContractsModule],
    controllers: [CustomerImportController, CustomersController, CustomerAddressesController, CustomerGroupsController, MerchantTypesController],
    providers: [
        CustomersService,
        CustomerOverviewService,
        CustomerAddressesService,
        CustomerGroupsService,
        PartyMerchantService,
        CustomerImportService,
        MerchantTypesService,
    ],
    exports: [CustomersService, PartyMerchantService],
})
export class CustomersModule {}
