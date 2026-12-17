// Phải đứng đầu: cố định múi giờ Việt Nam trước khi bất kỳ module nào tạo Date.
import './common/timezone'
import { NestFactory } from '@nestjs/core'
import { Logger } from 'nestjs-pino'
import { BadRequestException, ValidationPipe } from '@nestjs/common'
import { TransformInterceptor } from './common/http/transform.interceptor'
import { HttpExceptionFilter } from './common/http/http-exception.filter'
import { WebModule } from './web-app.module'
import session from 'express-session'
import passport from 'passport'
import helmet from 'helmet'
import pgSession from 'connect-pg-simple'
import { Pool } from 'pg'
import type IORedis from 'ioredis'
import { QUEUE_CONN } from './infra/queue/queue.tokens'
import 'dotenv/config'

async function bootstrap() {
    const production = process.env.NODE_ENV === 'production'
    const allowedOrigins = (process.env.CORS_ORIGINS || (production ? '' : 'http://localhost:5173,http://192.168.1.65:5173'))
        .split(',').map(origin => origin.trim()).filter(Boolean)
    if (production && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)) {
        throw new Error('Production requires SESSION_SECRET with at least 32 characters')
    }
    if (production && allowedOrigins.length === 0) throw new Error('Production requires CORS_ORIGINS')
    const app = await NestFactory.create(WebModule, { bufferLogs: true })
    app.setGlobalPrefix('api')
    app.enableShutdownHooks()
    // Production topology: one trusted reverse proxy; API port is not published.
    if (production) app.getHttpAdapter().getInstance().set('trust proxy', 1)

    app.enableCors({
        origin: allowedOrigins,
        credentials: true,
    })

    app.useLogger(app.get(Logger))

    app.use(
        helmet({
            crossOriginResourcePolicy: { policy: 'cross-origin' },
            crossOriginEmbedderPolicy: false,
        }),
    )

    const PgSession = pgSession(session)
    const pgPool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000, query_timeout: 3000 })
    pgPool.on('error', error => app.get(Logger).error({ err: error }, 'Session database connection error'))
    const express = app.getHttpAdapter().getInstance()
    express.get('/healthz', (_req, res) => res.json({ status: 'ok' }))
    // Hàng đợi (hóa đơn, PDF, thông báo) cần Redis: Redis hỏng thì cũng báo chưa sẵn sàng.
    const redis = app.get<IORedis>(QUEUE_CONN, { strict: false })
    const withTimeout = <T>(work: Promise<T>, ms: number) =>
        Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref())])
    express.get('/readyz', async (_req, res) => {
        const [database, queue] = await Promise.allSettled([
            pgPool.query('SELECT 1'),
            redis.status === 'ready' ? withTimeout(redis.ping(), 2000) : Promise.reject(new Error(redis.status)),
        ])
        const checks = { database: database.status === 'fulfilled' ? 'ok' : 'down', redis: queue.status === 'fulfilled' ? 'ok' : 'down' }
        const ok = checks.database === 'ok' && checks.redis === 'ok'
        res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'unavailable', checks })
    })
    app.use(
        session({
            name: 'sid',
            secret: process.env.SESSION_SECRET!,
            store: new PgSession({
                pool: pgPool,
                tableName: 'session',
                schemaName: 'public',
                createTableIfMissing: true,
                pruneSessionInterval: 60 * 10,
                ttl: 60 * 60 * 8,
            }),
            resave: false,
            saveUninitialized: false,
            rolling: true,
            cookie: {
                httpOnly: true,
                secure: production,
                sameSite: 'lax',
                maxAge: 30 * 60 * 1000,
            },
        }),
    )

    app.use(passport.initialize())
    app.use(passport.session())

    app.useGlobalPipes(
        new ValidationPipe({
            whitelist: true,
            transform: true,
            exceptionFactory: (errors) => {
                const messages: string[] = []
                const fields: string[] = []
                for (const e of errors) {
                    fields.push(e.property)
                    if (e.constraints) messages.push(...Object.values(e.constraints))
                }
                return new BadRequestException({
                    code: 'VALIDATION_ERROR',
                    message: 'Dữ liệu không hợp lệ',
                    details: { messages, fields },
                })
            },
        }),
    )
    app.useGlobalInterceptors(new TransformInterceptor())
    app.useGlobalFilters(new HttpExceptionFilter())

    await app.listen(process.env.PORT ?? 3000, '0.0.0.0')
}
bootstrap()
