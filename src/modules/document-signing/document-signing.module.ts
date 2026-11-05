import { Module } from '@nestjs/common';
import { DocumentSigningService } from './document-signing.service';

@Module({ providers: [DocumentSigningService], exports: [DocumentSigningService] })
export class DocumentSigningModule {}
