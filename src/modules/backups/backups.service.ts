import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common'
import { createHash, randomUUID } from 'crypto'
import { createReadStream, createWriteStream } from 'fs'
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'fs/promises'
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'path'
import { spawn } from 'child_process'
import archiver from 'archiver'
import { QueueFactory } from 'src/infra/queue/queue.factory'
import { AuditService } from 'src/audit/audit.service'
import { BackupPolicyDto, BackupQueryDto, CreateBackupDto } from './backup.dto'
import { BACKUP_QUEUE, BACKUP_SCHEDULE, BackupPolicy, BackupRecord, DEFAULT_BACKUP_POLICY } from './backup.types'
import { resolvePgDump } from './pg-dump-path'

@Injectable()
export class BackupsService {
    readonly root = resolve(process.env.BACKUP_DIR || join(process.cwd(), 'storage', 'backups'))
    private readonly sourceRoot = process.cwd()

    constructor(private readonly queues: QueueFactory, private readonly audit: AuditService) {}

    private async writeJson(path: string, value: unknown) {
        await mkdir(this.root, { recursive: true, mode: 0o700 })
        const temp = `${path}.${randomUUID()}.tmp`
        await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 })
        await rename(temp, path)
    }

    private recordPath(id: string) { return join(this.root, `${id}.json`) }
    private archivePath(row: BackupRecord) { return join(row.directory || this.root, `${row.id}.zip`) }

    /** Do not allow archives to become accessible through public/static routes. */
    async validateDirectory(value: string) {
        const input = value.trim()
        if (!input || !isAbsolute(input) || input.includes('\0')) throw new BadRequestException('Nhập đường dẫn thư mục tuyệt đối, ví dụ D:\\Backups\\TPOIL hoặc /srv/backups/tpoil.')
        const directory = resolve(input)
        const blocked = ['public', 'uploads', 'dist', 'src', 'node_modules', '.git'].map(folder => resolve(this.sourceRoot, folder))
        const sources = [this.sourceRoot, resolve(this.sourceRoot, 'storage')]
        const inside = (parent: string, target: string) => target === parent || target.startsWith(parent + sep)
        const assertAllowed = (target: string, roots: string[], sourceRoots: string[]) => {
            if (target === parse(target).root || roots.some(root => inside(root, target)) || sourceRoots.some(root => inside(target, root))) {
                throw new BadRequestException('Chọn thư mục riêng cho backup, nằm ngoài thư mục public, uploads và mã nguồn hệ thống.')
            }
        }
        assertAllowed(directory, blocked, sources)
        // Resolve the nearest existing parent before creating anything (including symlink aliases).
        let parent = directory
        const tail: string[] = []
        let canonicalParent: string
        while (true) {
            try { canonicalParent = await realpath(parent); break }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === parse(parent).root) {
                    throw new BadRequestException('Không truy cập được thư mục sao lưu. Kiểm tra đường dẫn và quyền truy cập.')
                }
                tail.unshift(basename(parent))
                parent = resolve(parent, '..')
            }
        }
        const canonical = join(canonicalParent, ...tail)
        const canonicalBlocked = await Promise.all(blocked.map(root => realpath(root).catch(() => root)))
        const canonicalSources = await Promise.all(sources.map(root => realpath(root).catch(() => root)))
        assertAllowed(canonical, canonicalBlocked, canonicalSources)
        const probe = join(canonical, `.tpoil-write-check-${randomUUID()}`)
        try {
            await mkdir(canonical, { recursive: true, mode: 0o700 })
            await writeFile(probe, '', { flag: 'wx', mode: 0o600 })
            await rm(probe)
        } catch {
            throw new BadRequestException('Không ghi được vào thư mục sao lưu. Kiểm tra ổ đĩa và quyền ghi của tài khoản chạy web/worker.')
        }
        return canonical
    }

    async policy(): Promise<BackupPolicy> {
        try {
            const stored = JSON.parse(await readFile(join(this.root, 'policy.json'), 'utf8'))
            return { ...DEFAULT_BACKUP_POLICY, ...stored, directory: stored.directory || this.root }
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_BACKUP_POLICY, directory: this.root }
            throw error
        }
    }

    async updatePolicy(dto: BackupPolicyDto, actorId: string) {
        const previous = await this.policy()
        const directory = await this.validateDirectory(dto.directory ?? previous.directory ?? this.root)
        const policy: BackupPolicy = { ...dto, directory, timezone: 'Asia/Ho_Chi_Minh' }
        const queue = this.queues.getQueue(BACKUP_QUEUE)
        if (dto.enabled) {
            const [hour, minute] = dto.time.split(':').map(Number)
            await queue.upsertJobScheduler(BACKUP_SCHEDULE, { pattern: `${minute} ${hour} * * *`, tz: policy.timezone }, {
                name: 'scheduled-backup', data: { scheduled: true }, opts: { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
            })
        } else await queue.removeJobScheduler(BACKUP_SCHEDULE)
        await this.writeJson(join(this.root, 'policy.json'), policy)
        await this.log('BACKUP_POLICY_UPDATE', actorId, undefined, `Cập nhật lịch sao lưu: ${policy.enabled ? policy.time : 'tạm dừng'}, lưu ${policy.retentionDays} ngày`)
        if (directory !== previous.directory) {
            await this.log('BACKUP_DIRECTORY_UPDATE', actorId, undefined, `Đổi nơi lưu bản sao lưu mới: ${directory}`)
        }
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
            storage: { type: 'LOCAL', directory: policy.directory, defaultDirectory: this.root, encrypted: false, offsite: false },
        }
    }

    async get(id: string): Promise<BackupRecord> {
        try { return JSON.parse(await readFile(this.recordPath(id), 'utf8')) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundException('Không tìm thấy bản sao lưu.'); throw error }
    }

    async create(dto: CreateBackupDto, actorId?: string, scheduled = false) {
        const queue = this.queues.getQueue(BACKUP_QUEUE)
        if (!scheduled && !(await queue.getWorkers()).length) throw new ServiceUnavailableException('Tiến trình backup chưa hoạt động. Hãy khởi động worker trước khi tạo bản sao lưu.')
        const policy = await this.policy()
        const record: BackupRecord = {
            id: randomUUID(), name: `TPOIL_${new Date().toISOString().replace(/[:.]/g, '-')}`,
            scope: dto.scope, note: dto.note?.trim(), actorId, trigger: scheduled ? 'SCHEDULED' : 'MANUAL',
            status: 'QUEUED', createdAt: new Date().toISOString(), stage: 'Đang chờ worker',
            directory: policy.directory || this.root,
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
        const checksum = await this.hash(this.archivePath(row)).catch(() => null)
        row.verification = checksum === row.checksum ? 'VALID' : 'INVALID'
        row.verifiedAt = new Date().toISOString()
        await this.writeJson(this.recordPath(id), row)
        await this.log('BACKUP_VERIFY', actorId, id, `Kiểm tra SHA-256: ${row.verification}`)
        return row
    }

    async download(id: string, actorId: string) {
        const row = await this.get(id)
        if (row.status !== 'COMPLETED' || row.verification === 'INVALID') throw new BadRequestException('Bản sao lưu chưa sẵn sàng hoặc kiểm tra không hợp lệ.')
        await stat(this.archivePath(row)).catch(() => { throw new NotFoundException('Tệp sao lưu không còn trên máy chủ.') })
        await this.log('BACKUP_DOWNLOAD', actorId, id, `Tải bản sao lưu ${row.name}`)
        return { path: this.archivePath(row), name: `${row.name}.zip` }
    }

    async remove(id: string, actorId?: string) {
        const row = await this.get(id)
        if (['RUNNING', 'QUEUED'].includes(row.status)) throw new ConflictException('Không thể xóa tác vụ đang chờ hoặc đang chạy.')
        if (row.status === 'COMPLETED') {
            const completed = (await this.records()).filter(item => item.status === 'COMPLETED')
            if (completed.length <= 1 || completed[0].id === id) throw new ConflictException('Giữ lại bản sao lưu thành công mới nhất để bảo vệ dữ liệu.')
        }
        await this.log('BACKUP_DELETE', actorId, id, `Xóa bản sao lưu ${row.name}`)
        await rm(this.archivePath(row), { force: true })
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
        const executable = await resolvePgDump()
        await new Promise<void>((resolveDump, reject) => {
            const child = spawn(executable, ['--format=custom', '--no-owner', '--no-acl', '--file', path], {
                env, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], timeout: 3_600_000,
            })
            // Do not persist pg_dump stderr: connection diagnostics may contain secrets.
            child.stderr?.resume()
            child.once('error', (error: NodeJS.ErrnoException) => reject(new Error(error.code === 'ENOENT' ? 'Không tìm thấy pg_dump. Cài PostgreSQL client hoặc cấu hình PG_DUMP_PATH trên worker.' : 'Không khởi động được pg_dump.')))
            child.once('close', code => code === 0 ? resolveDump() : reject(new Error('pg_dump không hoàn tất. Kiểm tra kết nối, quyền truy cập và phiên bản PostgreSQL client trên worker.')))
        })
    }

    private async pack(row: BackupRecord, dumpPath: string) {
        const excluded = [...new Set([this.root, row.directory || this.root, ...(await this.records()).map(item => item.directory || this.root)])]
        const excludedReal = await Promise.all(excluded.map(directory => realpath(directory).catch(() => directory)))
        const path = `${this.archivePath(row)}.partial`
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
                if (entry.isSymbolicLink() || [...excluded, ...excludedReal].some(directory => full === directory || full.startsWith(directory + sep))) continue
                if (entry.isDirectory()) await walk(full, base)
                else if (entry.isFile()) archive.file(full, { name: `${basename(base)}/${relative(base, full).split(sep).join('/')}` })
            }
        }
        try {
            if (row.scope === 'DATABASE_FILES') for (const folder of ['uploads', 'storage']) await walk(resolve(this.sourceRoot, folder), resolve(this.sourceRoot, folder))
            await archive.finalize()
            await finished
            await rename(path, this.archivePath(row))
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
        const dumpPath = join(row.directory || this.root, `${id}.dump.partial`)
        row.status = 'RUNNING'; row.startedAt = new Date().toISOString(); row.stage = 'Đang sao lưu PostgreSQL'
        await this.writeJson(this.recordPath(id), row)
        try {
            // Recheck with the worker's OS account before dumping any data.
            const directory = await this.validateDirectory(row.directory || this.root)
            if (directory !== (row.directory || this.root)) throw new Error('Không thể sao lưu vì đường dẫn thư mục đã thay đổi. Tạo lại bản sao lưu sau khi kiểm tra nơi lưu.')
            await this.dump(dumpPath)
            row.stage = 'Đang đóng gói và tính mã kiểm tra'
            await this.writeJson(this.recordPath(id), row)
            await this.pack(row, dumpPath)
            row.size = (await stat(this.archivePath(row))).size
            row.checksum = await this.hash(this.archivePath(row))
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
            await rm(`${this.archivePath(row)}.partial`, { force: true })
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
