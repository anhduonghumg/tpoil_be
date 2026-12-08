import { IsArray, IsUUID } from 'class-validator'

/** Kho một đối tác vận hành — chiều ngược của "Đối tác vận hành kho" ở màn Kho. */
export class SetPartyWarehousesDto {
    @IsArray()
    @IsUUID('all', { each: true })
    warehouseIds!: string[]
}
