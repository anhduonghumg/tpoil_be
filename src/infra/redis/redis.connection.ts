// src/infra/redis/redis.connection.ts
import { Logger } from '@nestjs/common'
import IORedis from 'ioredis'

const logger = new Logger('Redis')

/** Thử lại giãn dần: 0,5s → 1s → 2s → 4s → 8s → tối đa 10s. */
const RETRY_BASE_MS = 500
const RETRY_MAX_MS = 10_000
/** Redis báo hết chỗ kết nối: kết nối cũ phía máy chủ cần thời gian mới được dọn, chờ lâu hơn. */
const RETRY_FULL_MS = 15_000
/** Đang mất kết nối thì cứ mỗi khoảng này mới nhắc lại một dòng, không in mỗi lần thử. */
const STILL_DOWN_LOG_EVERY_MS = 60_000

/**
 * Mỗi tiến trình mở nhiều kết nối Redis (một cho Queue, một cho từng Worker, hai cho
 * event bus thông báo), mỗi kết nối có nhãn để biết kết nối nào đang nói.
 *
 * Khi rớt mạng: thử lại giãn dần thay vì dồn dập, bật keep-alive TCP để sớm nhận ra kết nối
 * chết (đỡ để lại kết nối "ma" giữ chỗ phía máy chủ), và chỉ in lần lỗi đầu + một dòng nhắc
 * mỗi phút + một dòng khi kết nối lại — không in hàng trăm dòng giống nhau.
 */
export function createRedisConnection(label = 'shared') {
    const url = process.env.REDIS_URL
    if (!url) throw new Error('REDIS_URL is not defined')

    const isTls = url.startsWith('rediss://')

    let announced = false
    let downSince: number | null = null
    let attempts = 0
    let lastReminderAt = 0
    let serverFull = false

    const redis = new IORedis(url, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
        // Gửi gói keep-alive TCP sau 10s im lặng: kết nối đứt ngầm được phát hiện sớm.
        keepAlive: 10_000,
        connectTimeout: 10_000,
        retryStrategy: (times) => {
            const delay = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, times - 1), RETRY_MAX_MS)
            return serverFull ? Math.max(delay, RETRY_FULL_MS) : delay
        },
        ...(isTls ? { tls: {} } : {}),
    })

    const markDown = (reason: string) => {
        const now = Date.now()
        if (downSince === null) {
            downSince = now
            lastReminderAt = now
            logger.warn(`[${label}] mất kết nối, đang thử lại - ${reason}`)
            return
        }
        if (now - lastReminderAt >= STILL_DOWN_LOG_EVERY_MS) {
            lastReminderAt = now
            const seconds = Math.round((now - downSince) / 1000)
            logger.warn(`[${label}] vẫn chưa kết nối được sau ${seconds}s (${attempts} lần thử) - ${reason}`)
        }
    }

    redis.on('ready', () => {
        serverFull = false
        if (!announced) {
            announced = true
            logger.log(`[${label}] sẵn sàng`)
        } else if (downSince !== null) {
            const seconds = Math.round((Date.now() - downSince) / 1000)
            logger.log(`[${label}] đã kết nối lại sau ${seconds}s (${attempts} lần thử)`)
        }
        downSince = null
        attempts = 0
    })

    redis.on('error', (err) => {
        if (/max number of clients/i.test(err.message)) serverFull = true
        // Lỗi lúc đang khỏe (không phải lỗi mạng khi đang thử lại) thì luôn in.
        if (downSince === null && redis.status === 'ready') {
            logger.error(`[${label}] lỗi - ${err.message}`)
            return
        }
        markDown(err.message)
    })

    redis.on('reconnecting', () => {
        attempts++
    })

    redis.on('close', () => {
        if (redis.status !== 'end') markDown('kết nối đã đóng')
    })

    return redis
}
