import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common'
import { createHash, randomUUID } from 'crypto'
import { createReadStream, createWriteStream } from 'fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'fs/promises'
import { basename, join, relative, resolve, sep } from 'path'
import { spawn } from 'child_process'
import archiver from 'archiver'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { AuditService } from 'src/audit/audit.service'
import { BackupPolicyDto, BackupQueryDto, CreateBackupDto } from './backup.dto'
import { BACKUP_QUEUE, BACKUP_SCHEDULE, BackupPolicy, BackupRecord, DEFAULT_BACKUP_POLICY } from './backup.types'

@Injectable()
export class BackupsService {
    readonly root = resolve(process.env.BACKUP_DIR || join(process.cwd(), 'storage', 'backups'))

    constructor(private readonly queues: QueueFactory, private readonly audit: AuditService) {}

    private async writeJson(path: string, value: unknown) {
        await mkdir(this.root, { recursive: true, mode: 0o700 })
        const temp = `${path}.${randomUUID()}.tmp`
        await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 })
        await rename(temp, path)
    }

    private recordPath(id: string) { return join(this.root, `${id}.json`) }
    private archivePath(id: string) { return join(this.root, `${id}.zip`) }

    async policy(): Promise<BackupPolicy> {
        try { return JSON.parse(await readFile(join(this.root, 'policy.json'), 'utf8')) }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_BACKUP_POLICY }
            throw error
        }
    }

    async updatePolicy(dto: BackupPolicyDto, actorId: string) {
        const policy: BackupPolicy = { ...dto, timezone: 'Asia/Ho_Chi_Minh' }
        const queue = this.queues.getQueue(BACKUP_QUEUE)
        if (dto.enabled) {
            const [hour, minute] = dto.time.split(':').map(Number)
            await queue.upsertJobScheduler(BACKUP_SCHEDULE, { pattern: `${minute} ${hour} * * *`, tz: policy.timezone }, {
                name: 'scheduled-backup', data: { scheduled: true }, opts: { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
            })
        } else await queue.removeJobScheduler(BACKUP_SCHEDULE)
        await this.writeJson(join(this.root, 'policy.json'), policy)
        await this.log('BACKUP_POLICY_UPDATE', actorId, undefined, `Cập nhật lịch sao lưu: ${policy.enabled ? policy.time : 'tạm dừng'}, lưu ${policy.retentionDays} ngày`)
        return policy
    }

    async records(): Promise<BackupRecord[]> {
        let names: string[]
        try { names = await readdir(this.root) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
        const records = await Promise.all(names.filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).map(async name => {
            return JSON.parse(await readFile(join(this.root, name), 'utf8')) as BackupRecord
        }))
        return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    }

    async list(query: BackupQueryDto) {
        const records = await this.records()
        const keyword = query.keyword?.trim().toLocaleLowerCase('vi')
        const filtered = records.filter(row => (!query.status || row.status === query.status) && (!query.trigger || row.trigger === query.trigger) &&
            (!keyword || `${row.name} ${row.note || ''} ${row.id}`.toLocaleLowerCase('vi').includes(keyword)))
        return { items: filtered.slice((query.page - 1) * query.pageSize, query.page * query.pageSize), total: filtered.length }
    }

    async summary() {
        const [records, policy, scheduler, workers] = await Promise.all([
            this.records(), this.policy(), this.queues.getQueue(BACKUP_QUEUE).getJobScheduler(BACKUP_SCHEDULE),
            this.queues.getQueue(BACKUP_QUEUE).getWorkers(),
        ])
        const successful = records.filter(row => row.status === 'COMPLETED')
        const since = Date.now() - 30 * 86_400_000
        const recent = records.filter(row => Date.parse(row.createdAt) >= since && ['COMPLETED', 'FAILED'].includes(row.status))
        return {
            policy, lastBackup: successful[0] || null,
            active: records.find(row => row.status === 'QUEUED' || row.status === 'RUNNING') || null,
            total: records.length, completed: successful.length,
            failed: records.filter(row => row.status === 'FAILED').length,
            totalSize: successful.reduce((total, row) => total + (row.size || 0), 0),
            successRate: recent.length ? Math.round(recent.filter(row => row.status === 'COMPLETED').length / recent.length * 100) : null,
            nextRun: policy.enabled && scheduler?.next ? new Date(scheduler.next).toISOString() : null,
            workerOnline: workers.length > 0,
            storage: { type: 'LOCAL', encrypted: false, offsite: false },
        }
    }

    async get(id: string): Promise<BackupRecord> {
        try { return JSON.parse(await readFile(this.recordPath(id), 'utf8')) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundException('Không tìm thấy bản sao lưu.'); throw error }
    }

    async create(dto: CreateBackupDto, actorId?: string, scheduled = false) {
        const queue = this.queues.getQueue(BACKUP_QUEUE)
        if (!scheduled && !(await queue.getWorkers()).length) throw new ServiceUnavailableException('Tiến trình backup chưa hoạt động. Hãy khởi động worker trước khi tạo bản sao lưu.')
        const record: BackupRecord = {
            id: randomUUID(), name: `TPOIL_${new Date().toISOString().replace(/[:.]/g, '-')}`,
            scope: dto.scope, note: dto.note?.trim(), actorId, trigger: scheduled ? 'SCHEDULED' : 'MANUAL',
            status: 'QUEUED', createdAt: new Date().toISOString(), stage: 'Đang chờ worker',
        }
        await this.writeJson(this.recordPath(record.id), record)
        try {
            await queue.add('create-backup', { id: record.id }, {
                jobId: record.id, attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { count: 100 },
            })
        } catch {
            await this.writeJson(this.recordPath(record.id), { ...record, status: 'FAILED', error: 'Không đưa được tác vụ vào hàng đợi.', completedAt: new Date().toISOString() })
            throw new ServiceUnavailableException('Không kết nối được hàng đợi sao lưu.')
        }
        await this.log('BACKUP_CREATE', actorId, record.id, `Yêu cầu sao lưu ${record.name}`)
        return record
    }

    private async hash(path: string) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(path)) hash.update(chunk)
        return hash.digest('hex')
    }

    async verify(id: string, actorId: string) {
        const row = await this.get(id)
        if (row.status !== 'COMPLETED') throw new BadRequestException('Chỉ kiểm tra bản sao lưu đã hoàn tất.')
        const checksum = await this.hash(this.archivePath(id)).catch(() => null)
        row.verification = checksum === row.checksum ? 'VALID' : 'INVALID'
        row.verifiedAt = new Date().toISOString()
        await this.writeJson(this.recordPath(id), row)
        await this.log('BACKUP_VERIFY', actorId, id, `Kiểm tra SHA-256: ${row.verification}`)
        return row
    }

    async download(id: string, actorId: string) {
        const row = await this.get(id)
        if (row.status !== 'COMPLETED' || row.verification === 'INVALID') throw new BadRequestException('Bản sao lưu chưa sẵn sàng hoặc kiểm tra không hợp lệ.')
        await stat(this.archivePath(id)).catch(() => { throw new NotFoundException('Tệp sao lưu không còn trên máy chủ.') })
        await this.log('BACKUP_DOWNLOAD', actorId, id, `Tải bản sao lưu ${row.name}`)
        return { path: this.archivePath(id), name: `${row.name}.zip` }
    }

    async remove(id: string, actorId?: string) {
        const row = await this.get(id)
        if (['RUNNING', 'QUEUED'].includes(row.status)) throw new ConflictException('Không thể xóa tác vụ đang chờ hoặc đang chạy.')
        if (row.status === 'COMPLETED') {
            const completed = (await this.records()).filter(item => item.status === 'COMPLETED')
            if (completed.length <= 1 || completed[0].id === id) throw new ConflictException('Giữ lại bản sao lưu thành công mới nhất để bảo vệ dữ liệu.')
        }
        await this.log('BACKUP_DELETE', actorId, id, `Xóa bản sao lưu ${row.name}`)
        await rm(this.archivePath(id), { force: true })
        await rm(this.recordPath(id))
        return { id }
    }

    private async dump(path: string) {
        if (!process.env.DATABASE_URL) throw new Error('Chưa cấu hình DATABASE_URL.')
        const url = new URL(process.env.DATABASE_URL)
        const env = {
            ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username),
            PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
            ...(url.searchParams.has('sslmode') ? { PGSSLMODE: url.searchParams.get('sslmode')! } : {}),
        }
        await new Promise<void>((resolveDump, reject) => {
            const child = spawn(process.env.PG_DUMP_PATH || 'pg_dump', ['--format=custom', '--no-owner', '--no-acl', '--file', path], {
                env, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], timeout: 3_600_000,
            })
            // Do not persist pg_dump stderr: connection diagnostics may contain secrets.
            child.stderr?.resume()
            child.once('error', (error: NodeJS.ErrnoException) => reject(new Error(error.code === 'ENOENT' ? 'Không tìm thấy pg_dump. Cài PostgreSQL client hoặc cấu hình PG_DUMP_PATH trên worker.' : 'Không khởi động được pg_dump.')))
            child.once('close', code => code === 0 ? resolveDump() : reject(new Error('pg_dump không hoàn tất. Kiểm tra kết nối, quyền truy cập và phiên bản PostgreSQL client trên worker.')))
        })
    }

    private async pack(row: BackupRecord, dumpPath: string) {
        const path = `${this.archivePath(row.id)}.partial`
        const archive = archiver('zip', { zlib: { level: 6 } })
        const output = createWriteStream(path, { mode: 0o600 })
        const finished = new Promise<void>((resolvePack, reject) => {
            output.once('close', resolvePack)
            output.once('error', reject)
            archive.once('error', reject)
            archive.once('warning', reject)
        })
        // Attach the rejection handler before traversing files.
        void finished.catch(() => undefined)
        archive.pipe(output)
        archive.file(dumpPath, { name: 'database.dump' })
        archive.append(JSON.stringify({ ...row, format: 1, databaseFormat: 'PostgreSQL custom', filesConsistentWithDatabase: false }, null, 2), { name: 'manifest.json' })
        archive.append('Restore into an isolated PostgreSQL database with pg_restore --no-owner --no-acl --exit-on-error. Verify business totals before switching production. Files are copied online and are not an atomic snapshot of the database. Secrets, source code, Redis and external Drive files are not included. See docs/backup-center.md.', { name: 'RESTORE.txt' })
        const walk = async (directory: string, base: string) => {
            let entries
            try { entries = await readdir(directory, { withFileTypes: true }) }
            catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && directory === base) return; throw error }
            for (const entry of entries) {
                const full = join(directory, entry.name)
                if (full === this.root || full.startsWith(this.root + sep) || entry.isSymbolicLink()) continue
                if (entry.isDirectory()) await walk(full, base)
                else if (entry.isFile()) archive.file(full, { name: `${basename(base)}/${relative(base, full).split(sep).join('/')}` })
            }
        }
        try {
            if (row.scope === 'DATABASE_FILES') for (const folder of ['uploads', 'storage']) await walk(resolve(folder), resolve(folder))
            await archive.finalize()
            await finished
            await rename(path, this.archivePath(row.id))
        } catch (error) {
            archive.abort()
            output.destroy()
            throw error
        }
    }

    async process(id: string) {
        const row = await this.get(id)
        // BullMQ can redeliver a stalled job. Never overwrite a completed archive.
        if (row.status === 'COMPLETED') return
        const dumpPath = join(this.root, `${id}.dump.partial`)
        row.status = 'RUNNING'; row.startedAt = new Date().toISOString(); row.stage = 'Đang sao lưu PostgreSQL'
        await this.writeJson(this.recordPath(id), row)
        try {
            await this.dump(dumpPath)
            row.stage = 'Đang đóng gói và tính mã kiểm tra'
            await this.writeJson(this.recordPath(id), row)
            await this.pack(row, dumpPath)
            row.size = (await stat(this.archivePath(id))).size
            row.checksum = await this.hash(this.archivePath(id))
            row.status = 'COMPLETED'; row.completedAt = new Date().toISOString(); row.stage = 'Hoàn tất'
            delete row.error
            await this.writeJson(this.recordPath(id), row)
            const policy = await this.policy()
            const cutoff = Date.now() - policy.retentionDays * 86_400_000
            // Retention never deletes the latest successful copy, even after a long outage.
            for (const old of (await this.records()).filter(item => item.id !== id && ['COMPLETED', 'FAILED'].includes(item.status) && Date.parse(item.createdAt) < cutoff)) {
                await this.remove(old.id).catch(() => undefined)
            }
        } catch (error) {
            row.status = 'FAILED'; row.completedAt = new Date().toISOString(); row.stage = 'Thất bại'
            row.error = error instanceof Error && error.message.startsWith('Không') ? error.message : 'Không hoàn tất sao lưu. Kiểm tra dung lượng lưu trữ và cấu hình worker.'
            await this.writeJson(this.recordPath(id), row)
            throw new Error(row.error)
        } finally {
            await rm(dumpPath, { force: true })
            await rm(`${this.archivePath(id)}.partial`, { force: true })
        }
    }

    async markFailed(id: string) {
        const row = await this.get(id)
        if (row.status === 'COMPLETED' || row.status === 'FAILED') return
        await this.writeJson(this.recordPath(id), { ...row, status: 'FAILED', stage: 'Thất bại', error: 'Worker bị gián đoạn; hãy tạo lại bản sao lưu.', completedAt: new Date().toISOString() })
    }

    private log(action: string, actorId?: string, id?: string, summary?: string) {
        return this.audit.record({ entityType: 'SYSTEM_BACKUP', action, actorId, entityId: id, summary, source: actorId ? 'WEB' : 'SYSTEM' })
    }
}
