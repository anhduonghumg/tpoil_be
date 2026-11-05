import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { randomUUID } from 'crypto'
import { PrismaService } from 'src/infra/prisma/prisma.service'

export type NotificationEventInput = {
    eventType: string
    aggregateType: string
    aggregateId: string
    dedupeKey: string
    payload: Prisma.InputJsonObject
}

/**
 * Việc cần đóng khi nghiệp vụ đã xong. Đặt trong payload `resolveWorkItems` của bất kỳ sự kiện
 * nào để đóng việc thuộc một nguồn khác với nguồn của chính sự kiện đó.
 */
export type WorkItemResolveTarget = {
    sourceType: string
    sourceId: string
    actions: string[]
    /** Chỉ đóng việc mở ở phiên bản/vòng này trở về trước; bỏ trống = đóng hết. */
    sourceVersion?: number | null
}

/** Sự kiện chỉ để đóng việc, không tạo thông báo nào. */
export const WORK_ITEMS_RESOLVED_EVENT = 'system.work_items.resolved'

type OutboxClient = Pick<Prisma.TransactionClient, 'notificationOutbox'>

@Injectable()
export class NotificationOutboxService {
    constructor(private readonly prisma: PrismaService) {}

    emit(input: NotificationEventInput, tx?: OutboxClient) {
        const client = tx ?? this.prisma
        return client.notificationOutbox.upsert({
            where: { dedupeKey: input.dedupeKey },
            create: {
                eventType: input.eventType,
                aggregateType: input.aggregateType,
                aggregateId: input.aggregateId,
                dedupeKey: input.dedupeKey,
                payload: input.payload,
            },
            update: {},
        })
    }

    /**
     * Đóng việc mà không báo ai. Đi qua outbox (không cập nhật thẳng) để luôn xử lý sau sự kiện đã
     * tạo ra việc đó, kể cả khi hai thao tác cách nhau chưa tới một nhịp của worker.
     */
    resolveWorkItems(targets: WorkItemResolveTarget[], tx?: OutboxClient) {
        const valid = targets.filter((target) => target.sourceId && target.actions.length)
        if (!valid.length) return Promise.resolve(null)
        return this.emit(
            {
                eventType: WORK_ITEMS_RESOLVED_EVENT,
                aggregateType: valid[0].sourceType,
                aggregateId: valid[0].sourceId,
                dedupeKey: `${WORK_ITEMS_RESOLVED_EVENT}:${randomUUID()}`,
                payload: { silent: true, resolveWorkItems: valid as unknown as Prisma.InputJsonArray },
            },
            tx,
        )
    }
}
