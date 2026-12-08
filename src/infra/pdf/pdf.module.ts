import { Global, Module } from '@nestjs/common'
import { PdfRendererService } from './pdf-renderer.service'

/** Global để mọi phân hệ trong một tiến trình dùng chung đúng một hàng đợi và một Chrome. */
@Global()
@Module({ providers: [PdfRendererService], exports: [PdfRendererService] })
export class PdfModule {}
