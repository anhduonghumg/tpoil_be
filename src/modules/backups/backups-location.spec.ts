import { createHash, randomUUID } from 'crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'fs/promises'
import { join, parse, resolve } from 'path'
import { tmpdir } from 'os'
import { unzipSync } from 'fflate'
import { BackupsService } from './backups.service'
import type { BackupRecord } from './backup.types'

describe('backup locations', () => {
    let fixture: string
    let service: BackupsService
    let originalRoot: string | undefined
    const queue = {
        add: jest.fn().mockResolvedValue({}), getWorkers: jest.fn().mockResolvedValue([{}]),
        removeJobScheduler: jest.fn().mockResolvedValue(true), upsertJobScheduler: jest.fn().mockResolvedValue({}),
    }
    const audit = { record: jest.fn().mockResolvedValue({}) }
    const policy = { enabled: false, time: '02:00', retentionDays: 30, scope: 'DATABASE' as const }

    beforeEach(async () => {
        fixture = await mkdtemp(join(tmpdir(), 'tpoil-backup-location-'))
        originalRoot = process.env.BACKUP_DIR
        process.env.BACKUP_DIR = join(fixture, 'index')
        service = new BackupsService({ getQueue: () => queue } as any, audit as any)
        jest.clearAllMocks()
    })

    afterEach(async () => {
        jest.restoreAllMocks()
        if (originalRoot === undefined) delete process.env.BACKUP_DIR
        else process.env.BACKUP_DIR = originalRoot
        if (!fixture.startsWith(join(tmpdir(), 'tpoil-backup-location-'))) throw new Error('Invalid test cleanup path')
        await rm(fixture, { recursive: true, force: true })
    })

    async function oldBackup(directory?: string) {
        const id = randomUUID()
        const content = Buffer.from('existing backup')
        const row: BackupRecord = { id, name: 'Existing', scope: 'DATABASE', trigger: 'MANUAL', status: 'COMPLETED', createdAt: new Date().toISOString(), directory, checksum: createHash('sha256').update(content).digest('hex') }
        await mkdir(service.root, { recursive: true })
        await writeFile(join(service.root, `${id}.json`), JSON.stringify(row))
        await mkdir(directory || service.root, { recursive: true })
        await writeFile(join(directory || service.root, `${id}.zip`), content)
        return row
    }

    it('keeps the default directory compatible with existing installations', async () => {
        expect((await service.policy()).directory).toBe(service.root)
    })

    it('creates and checks a new directory with spaces, without leaving a probe file', async () => {
        const directory = join(fixture, 'My backups')
        const saved = await service.updatePolicy({ ...policy, directory }, 'admin')
        expect(saved.directory).toBe(directory)
        expect(await readdir(directory)).toEqual([])
        expect((await service.policy()).directory).toBe(directory)
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'BACKUP_DIRECTORY_UPDATE' }))
    })

    it('rejects relative paths, filesystem roots and publicly served folders', async () => {
        for (const directory of ['relative/backups', '', parse(fixture).root, resolve(), resolve('storage'), resolve('uploads', 'backups'), resolve('public', 'backups'), resolve('src', 'backups')]) {
            await expect(service.updatePolicy({ ...policy, directory }, 'admin')).rejects.toThrow()
        }
        expect(queue.removeJobScheduler).not.toHaveBeenCalled()
        expect((await service.policy()).directory).toBe(service.root)
    })

    it('rejects a file as destination without persisting the setting', async () => {
        const directory = join(fixture, 'not-a-folder')
        await writeFile(directory, 'preserve me')
        await expect(service.updatePolicy({ ...policy, directory }, 'admin')).rejects.toThrow('Không ghi được')
        expect(await readFile(directory, 'utf8')).toBe('preserve me')
        expect((await service.policy()).directory).toBe(service.root)
    })

    it('rejects a public folder reached through a symlink before creating children', async () => {
        const alias = join(fixture, 'public-alias')
        await symlink(resolve('public'), alias, process.platform === 'win32' ? 'junction' : 'dir')
        await expect(service.validateDirectory(join(alias, 'backups'))).rejects.toThrow('nằm ngoài')
    })

    it('keeps old downloads and checksums available after switching destinations', async () => {
        const old = await oldBackup()
        await service.updatePolicy({ ...policy, directory: join(fixture, 'new') }, 'admin')
        expect((await service.download(old.id, 'admin')).path).toBe(join(service.root, `${old.id}.zip`))
        expect((await service.verify(old.id, 'admin')).verification).toBe('VALID')
        expect(await service.records()).toHaveLength(1)
    })

    it('pins queued jobs to their selected directory and writes the archive there', async () => {
        const first = join(fixture, 'first')
        await service.updatePolicy({ ...policy, directory: first }, 'admin')
        const row = await service.create({ scope: 'DATABASE' }, 'admin')
        await service.updatePolicy({ ...policy, directory: join(fixture, 'second') }, 'admin')
        jest.spyOn(service as any, 'dump').mockImplementation(async (file: string) => { await writeFile(file, 'database fixture') })
        await service.process(row.id)
        const finished = await service.get(row.id)
        expect(finished).toMatchObject({ directory: first, status: 'COMPLETED' })
        expect((await service.download(row.id, 'admin')).path).toBe(join(first, `${row.id}.zip`))
        expect((await service.verify(row.id, 'admin')).verification).toBe('VALID')
        expect(await readdir(join(fixture, 'second'))).toEqual([])
    })

    it('omitting the new field preserves the saved location for older clients', async () => {
        const directory = join(fixture, 'custom')
        await service.updatePolicy({ ...policy, directory }, 'admin')
        await service.updatePolicy({ ...policy, retentionDays: 60 }, 'admin')
        expect((await service.policy()).directory).toBe(directory)
    })

    it('excludes all historical archive locations from a backup with files', async () => {
        ;(service as any).sourceRoot = fixture
        const oldDirectory = join(fixture, 'storage', 'old-backups')
        await oldBackup(oldDirectory)
        await mkdir(join(fixture, 'uploads'), { recursive: true })
        await writeFile(join(fixture, 'uploads', 'document.txt'), 'document')
        await writeFile(join(fixture, 'storage', 'business.txt'), 'business')
        const directory = join(fixture, 'storage', 'new-backups')
        await service.updatePolicy({ ...policy, directory }, 'admin')
        const row = await service.create({ scope: 'DATABASE_FILES' }, 'admin')
        jest.spyOn(service as any, 'dump').mockImplementation(async (file: string) => { await writeFile(file, 'database fixture') })
        await service.process(row.id)
        const files = Object.keys(unzipSync(await readFile(join(directory, `${row.id}.zip`))))
        expect(files).toEqual(expect.arrayContaining(['database.dump', 'storage/business.txt', 'uploads/document.txt']))
        expect(files.some(file => file.includes('old-backups') || file.includes('new-backups'))).toBe(false)
    })
})
