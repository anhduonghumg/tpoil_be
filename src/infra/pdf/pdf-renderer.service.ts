import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common'
import { PDFDocument } from 'pdf-lib'
import * as puppeteer from 'puppeteer-core'
import type { Browser, Page } from 'puppeteer-core'

export type PdfMargin = { top: string; right: string; bottom: string; left: string }
const DEFAULT_MARGIN: PdfMargin = { top: '12mm', right: '10mm', bottom: '12mm', left: '10mm' }

export type PdfRenderOptions = {
    margin?: PdfMargin
    /**
     * Gộp các chứng từ liền nhau cùng kiểu chữ vào một tài liệu (nhanh và nhẹ hơn nhiều). Chỉ bật cho mẫu
     * không đặt lề/khoảng cách trên thẻ body, vì body chỉ còn một cho cả đợt.
     */
    combine?: boolean
}

/** Số chứng từ gộp vào một lần dựng; in tập lớn chia đợt để người khác chen được vào giữa. */
export const PDF_CHUNK_SIZE = 50
/** Số lượt dựng chạy cùng lúc trên một tiến trình API (máy chủ 6 nhân: chừa CPU cho người dùng khác). */
const MAX_CONCURRENT = Math.max(1, Number(process.env.PDF_CONCURRENCY) || 2)
/** Quá số lượt đang chờ này thì báo bận ngay, không để hàng đợi dài vô hạn. */
const MAX_WAITING = 20
const RENDER_TIMEOUT_MS = 60_000
/** Không có lượt in nào trong khoảng này thì đóng Chrome trả RAM. */
const IDLE_CLOSE_MS = 60_000

const DOCUMENT = /^\s*<!doctype html>(?:(?!<style)[\s\S])*<style>((?:(?!<\/style>)[\s\S])*)<\/style>\s*<\/head>\s*<body>([\s\S]*)<\/body>\s*<\/html>\s*$/i

/**
 * Gộp các chứng từ liền nhau có cùng kiểu chữ vào một tài liệu, mỗi chứng từ bắt đầu ở trang mới.
 * Dựng một lần cho cả đợt nhanh hơn hẳn so với mở từng trang, và font chỉ nhúng một lần.
 */
export function combineDocuments(htmls: string[], chunkSize = PDF_CHUNK_SIZE): string[] {
    const result: string[] = []
    let css: string | null = null
    let bodies: string[] = []
    let first = ''
    const flush = () => {
        if (!bodies.length) return
        result.push(
            bodies.length === 1
                ? first
                : `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>In chứng từ</title><style>${css}
.print-doc + .print-doc { break-before: page; }</style></head><body>${bodies.map((body) => `<div class="print-doc">${body}</div>`).join('')}</body></html>`,
        )
        bodies = []
    }
    for (const html of htmls) {
        const match = DOCUMENT.exec(html)
        if (!match) {
            flush()
            result.push(html)
            continue
        }
        if (css !== match[1] || bodies.length >= chunkSize) flush()
        if (!bodies.length) {
            css = match[1]
            first = html
        }
        bodies.push(match[2])
    }
    flush()
    return result
}

/**
 * Dựng PDF / ảnh cho mọi mẫu in của hệ thống: một Chrome dùng chung cho cả tiến trình, tối đa
 * MAX_CONCURRENT lượt cùng lúc, lượt sau xếp hàng. Nhiều người cùng in không kéo chậm người khác.
 * Không tự gọi puppeteer.launch ở nơi khác.
 */
@Injectable()
export class PdfRendererService implements OnModuleDestroy {
    private readonly logger = new Logger(PdfRendererService.name)
    private browser: Promise<Browser> | null = null
    private active = 0
    private readonly waiting: Array<() => void> = []
    private idleTimer: NodeJS.Timeout | null = null

    /** Nhiều chứng từ thành một file PDF, theo đúng thứ tự. */
    async render(htmls: string[], options: PdfRenderOptions = {}): Promise<Buffer> {
        if (!htmls.length) throw new Error('PDF_RENDER_EMPTY')
        this.assertQueueOpen()
        const margin = options.margin ?? DEFAULT_MARGIN
        const documents = options.combine ? combineDocuments(htmls) : htmls
        const parts: Buffer[] = []
        // Xin lượt theo từng đợt: tập 300 đơn không giữ chỗ tới khi in xong.
        for (const document of documents) {
            parts.push(
                await this.withSlot(() =>
                    this.onPage(document, async (page) =>
                        Buffer.from(await page.pdf({ format: 'A4', printBackground: true, margin, timeout: RENDER_TIMEOUT_MS })),
                    ),
                ),
            )
        }
        if (parts.length === 1) return parts[0]

        const merged = await PDFDocument.create()
        for (const part of parts) {
            const source = await PDFDocument.load(part)
            for (const page of await merged.copyPages(source, source.getPageIndices())) merged.addPage(page)
        }
        return Buffer.from(await merged.save())
    }

    /** Dùng một trang đã nạp sẵn HTML, VD chụp ảnh. */
    async withPage<T>(html: string, run: (page: Page) => Promise<T>): Promise<T> {
        this.assertQueueOpen()
        return this.withSlot(() => this.onPage(html, run))
    }

    private assertQueueOpen() {
        if (this.waiting.length < MAX_WAITING) return
        throw new ServiceUnavailableException({
            code: 'PRINT_QUEUE_FULL',
            message: 'Đang có nhiều người cùng in. Vui lòng thử lại sau ít phút.',
        })
    }

    async onModuleDestroy() {
        await this.closeBrowser()
    }

    private async withSlot<T>(work: () => Promise<T>): Promise<T> {
        // Nhận lại chỗ của lượt vừa xong thì active giữ nguyên, không cộng thêm.
        if (this.active >= MAX_CONCURRENT) await new Promise<void>((resolve) => this.waiting.push(resolve))
        else this.active += 1
        if (this.idleTimer) {
            clearTimeout(this.idleTimer)
            this.idleTimer = null
        }
        try {
            return await work()
        } finally {
            const next = this.waiting.shift()
            if (next) next()
            else {
                this.active -= 1
                if (this.active === 0) this.scheduleIdleClose()
            }
        }
    }

    private async onPage<T>(html: string, run: (page: Page) => Promise<T>, retried = false): Promise<T> {
        const browser = await this.getBrowser()
        try {
            const page = await browser.newPage()
            try {
                page.setDefaultTimeout(RENDER_TIMEOUT_MS)
                // Mẫu in nhúng sẵn font và ảnh nên chờ 'load' là đủ; 'networkidle0' chờ thừa gần 1 giây mỗi lần.
                await page.setContent(html, { waitUntil: 'load', timeout: RENDER_TIMEOUT_MS })
                return await run(page)
            } finally {
                await page.close().catch(() => undefined)
            }
        } catch (error) {
            // Chrome chết giữa chừng (hết RAM, bị tắt): mở lại và thử đúng một lần.
            if (retried || browser.connected) throw error
            this.logger.warn('Chrome dựng PDF bị ngắt, mở lại và thử lần nữa')
            return this.onPage(html, run, true)
        }
    }

    private getBrowser(): Promise<Browser> {
        if (!this.browser) {
            const launching: Promise<Browser> = puppeteer.launch({
                executablePath: process.env.CHROME_PATH,
                headless: true,
                args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
            })
            this.browser = launching
            const forget = () => {
                if (this.browser === launching) this.browser = null
            }
            launching.then((browser) => browser.once('disconnected', forget), forget)
        }
        return this.browser
    }

    private scheduleIdleClose() {
        this.idleTimer = setTimeout(() => void this.closeBrowser(), IDLE_CLOSE_MS)
        this.idleTimer.unref()
    }

    private async closeBrowser() {
        if (this.idleTimer) clearTimeout(this.idleTimer)
        this.idleTimer = null
        const current = this.browser
        this.browser = null
        if (!current) return
        try {
            await (await current).close()
        } catch (error) {
            this.logger.warn(`Không đóng được Chrome dựng PDF: ${error instanceof Error ? error.message : String(error)}`)
        }
    }
}
