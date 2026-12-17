import { execFile } from 'child_process'
import { access, readdir } from 'fs/promises'
import { resolvePgDump } from './pg-dump-path'

jest.mock('child_process', () => ({ execFile: jest.fn() }))
jest.mock('fs/promises', () => ({ access: jest.fn(), readdir: jest.fn() }))

describe('resolvePgDump', () => {
    beforeEach(() => {
        jest.resetAllMocks()
        ;(execFile as unknown as jest.Mock).mockImplementation((_file, _args, _options, callback) => callback(new Error('ENOENT')))
        ;(readdir as jest.Mock).mockResolvedValue([])
        ;(access as jest.Mock).mockRejectedValue(new Error('ENOENT'))
    })

    it('honors an explicit path, including spaces, without falling back', async () => {
        await expect(resolvePgDump({ PG_DUMP_PATH: ' D:\\PostgreSQL Tools\\pg_dump.exe ' }, 'win32')).resolves.toBe('D:\\PostgreSQL Tools\\pg_dump.exe')
        expect(execFile).not.toHaveBeenCalled()
        expect(readdir).not.toHaveBeenCalled()
    })

    it('keeps a working PATH installation', async () => {
        ;(execFile as unknown as jest.Mock).mockImplementation((_file, _args, _options, callback) => callback(null))
        await expect(resolvePgDump({}, 'win32')).resolves.toBe('pg_dump')
        expect(readdir).not.toHaveBeenCalled()
    })

    it('finds the newest installed Windows client and skips incomplete versions', async () => {
        ;(readdir as jest.Mock).mockImplementation(async directory => directory === 'D:\\Programs\\PostgreSQL' ? ['9.6', '17', '18', 'notes'] : [])
        ;(access as jest.Mock).mockImplementation(async executable => {
            if (executable !== 'D:\\Programs\\PostgreSQL\\17\\bin\\pg_dump.exe') throw new Error('ENOENT')
        })
        await expect(resolvePgDump({ ProgramFiles: 'D:\\Programs' }, 'win32')).resolves.toBe('D:\\Programs\\PostgreSQL\\17\\bin\\pg_dump.exe')
        expect((access as jest.Mock).mock.calls.map(call => call[0])).toEqual([
            'D:\\Programs\\PostgreSQL\\18\\bin\\pg_dump.exe', 'D:\\Programs\\PostgreSQL\\17\\bin\\pg_dump.exe',
        ])
    })

    it('falls back to the usual missing-client error when nothing is installed', async () => {
        await expect(resolvePgDump({}, 'win32')).resolves.toBe('pg_dump')
    })

    it('does not search Windows locations on Linux', async () => {
        await expect(resolvePgDump({}, 'linux')).resolves.toBe('pg_dump')
        expect(readdir).not.toHaveBeenCalled()
    })
})
