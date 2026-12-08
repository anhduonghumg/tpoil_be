import * as puppeteer from 'puppeteer-core'
import { PDFDocument } from 'pdf-lib'
import { documentHtml } from 'src/modules/sales/print-templates/print-common'
import { combineDocuments, PdfRendererService } from './pdf-renderer.service'

jest.mock('puppeteer-core', () => ({ launch: jest.fn() }))

const doc = (name: string, css = '') => documentHtml(name, `<p>${name}</p>`, css)

describe('combineDocuments', () => {
    it('keeps a single document untouched', () => {
        expect(combineDocuments([doc('a')])).toEqual([doc('a')])
    })
    it('combines neighbours with the same style, in order, and splits by chunk size', () => {
        const result = combineDocuments(['a', 'b', 'c', 'd', 'e'].map((name) => doc(name)), 2)
        expect(result).toHaveLength(3)
        expect(result[0]).toMatch(/<p>a<\/p>[\s\S]*<p>b<\/p>/)
        expect(result[1]).toMatch(/<p>c<\/p>[\s\S]*<p>d<\/p>/)
        expect(result[2]).toBe(doc('e'))
    })
    it('does not mix different styles and preserves order', () => {
        const result = combineDocuments([doc('a'), doc('b', '.x{}'), doc('c')])
        expect(result).toEqual([doc('a'), doc('b', '.x{}'), doc('c')])
    })
    it('never merges a document whose head or body carries extra styling', () => {
        const twoStyles = '<!doctype html><html><head><style>a{}</style><style>b{}</style></head><body>x</body></html>'
        const bodyAttr = '<!doctype html><html><head><style>a{}</style></head><body class="x">x</body></html>'
        expect(combineDocuments([twoStyles, twoStyles, bodyAttr, bodyAttr])).toEqual([twoStyles, twoStyles, bodyAttr, bodyAttr])
    })
    it('renders unrecognised html on its own', () => {
        expect(combineDocuments([doc('a'), '<p>x</p>', doc('b')])).toEqual([doc('a'), '<p>x</p>', doc('b')])
    })
})

describe('PdfRendererService', () => {
    let running = 0
    let peak = 0
    let fail: ((call: number) => Error | null) | null = null
    let calls = 0
    let browsers: Array<{ connected: boolean; close: jest.Mock; newPage: jest.Mock; once: jest.Mock }> = []

    beforeEach(() => {
        running = peak = calls = 0
        fail = null
        browsers = []
        ;(puppeteer.launch as jest.Mock).mockReset().mockImplementation(async () => {
            const listeners: Array<() => void> = []
            const browser = {
                connected: true,
                once: jest.fn((_event: string, listener: () => void) => listeners.push(listener)),
                drop: () => {
                    browser.connected = false
                    listeners.forEach((listener) => listener())
                },
                close: jest.fn(async () => undefined),
                newPage: jest.fn(async () => ({
                    setDefaultTimeout: jest.fn(),
                    setContent: jest.fn(async () => undefined),
                    close: jest.fn(async () => undefined),
                    pdf: jest.fn(async () => {
                        running += 1
                        peak = Math.max(peak, running)
                        await new Promise((resolve) => setTimeout(resolve, 10))
                        running -= 1
                        const error = fail?.(++calls)
                        if (error) {
                            if (error.message === 'crash') browser.drop()
                            throw error
                        }
                        const pdf = await PDFDocument.create()
                        pdf.addPage()
                        return pdf.save()
                    }),
                })),
            }
            browsers.push(browser)
            return browser
        })
    })

    it('shares one browser and never renders more than two at once', async () => {
        const service = new PdfRendererService()
        await Promise.all(Array.from({ length: 8 }, (_, index) => service.render([doc(String(index))])))
        expect(puppeteer.launch).toHaveBeenCalledTimes(1)
        expect(peak).toBe(2)
        await service.onModuleDestroy()
        expect(browsers[0].close).toHaveBeenCalledTimes(1)
    })

    it('releases the slot after a failure', async () => {
        const service = new PdfRendererService()
        fail = (call) => (call <= 4 ? new Error('boom') : null)
        const results = await Promise.allSettled(Array.from({ length: 4 }, () => service.render([doc('a')])))
        expect(results.every((result) => result.status === 'rejected')).toBe(true)
        await expect(service.render([doc('b')])).resolves.toBeInstanceOf(Buffer)
        await service.onModuleDestroy()
    })

    it('reopens the browser once when it dies mid-render', async () => {
        const service = new PdfRendererService()
        fail = (call) => (call === 1 ? new Error('crash') : null)
        await expect(service.render([doc('a')])).resolves.toBeInstanceOf(Buffer)
        expect(puppeteer.launch).toHaveBeenCalledTimes(2)
        await service.onModuleDestroy()
    })

    it('recovers after a failed launch', async () => {
        const service = new PdfRendererService()
        ;(puppeteer.launch as jest.Mock).mockRejectedValueOnce(new Error('no chrome'))
        await expect(service.render([doc('a')])).rejects.toThrow('no chrome')
        await expect(service.render([doc('a')])).resolves.toBeInstanceOf(Buffer)
        await service.onModuleDestroy()
    })

    it('rejects when the queue is full', async () => {
        const service = new PdfRendererService()
        const queued = Array.from({ length: 22 }, () => service.render([doc('a')]))
        await expect(service.render([doc('b')])).rejects.toMatchObject({ response: { code: 'PRINT_QUEUE_FULL' } })
        await Promise.all(queued)
        await service.onModuleDestroy()
    })
})
