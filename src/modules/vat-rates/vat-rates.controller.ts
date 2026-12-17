import { Body, Controller, Delete, Get, Param, Patch, Post, Query, ParseUUIDPipe } from '@nestjs/common'
import { CreateVatRateDto } from './dto/create-vat-rate.dto'
import { UpdateVatRateDto } from './dto/update-vat-rate.dto'
import { CreateVatRatePeriodDto, UpdateVatRatePeriodDto } from './dto/vat-rate-period.dto'
import { VatRatesService } from './vat-rates.service'

@Controller('vat-rates')
export class VatRatesController {
    constructor(private readonly service: VatRatesService) {}

    @Get()
    list(@Query('isActive') isActive?: string) {
        return this.service.list(isActive)
    }

    @Get('select')
    select() {
        return this.service.select()
    }

    @Get('periods')
    periods() {
        return this.service.listPeriods()
    }

    /** VAT áp dụng tại ngày `date` (YYYY-MM-DD), mặc định hôm nay. */
    @Get('at')
    rateAt(@Query('date') date?: string) {
        return this.service.rateAt(date)
    }

    @Post('periods')
    createPeriod(@Body() dto: CreateVatRatePeriodDto) {
        return this.service.createPeriod(dto)
    }

    @Patch('periods/:id')
    updatePeriod(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateVatRatePeriodDto) {
        return this.service.updatePeriod(id, dto)
    }

    @Delete('periods/:id')
    deletePeriod(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.deletePeriod(id)
    }

    @Post()
    create(@Body() dto: CreateVatRateDto) {
        return this.service.create(dto)
    }

    @Patch(':id')
    update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateVatRateDto) {
        return this.service.update(id, dto)
    }

    @Delete(':id')
    delete(@Param('id', ParseUUIDPipe) id: string) {
        return this.service.delete(id)
    }
}
