import { Inject, Injectable, Logger } from '@nestjs/common'
import type Redis from 'ioredis'
import { randomUUID } from 'crypto'
import { QUEUE_CONN } from './queue.tokens'

/** Serialize external side effects across web/worker processes, with a renewable
 * lease and a shared rate clock. Task IDs must still be idempotent at the provider. */
@Injectable()
export class RedisSerialExecutor {
    private readonly logger = new Logger(RedisSerialExecutor.name)
    constructor(@Inject(QUEUE_CONN) private readonly redis: Redis) {}
    async run<T>(key: string, minGapMs: number, work: () => Promise<T>): Promise<T> {
        const lockKey = `serial:${key}:lock`, clockKey = `serial:${key}:clock`, token = randomUUID(), leaseMs = 180_000
        // Keep lock wait + bounded provider HTTP calls below the invoice's
        // five-minute in-flight recovery lease.
        const deadline = Date.now() + 90_000
        while (await this.redis.set(lockKey, token, 'PX', leaseMs, 'NX') !== 'OK') {
            if (Date.now() >= deadline) throw new Error('Đang có tác vụ phát hành khác. Vui lòng thử lại sau.')
            await new Promise(resolve => setTimeout(resolve, 250))
        }
        let lost = false
        const renew = async () => {
            const count = await this.redis.eval('if redis.call("get",KEYS[1]) == ARGV[1] then return redis.call("pexpire",KEYS[1],ARGV[2]) else return 0 end', 1, lockKey, token, leaseMs)
            if (Number(count) !== 1) lost = true
        }
        const timer = setInterval(() => void renew().catch(() => { lost = true }), 30_000)
        timer.unref()
        try {
            const now = async () => { const [seconds, micros] = await this.redis.time(); return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000) }
            const last = Number(await this.redis.get(clockKey) ?? 0)
            const wait = last + Math.max(0, minGapMs) - await now()
            if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
            await renew()
            if (lost) throw new Error('Mất khóa điều phối phát hành; chưa gửi yêu cầu mới.')
            await this.redis.set(clockKey, String(await now()), 'PX', 86_400_000)
            const result = await work()
            if (lost) throw new Error('Mất kết nối điều phối khi phát hành. Tra cứu trạng thái hóa đơn trước khi thử lại.')
            return result
        } finally {
            clearInterval(timer)
            await this.redis.eval('if redis.call("get",KEYS[1]) == ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end', 1, lockKey, token).catch(error => this.logger.warn(`Chưa giải phóng được khóa: ${error.message}`))
        }
    }
}
