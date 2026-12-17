import { SalesDocumentsPrintService } from './print-templates/sales-documents-print.service'
import { SalesDocumentsPrintController, SalesPrintTemplatesController } from './print-templates/sales-print-templates.controller'
import { SalesPrintTemplatesService } from './print-templates/sales-print-templates.service'
import { Module } from '@nestjs/common'
import { SalesQuotaController } from './sales-quota.controller'
import { SalesQuotaService } from './sales-quota.service'
import { DocumentSigningModule } from '../document-signing/document-signing.module'
import { SalesSigningController } from './signing/sales-signing.controller'
import { SalesSignableProviders } from './signing/sales-signable.providers'
import { DocumentCheckController } from './document-check/document-check.controller'
import { DocumentCheckService } from './document-check/document-check.service'
import { DocumentCheckQueryService } from './document-check/document-check-query.service'
import { DocumentCheckPrintService } from './document-check/document-check-print.service'
import { DocumentCheckSweeper } from './document-check/document-check.sweeper'
import { BackgroundJobsModule } from '../background-jobs/background-jobs.module'
import { SalesInvoiceBatchesService } from './sales-invoice-batches.service'
import { SalesInvoiceBatchesController } from './sales-invoice-batches.controller'
import { ContractsModule } from '../contracts/contracts.module'
import { InventoryCoreService } from 'src/modules/inventory/inventory-core.service'
import { AccountingInventoryService } from 'src/modules/inventory/accounting-inventory.service'
import { SalesIssuePostingService } from 'src/modules/inventory/sales-issue-posting.service'
import { PurchaseTermCostLayerService } from 'src/modules/purchases/purchase-term/purchase-term-cost-layer.service'
import { SalesOrdersController } from './sales-orders.controller'
import { SalesOrdersService } from './sales-orders.service'
import { NccReleaseListService } from './ncc-release-list.service'
import { SalesApprovalsController } from './sales-approvals.controller'
import { SalesApprovalsService } from './sales-approvals.service'
import { SalesDeliveriesController } from './sales-deliveries.controller'
import { SalesReturnsController } from './sales-returns.controller'
import { SalesReturnsService } from './sales-returns.service'
import { SalesDeliveriesService } from './sales-deliveries.service'
import { SalesReconciliationController } from './sales-reconciliation.controller'
import { SalesReconciliationService } from './sales-reconciliation.service'
import {
    SalesCustomerStockController,
    SalesLotController,
    SalesWithdrawalsController,
} from './sales-lot.controller'
import { SalesLotService } from './sales-lot.service'
import { SalesWithdrawalsService } from './sales-withdrawals.service'
import { ReceivablesController } from './receivables.controller'
import { ReceivablesService } from './receivables.service'
import { ReceivableInterestController } from './receivable-interest.controller'
import { ReceivableInterestService } from './receivable-interest.service'
import { SalesPaymentPlansController } from './sales-payment-plans.controller'
import { SalesPaymentPlansService } from './sales-payment-plans.service'
import { Customer360Controller } from './customer-360.controller'
import { Customer360Service } from './customer-360.service'
import { SalesCreditController } from './sales-credit.controller'
import { SalesCreditService } from './sales-credit.service'
import { SalesOrderPrintService } from './sales-order-print.service'
import { SalesConsignmentStatementService } from './sales-consignment-statement.service'
import { ConsignmentLedgerService } from './consignment-ledger.service'
import { SalesInvoiceRegisterService } from './sales-invoice-register.service'
import { SalesInvoiceRegisterController } from './sales-invoice-register.controller'
import { SalesDiscountController } from './sales-discount.controller'
import { SalesDiscountService } from './sales-discount.service'
import { MailService } from 'src/mail/mail.service'
import { PartyMerchantService } from 'src/modules/customers/party-merchant.service'
import { SalesInvoicesController } from './sales-invoices.controller'
import { SalesInvoicesService } from './sales-invoices.service'
import { SalesProfitabilityController } from './sales-profitability.controller'
import { SalesAliasController } from './sales-alias.controller'
import { SalesAliasService } from './sales-alias.service'
import { SalesQuickEntryController } from './quick-entry/sales-quick-entry.controller'
import { SalesQuickEntryService } from './quick-entry/sales-quick-entry.service'
import { DeepSeekClientService } from 'src/infra/deepseek/deepseek-client.service'
import { SalesProfitabilityService } from './sales-profitability.service'
import { MisaClientService } from 'src/infra/misa/misa-client.service'
import { SalesOrderChecksService } from './sales-order-checks.service'
import { SalesOrderStatusService } from './sales-order-status.service'
import { SalesOrderWorkflowService } from './sales-order-workflow.service'
import { SalesReservationService } from './sales-reservation.service'
import { SalesWarehouseScopeService } from './sales-warehouse-scope.service'
import { SalesWorkflowEventsService } from './sales-workflow-events.service'
import { SalesOrderAdjustmentsController } from './sales-order-adjustments.controller'
import { SalesOrderAdjustmentsService } from './sales-order-adjustments.service'
import { SalesDashboardController } from './sales-dashboard.controller'
import { SalesDashboardService } from './sales-dashboard.service'
import { SalesManagementReportController } from './sales-management-report.controller'
import { SalesManagementReportService } from './sales-management-report.service'
import { SalesReceivableOverdueNotificationService } from './sales-receivable-overdue-notification.service'
import { SalesHoldReallocationController } from './sales-hold-reallocation.controller'
import { SalesHoldReallocationService } from './sales-hold-reallocation.service'

@Module({
    imports: [ContractsModule, BackgroundJobsModule, DocumentSigningModule],
    controllers: [
        SalesPrintTemplatesController,
        SalesDocumentsPrintController,
        SalesSigningController,
        SalesInvoiceBatchesController,
        SalesOrdersController,
        SalesApprovalsController,
        SalesDeliveriesController,
        SalesReturnsController,
        SalesReconciliationController,
        SalesLotController,
        SalesWithdrawalsController,
        SalesCustomerStockController,
        SalesInvoiceRegisterController,
        SalesInvoicesController,
        SalesProfitabilityController,
        SalesAliasController,
        SalesQuickEntryController,
        ReceivablesController,
        ReceivableInterestController,
        SalesPaymentPlansController,
        Customer360Controller,
        SalesCreditController,
        SalesDiscountController,
        SalesOrderAdjustmentsController,
        SalesDashboardController,
        SalesManagementReportController,
        SalesHoldReallocationController,
        SalesQuotaController,
        DocumentCheckController,
    ],
    providers: [
        SalesSignableProviders,
        DocumentCheckService,
        DocumentCheckQueryService,
        DocumentCheckPrintService,
        DocumentCheckSweeper,
        SalesInvoiceBatchesService,
        InventoryCoreService,
        AccountingInventoryService,
        PurchaseTermCostLayerService,
        SalesIssuePostingService,
        SalesOrdersService,
        NccReleaseListService,
        SalesOrderPrintService,
        SalesPrintTemplatesService,
        SalesDocumentsPrintService,
        SalesConsignmentStatementService,
        ConsignmentLedgerService,
        SalesInvoiceRegisterService,
        SalesOrderChecksService,
        SalesQuotaService,
        SalesOrderStatusService,
        SalesOrderWorkflowService,
        SalesWorkflowEventsService,
        SalesReservationService,
        SalesDeliveriesService,
        SalesReturnsService,
        SalesReconciliationService,
        SalesLotService,
        SalesWithdrawalsService,
        ReceivablesService,
        ReceivableInterestService,
        SalesPaymentPlansService,
        Customer360Service,
        SalesCreditService,
        SalesDiscountService,
        PartyMerchantService,
        MailService,
        MisaClientService,
        SalesInvoicesService,
        SalesProfitabilityService,
        SalesAliasService,
        DeepSeekClientService,
        SalesQuickEntryService,
        SalesWarehouseScopeService,
        SalesApprovalsService,
        SalesOrderAdjustmentsService,
        SalesDashboardService,
        SalesManagementReportService,
        SalesReceivableOverdueNotificationService,
        SalesHoldReallocationService,
    ],
    exports: [
        ConsignmentLedgerService,
        SalesInvoiceBatchesService,
        SalesOrdersService,
        SalesOrderWorkflowService,
        SalesDeliveriesService,
        SalesLotService,
        SalesWithdrawalsService,
        ReceivablesService,
        SalesInvoicesService,
        SalesProfitabilityService,
        SalesAliasService,
        SalesQuickEntryService,
        SalesHoldReallocationService,
    ],
})
export class SalesOrdersModule {}
