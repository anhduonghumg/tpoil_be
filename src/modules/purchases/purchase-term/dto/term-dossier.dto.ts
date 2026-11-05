import { IsBoolean, IsOptional, IsString } from 'class-validator'

export class UpdateTermDossierItemDto {
    @IsOptional()
    @IsBoolean()
    hasPhoto?: boolean

    @IsOptional()
    @IsBoolean()
    hasOriginal?: boolean

    /** Bản đính kèm đã đủ chữ ký, dấu của hai bên. */
    @IsOptional()
    @IsBoolean()
    bothSigned?: boolean

    @IsOptional()
    @IsString()
    note?: string
}

export class UploadTermDossierFilesDto {
    @IsOptional()
    @IsString()
    note?: string
}
