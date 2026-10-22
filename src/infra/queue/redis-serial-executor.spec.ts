import { RedisSerialExecutor } from './redis-serial-executor'

describe('Shared web/worker external-call serialization', () => {
    function redis() {
        const data = new Map<string, string>()
        return { data, set: jest.fn(async (key, value, ...args) => { if (args.includes('NX') && data.has(key)) return null; data.set(key, value); return 'OK' }),
            get: jest.fn(async key => data.get(key) ?? null), time: jest.fn(async () => [String(Math.floor(Date.now() / 1000)), String((Date.now() % 1000) * 1000)]),
            eval: jest.fn(async (script, _count, key, token) => { if (data.get(key) !== token) return 0; if (script.includes('pexpire')) return 1; data.delete(key); return 1 }),
        }
    }
    it('serializes two different service instances sharing the same Redis account key', async () => {
        const store = redis(), web = new RedisSerialExecutor(store as any), worker = new RedisSerialExecutor(store as any)
        let active = 0, maximum = 0
        const starts: number[] = []
        const send = async () => { active++; maximum = Math.max(maximum, active); starts.push(Date.now()); await new Promise(resolve => setTimeout(resolve, 10)); active--; return 'issued' }
        await Promise.all([web.run('account', 20, send), worker.run('account', 20, send)])
        expect(maximum).toBe(1)
        expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(20)
        expect(store.data.has('serial:account:lock')).toBe(false)
    })
    it('does not call the provider after losing the lease before a request', async () => {
        const store = redis(), executor = new RedisSerialExecutor(store as any), send = jest.fn()
        store.eval.mockResolvedValue(0)
        await expect(executor.run('account', 0, send)).rejects.toThrow('Mất khóa')
        expect(send).not.toHaveBeenCalled()
    })
    it('releases a failed request but preserves the shared spacing clock', async () => {
        const store = redis(), executor = new RedisSerialExecutor(store as any)
        await expect(executor.run('account', 0, async () => { throw Error('timeout') })).rejects.toThrow('timeout')
        expect(store.data.has('serial:account:lock')).toBe(false)
        expect(Number(store.data.get('serial:account:clock'))).toBeGreaterThan(0)
    })
})
