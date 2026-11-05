import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import {
    NotificationChannel,
    NotificationDeliveryStatus,
    NotificationOutboxStatus,
    Prisma,
} from '@prisma/client'
import { PrismaService } from 'src/infra/prisma/prisma.service'
import { NotificationEventBus } from './notification-event-bus.service'
import { NotificationRecipientResolver, RecipientPayload } from './notification-recipient-resolver.service'
import { NotificationTemplateService } from './notification-template.service'
import type { WorkItemResolveTarget } from './notification-outbox.service'

type OutboxRow = { eventType: string; aggregateType: string; aggregateId: string }

const scalarString = (value: unknown, fallback = '') =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : fallback

@Injectable()
export class NotificationOutboxProcessor implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(NotificationOutboxProcessor.name)
    private timer?: NodeJS.Timeout
    private running = false

    constructor(
        private readonly prisma: PrismaService,
        private readonly templates: NotificationTemplateService,
        private readonly recipients: NotificationRecipientResolver,
        private readonly eventBus: NotificationEventBus,
    ) {}

    async onModuleInit() {
        if (process.env.APP_TYPE !== 'worker') return
        await this.prisma.notificationOutbox.updateMany({
            where: {
                status: NotificationOutboxStatus.PROCESSING,
                lockedAt: { lt: new Date(Date.now() - 5 * 60_000) },
            },
            data: { status: NotificationOutboxStatus.PENDING, lockedAt: null },
        })
        this.timer = setInterval(() => void this.tick(), 1_000)
        void this.tick()
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer)
    }

    private async tick() {
        if (this.running) return
        this.running = true
        try {
            for (let index = 0; index < 25; index += 1) {
                const row = await this.claim()
                if (!row) break
                await this.process(row)
            }
        } finally {
            this.running = false
        }
    }

    private async claim() {
        const candidate = await this.prisma.notificationOutbox.findFirst({
            where: {
                status: NotificationOutboxStatus.PENDING,
                availableAt: { lte: new Date() },
            },
            orderBy: { createdAt: 'asc' },
        })
        if (!candidate) return null
        const claimed = await this.prisma.notificationOutbox.updateMany({
            where: { id: candidate.id, status: NotificationOutboxStatus.PENDING },
            data: {
                status: NotificationOutboxStatus.PROCESSING,
                lockedAt: new Date(),
                attempts: { increment: 1 },
            },
        })
        return claimed.count ? candidate : null
    }

    private workItemSource(outbox: OutboxRow, payload: Record<string, unknown>) {
        return {
            workItemSourceType: scalarString(payload.workItemSourceType, scalarString(payload.entityType, outbox.aggregateType)),
            workItemSourceId: scalarString(payload.workItemSourceId, scalarString(payload.entityId, outbox.aggregateId)),
            // Version/cycle of the source entity when the event was emitted. Late events
            // must not resurrect or close a work item that a newer state already settled.
            sourceVersion:
                typeof payload.sourceVersion === 'number'
                    ? payload.sourceVersion
                    : typeof payload.cycle === 'number'
                      ? payload.cycle
                      : null,
        }
    }

    /** Việc cần đóng: `resolvedActions` trên nguồn của chính sự kiện, cộng `resolveWorkItems` của nguồn khác. */
    private resolutionTargets(outbox: OutboxRow, payload: Record<string, unknown>): WorkItemResolveTarget[] {
        const targets: WorkItemResolveTarget[] = []
        const resolvedActions = Array.isArray(payload.resolvedActions) ? payload.resolvedActions.map(String) : []
        if (resolvedActions.length) {
            const source = this.workItemSource(outbox, payload)
            targets.push({
                sourceType: source.workItemSourceType,
                sourceId: source.workItemSourceId,
                actions: resolvedActions,
                sourceVersion: source.sourceVersion,
            })
        }
        for (const raw of Array.isArray(payload.resolveWorkItems) ? payload.resolveWorkItems : []) {
            const item = (raw ?? {}) as Record<string, unknown>
            const actions = Array.isArray(item.actions) ? item.actions.map(String) : []
            const sourceType = scalarString(item.sourceType)
            const sourceId = scalarString(item.sourceId)
            if (!sourceType || !sourceId || !actions.length) continue
            targets.push({
                sourceType,
                sourceId,
                actions,
                sourceVersion: typeof item.sourceVersion === 'number' ? item.sourceVersion : null,
            })
        }
        return targets
    }

    private async applyResolutions(tx: Prisma.TransactionClient, targets: WorkItemResolveTarget[], now: Date) {
        for (const target of targets) {
            const where = {
                sourceType: target.sourceType,
                sourceId: target.sourceId,
                action: { in: target.actions },
                status: 'OPEN' as const,
                ...(target.sourceVersion == null
                    ? {}
                    : { OR: [{ sourceVersion: null }, { sourceVersion: { lte: target.sourceVersion } }] }),
            }
            const settledItems = await tx.notificationWorkItem.findMany({ where, select: { notificationId: true } })
            if (!settledItems.length) continue
            await tx.notificationWorkItem.updateMany({
                where,
                data: {
                    status: 'COMPLETED',
                    completedAt: now,
                    ...(target.sourceVersion == null ? {} : { sourceVersion: target.sourceVersion }),
                },
            })
            const settledNotificationIds = settledItems
                .map((item) => item.notificationId)
                .filter((id): id is string => !!id)
            if (settledNotificationIds.length) {
                await tx.notification.updateMany({
                    where: { id: { in: settledNotificationIds }, expiresAt: null },
                    data: { expiresAt: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1_000) },
                })
            }
        }
    }

    private async process(outbox: {
        id: string
        eventType: string
        aggregateType: string
        aggregateId: string
        payload: Prisma.JsonValue
        attempts: number
        createdAt: Date
    }) {
        try {
            const payload = (outbox.payload ?? {}) as Record<string, unknown> & RecipientPayload
            const targets = this.resolutionTargets(outbox, payload)
            // Sự kiện "lặng lẽ" chỉ đóng việc; mẫu bị tắt cũng vẫn phải đóng việc của nó.
            const rendered = payload.silent === true ? null : await this.templates.render(outbox.eventType, payload)
            if (!rendered) {
                await this.prisma.$transaction(async (tx) => {
                    await this.applyResolutions(tx, targets, new Date())
                    await tx.notificationOutbox.update({
                        where: { id: outbox.id },
                        data: {
                            status: NotificationOutboxStatus.PROCESSED,
                            processedAt: new Date(),
                            lockedAt: null,
                            error: null,
                        },
                    })
                })
                return
            }
            const resolvedRecipients = await this.recipients.resolve(payload)
            const preferences = resolvedRecipients.userIds.length
                ? await this.prisma.notificationPreference.findMany({
                      where: { userId: { in: resolvedRecipients.userIds }, category: rendered.category },
                  })
                : []
            const preferenceByUser = new Map(preferences.map((item) => [item.userId, item]))
            const now = new Date()
            const userIds = resolvedRecipients.userIds.filter((userId) => {
                const preference = preferenceByUser.get(userId)
                return !preference || (preference.inAppEnabled && (!preference.muteUntil || preference.muteUntil <= now))
            })
            const actionUserIds = new Set(resolvedRecipients.actionUserIds.filter((userId) => userIds.includes(userId)))

            const notification = await this.prisma.$transaction(async (tx) => {
                const created = await tx.notification.upsert({
                    where: { outboxId: outbox.id },
                    create: {
                        outboxId: outbox.id,
                        eventType: outbox.eventType,
                        moduleCode: rendered.moduleCode,
                        category: rendered.category,
                        severity: rendered.severity,
                        title: rendered.title,
                        body: rendered.body,
                        entityType: scalarString(payload.entityType, outbox.aggregateType),
                        entityId: scalarString(payload.entityId, outbox.aggregateId),
                        action: scalarString(payload.action, rendered.action ?? ''),
                        kind: rendered.kind,
                        tab: rendered.tab,
                        expiresAt: rendered.expiresAt,
                        metadata: (payload.metadata ?? payload) as Prisma.InputJsonValue,
                        occurredAt:
                            typeof payload.occurredAt === 'string'
                                ? new Date(payload.occurredAt)
                                : outbox.createdAt,
                    },
                    update: {},
                })

                const { workItemSourceType, workItemSourceId, sourceVersion } = this.workItemSource(outbox, payload)
                await this.applyResolutions(tx, targets, now)

                if (userIds.length) {
                    await tx.notificationRecipient.createMany({
                        data: userIds.map((userId) => ({
                            notificationId: created.id,
                            userId,
                            actionRequired: payload.actionRequired === true && actionUserIds.has(userId),
                        })),
                        skipDuplicates: true,
                    })
                    const recipientRows = await tx.notificationRecipient.findMany({
                        where: { notificationId: created.id, userId: { in: userIds } },
                        select: { id: true, userId: true },
                    })
                    await tx.notificationDelivery.createMany({
                        data: recipientRows.map((recipient) => ({
                            notificationRecipientId: recipient.id,
                            channel: NotificationChannel.IN_APP,
                            status: NotificationDeliveryStatus.DELIVERED,
                            sentAt: now,
                            deliveredAt: now,
                        })),
                        skipDuplicates: true,
                    })
                    if (payload.actionRequired === true) {
                        for (const userId of actionUserIds) {
                            const sourceType = workItemSourceType
                            const sourceId = workItemSourceId
                            const action = scalarString(payload.action, rendered.action ?? 'VIEW')
                            const dueAt =
                                typeof payload.dueAt === 'string' ? new Date(payload.dueAt) : null
                            const key = { userId, sourceType, sourceId, action }
                            const current = await tx.notificationWorkItem.findUnique({
                                where: { userId_sourceType_sourceId_action: key },
                                select: { id: true, sourceVersion: true },
                            })
                            if (!current) {
                                await tx.notificationWorkItem.create({
                                    data: { ...key, notificationId: created.id, dueAt, sourceVersion },
                                })
                                continue
                            }
                            if (
                                sourceVersion != null &&
                                current.sourceVersion != null &&
                                current.sourceVersion > sourceVersion
                            ) {
                                continue // a newer state already settled this item
                            }
                            await tx.notificationWorkItem.update({
                                where: { id: current.id },
                                data: { notificationId: created.id, status: 'OPEN', completedAt: null, dueAt, sourceVersion },
                            })
                        }
                    }
                }

                await tx.notificationOutbox.update({
                    where: { id: outbox.id },
                    data: {
                        status: NotificationOutboxStatus.PROCESSED,
                        processedAt: now,
                        lockedAt: null,
                        error: null,
                    },
                })
                return created
            })

            try {
                await this.eventBus.publish(notification.id, userIds)
            } catch (error) {
                // PostgreSQL is the source of truth. A transient realtime failure must not
                // recreate an already committed notification; clients will reconcile via API.
                this.logger.warn(
                    `Realtime publish failed for notification ${notification.id}: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                )
            }
        } catch (error) {
            const attempts = outbox.attempts + 1
            const dead = attempts >= 5
            const message = error instanceof Error ? error.message : String(error)
            await this.prisma.notificationOutbox.update({
                where: { id: outbox.id },
                data: {
                    status: dead ? NotificationOutboxStatus.DEAD : NotificationOutboxStatus.PENDING,
                    availableAt: new Date(Date.now() + Math.min(60_000, 2 ** attempts * 1_000)),
                    lockedAt: null,
                    error: message.slice(0, 2_000),
                },
            })
            this.logger.error(`Notification outbox ${outbox.id} failed: ${message}`)
        }
    }
}
