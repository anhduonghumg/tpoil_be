import { Controller, UseGuards } from '@nestjs/common'
import { LoggedInGuard } from 'src/modules/auth/guards/logged-in.guard'
import { PermissionsGuard } from 'src/common/auth/permissions.guard'
import { CommercialLotDossierController } from '../commercial-lots/commercial-lot-dossier.controller'

/** Hồ sơ đơn mua thương mại lẻ: cùng 4 mục, cùng API và cách lưu với hồ sơ đơn lô. */
@UseGuards(LoggedInGuard, PermissionsGuard)
@Controller('commercial-retail-purchases')
export class CommercialRetailDossierController extends CommercialLotDossierController {}
