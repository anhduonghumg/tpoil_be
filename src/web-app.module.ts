import { InputWebModule } from './modules/purchases/input-invoices/input.module'
import { OutputWebModule } from './modules/sales/output-invoices/output.module'
import { Module } from '@nestjs/common'
import { ServeStaticModule } from '@nestjs/serve-static'
import { join } from 'path'

import { PrismaModule } from './infra/prisma/prisma.module'
import { QueueModule } from './infra/queue/queue.module'
import { PdfModule } from './infra/pdf/pdf.module'

import { AppLoggingModule } from './infra/logging/logging.module'

import { LookupsModule } from './modules/lookups/lookups.module'
import { ContractTypesModule } from './modules/contract-types/contract-types.module'
import { CustomersModule } from './modules/customers/customers.module'
import { EmployeesModule } from './modules/employees/employees.module'
import { DepartmentsModule } from './modules/departments/departments.module'
import { AuthModule } from './modules/auth/auth.module'
import { UsersModule } from './modules/users/users.module'
import { UploadModule } from './modules/uploads/uploads.module'
import { ContractsModule } from './modules/contracts/contracts.module'
import { ProductsModule } from './modules/products/products.module'
import { SupplierLocationsModule } from './modules/supplier-locations/supplier-locations.module'
import { PriceBulletinsModule } from './modules/price-bulletins/price-bulletins.module'
import { BankImportsModule } from './modules/banking/bank-imports/bank-imports.module'
import { PurchaseOrdersModule } from './modules/purchases/purchase-orders/purchase-orders.module'
import { GoodsReceiptsModule } from './modules/purchases/goods-receipts/goods-receipts.module'
import { SupplierInvoicesModule } from './modules/purchases/supplier-invoices/supplier-invoices.module'
import { CommercialLotsModule } from './modules/purchases/commercial-lots/commercial-lots.module'
import { CommercialPaymentsModule } from './modules/purchases/commercial-payments/commercial-payments.module'
import { CommercialRetailModule } from './modules/purchases/commercial-retail/commercial-retail.module'
import { SalesOrdersModule } from './modules/sales/sales-orders.module'
import { SupplierSettlementsModule } from './modules/settlements/supplier-settlements.module'

import { BackgroundJobsModule } from './modules/background-jobs/background-jobs.module'
import { JobArtifactsModule } from './modules/job-artifacts/job-artifacts.module'

import { AppModule as AppFeatureModule } from './modules/app/app.module'

import { MailModule } from './mail/mail.module'
import { CronWebModule } from './modules/cron/cron-web.module'
import { CronModule } from './modules/cron/cron.module'
import { DevDriveTestModule } from './modules/test/dev-drive-test.module'
import { BankAccountsModule } from './modules/bank-accounts/bank-accounts.module'
import { BankingModule } from './modules/banking/banking.module'
import { BankImportTemplatesModule } from './modules/bank-import-templates/bank-import-templates.module'
import { BankPurposesModule } from './modules/bank-purposes/bank-purposes.module'
import { PurchaseTermModule } from './modules/purchases/purchase-term/purchase-term.module'
import { WorkflowModule } from './modules/workflow/workflow.module'
import { CommodityPriceQuotesModule } from './modules/commodity-price-quotes/commodity-price-quotes.module'
import { VcbFxRatesModule } from './modules/vcb-fx-rates/vcb-fx-rates.module'
import { EnvironmentTaxesModule } from './modules/environment-taxes/environment-taxes.module'
import { OperationsModule } from './modules/operations/operations.module'
import { DailyReconciliationModule } from './modules/stock-reconciliation/daily-reconciliation.module'
import { VatRatesModule } from './modules/vat-rates/vat-rates.module'
import { NotificationsModule } from './modules/notifications/notifications.module'
import { OpeningBalancesModule } from './modules/opening-balances/opening-balances.module'
import { BackupsModule } from './modules/backups/backups.module'
import { ArchiveModule } from './modules/archive/archive.module'

@Module({
    imports: [
        PrismaModule,
        ArchiveModule,
        QueueModule,
        PdfModule,
        AppLoggingModule,

        ServeStaticModule.forRoot({
            rootPath: join(process.cwd(), 'uploads'),
            serveRoot: '/static',
            serveStaticOptions: { index: false, fallthrough: false, etag: true },
        }),

        AppFeatureModule,

        LookupsModule,
        ContractTypesModule,
        CustomersModule,
        EmployeesModule,
        DepartmentsModule,
        AuthModule,
        UsersModule,
        UploadModule,
        ContractsModule,
        ProductsModule,
        SupplierLocationsModule,
        PriceBulletinsModule,
        PurchaseTermModule,
        WorkflowModule,
        CommodityPriceQuotesModule,
        VcbFxRatesModule,
        EnvironmentTaxesModule,
        OperationsModule,
        DailyReconciliationModule,
        VatRatesModule,
        NotificationsModule,
        OpeningBalancesModule,
        BackupsModule,

        BankingModule,
        BankPurposesModule,
        BankImportsModule,
        BankAccountsModule,
        BankImportTemplatesModule,
        PurchaseOrdersModule,
        GoodsReceiptsModule,
        SupplierInvoicesModule,
        InputWebModule,
        OutputWebModule,
        CommercialLotsModule,
        CommercialPaymentsModule,
        CommercialRetailModule,
        SalesOrdersModule,
        SupplierSettlementsModule,

        BackgroundJobsModule,
        JobArtifactsModule,
        CronWebModule,
        CronModule,

        DevDriveTestModule,

        MailModule,
    ],
})
export class WebModule {}
