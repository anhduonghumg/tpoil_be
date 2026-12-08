import { readFileSync } from 'node:fs'
import { unzipSync } from 'fflate'
import { createExtractorFromData } from 'node-unrar-js'

/**
 * Đọc gói khách gửi lại: PDF lẻ, ZIP, RAR (RAR4/RAR5). Chỉ lấy file PDF (kể cả trong thư mục con); file khác
 * hoặc file nén lồng trong file nén thì bỏ qua và ghi lý do.
 *
 * Chặn "file nén bom": giới hạn số file và tổng dung lượng SAU giải nén — kiểm tra theo kích thước ghi trong
 * file nén trước khi giải nén, rồi kiểm tra lại kích thước thật. Giải nén trong bộ nhớ, không ghi ra đĩa.
 */
export const INTAKE_LIMITS = { maxPdfs: 300, maxTotalBytes: 200 * 1024 * 1024, maxPdfBytes: 15 * 1024 * 1024 }

export type IntakeUpload = { name: string; buffer: Buffer }
export type IntakePdf = { name: string; buffer: Buffer; from?: string }
export type IntakeSkipped = { name: string; reason: string }

const isPdf = (b: Uint8Array) => b.length > 5 && Buffer.from(b.subarray(0, 5)).toString('latin1') === '%PDF-'
const isZip = (b: Uint8Array) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04
// RAR4: 52 61 72 21 1A 07 00 — RAR5: 52 61 72 21 1A 07 01 00
const isRar = (b: Uint8Array) => b.length > 7 && Buffer.from(b.subarray(0, 6)).toString('latin1') === 'Rar!\x1a\x07'
const baseName = (path: string) => path.split(/[\\/]/).pop() || path
const pdfName = (name: string) => /\.pdf$/i.test(name)
const archiveName = (name: string) => /\.(zip|rar|7z)$/i.test(name)

let wasmBinary: ArrayBuffer | undefined
function unrarWasm() {
    if (!wasmBinary) {
        const file = readFileSync(require.resolve('node-unrar-js/dist/js/unrar.wasm'))
        wasmBinary = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
    }
    return wasmBinary
}

export async function extractPdfs(uploads: IntakeUpload[]): Promise<{ pdfs: IntakePdf[]; skipped: IntakeSkipped[] }> {
    const pdfs: IntakePdf[] = []
    const skipped: IntakeSkipped[] = []
    let total = 0
    const accept = (name: string, data: Uint8Array, from?: string) => {
        if (pdfs.length >= INTAKE_LIMITS.maxPdfs) throw new Error(`Mỗi lần tối đa ${INTAKE_LIMITS.maxPdfs} file PDF.`)
        if (data.length > INTAKE_LIMITS.maxPdfBytes) return skipped.push({ name, reason: 'PDF quá lớn (tối đa 15 MB).' })
        if (!isPdf(data)) return skipped.push({ name, reason: 'Tên .pdf nhưng không phải PDF.' })
        total += data.length
        if (total > INTAKE_LIMITS.maxTotalBytes) throw new Error('Gói file quá lớn sau khi giải nén (tối đa 200 MB).')
        pdfs.push({ name, buffer: Buffer.from(data), from })
    }

    for (const upload of uploads) {
        const data = new Uint8Array(upload.buffer)
        if (isPdf(data)) {
            accept(upload.name, data)
        } else if (isZip(data)) {
            let planned = 0
            let entries: Record<string, Uint8Array>
            try {
                entries = unzipSync(data, {
                    filter: (file) => {
                        if (file.name.endsWith('/')) return false
                        if (!pdfName(file.name)) {
                            skipped.push({
                                name: `${upload.name} › ${file.name}`,
                                reason: archiveName(file.name) ? 'File nén lồng trong file nén — giải nén ra rồi gửi lại.' : 'Không phải PDF.',
                            })
                            return false
                        }
                        planned += file.originalSize
                        if (planned > INTAKE_LIMITS.maxTotalBytes) throw new Error('Gói file quá lớn sau khi giải nén (tối đa 200 MB).')
                        return true
                    },
                })
            } catch (error) {
                if (error instanceof Error && error.message.startsWith('Gói file quá lớn')) throw error
                skipped.push({ name: upload.name, reason: 'Không giải nén được ZIP (hỏng hoặc có mật khẩu).' })
                continue
            }
            for (const [name, content] of Object.entries(entries)) accept(baseName(name), content, upload.name)
        } else if (isRar(data)) {
            try {
                const extractor = await createExtractorFromData({ wasmBinary: unrarWasm(), data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer })
                const headers = [...extractor.getFileList().fileHeaders]
                const wanted: string[] = []
                let planned = 0
                for (const header of headers) {
                    if (header.flags.directory) continue
                    const label = `${upload.name} › ${header.name}`
                    if (!pdfName(header.name)) {
                        skipped.push({ name: label, reason: archiveName(header.name) ? 'File nén lồng trong file nén — giải nén ra rồi gửi lại.' : 'Không phải PDF.' })
                    } else if (header.flags.encrypted) {
                        skipped.push({ name: label, reason: 'File trong RAR có mật khẩu — gửi lại bản không đặt mật khẩu.' })
                    } else {
                        planned += header.unpSize
                        if (planned > INTAKE_LIMITS.maxTotalBytes) throw new Error('Gói file quá lớn sau khi giải nén (tối đa 200 MB).')
                        wanted.push(header.name)
                    }
                }
                if (wanted.length) {
                    for (const file of extractor.extract({ files: wanted }).files) {
                        if (file.extraction) accept(baseName(file.fileHeader.name), file.extraction, upload.name)
                    }
                }
            } catch (error) {
                if (error instanceof Error && (error.message.startsWith('Gói file quá lớn') || error.message.startsWith('Mỗi lần tối đa'))) throw error
                skipped.push({ name: upload.name, reason: 'Không giải nén được RAR (hỏng hoặc có mật khẩu).' })
            }
        } else {
            skipped.push({ name: upload.name, reason: /\.7z$/i.test(upload.name) ? 'Chưa nhận file 7z — nén lại bằng ZIP hoặc RAR.' : 'Không phải PDF, ZIP hay RAR.' })
        }
    }
    return { pdfs, skipped }
}
