// src/infra/queue/queue.module.ts
import { Global, Module } from '@nestjs/common'
import { QUEUE_CONN } from './queue.tokens'
import { createRedisConnection } from '../redis/redis.connection'
import { QueueFactory } from './queue.factory'
import { RedisSerialExecutor } from './redis-serial-executor'

@Global()
@Module({
    providers: [{ provide: QUEUE_CONN, useFactory: () => createRedisConnection('queue') }, QueueFactory, RedisSerialExecutor],
    exports: [QUEUE_CONN, QueueFactory, RedisSerialExecutor],
})
export class QueueModule {}
