import { and, asc, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm'
import * as schema from '@/db/schema'
import type { MqMessage } from '@/lib/mq/types'
import type { JobContext, JobResult } from './types'

/** 自动重放死信次数上限(达上限后停止自动重放,保留 resolved_at IS NULL 等待人工介入) */
export const MAX_DLQ_AUTO_REPLAYS = 2

/**
 * 死信重放:outbox 源 → 重新发布 MQ;webhook 源 → 投递单重置为待投。
 * 自动重放严格受 MAX_DLQ_AUTO_REPLAYS 限制,避免持续故障端点无限生成新死信循环重放。
 */
export async function retryDeadLetterEvents(ctx: JobContext): Promise<JobResult> {
  const rows = await ctx.db.query.deadLetterEvents.findMany({
    where: and(
      isNull(schema.deadLetterEvents.resolvedAt),
      inArray(schema.deadLetterEvents.source, ['outbox', 'webhook']),
      lt(schema.deadLetterEvents.autoRetryCount, MAX_DLQ_AUTO_REPLAYS),
    ),
    orderBy: [asc(schema.deadLetterEvents.createdAt)],
    limit: 100,
  })
  let processed = 0
  let failed = 0

  for (const row of rows) {
    try {
      if (row.source === 'outbox') {
        await ctx.mq.publish(row.eventType, row.payload as MqMessage)
        await ctx.db
          .update(schema.deadLetterEvents)
          .set({ resolvedAt: new Date(), autoRetryCount: row.autoRetryCount + 1 })
          .where(eq(schema.deadLetterEvents.id, row.id))
        processed++
      } else if (row.source === 'webhook') {
        const priorResolved = await ctx.db.query.deadLetterEvents.findMany({
          where: and(
            eq(schema.deadLetterEvents.source, 'webhook'),
            eq(schema.deadLetterEvents.eventId, row.eventId),
            row.consumer
              ? eq(schema.deadLetterEvents.consumer, row.consumer)
              : isNull(schema.deadLetterEvents.consumer),
            isNotNull(schema.deadLetterEvents.resolvedAt),
          ),
        })
        if (priorResolved.length >= MAX_DLQ_AUTO_REPLAYS) {
          await ctx.db
            .update(schema.deadLetterEvents)
            .set({ autoRetryCount: MAX_DLQ_AUTO_REPLAYS })
            .where(eq(schema.deadLetterEvents.id, row.id))
          console.warn(
            `[dead-letter] webhook ${row.eventId} (${row.consumer ?? 'unknown'}) 已达自动重放上限(${MAX_DLQ_AUTO_REPLAYS}),等待人工处理`,
          )
          continue
        }

        const appCode = row.consumer?.startsWith('webhook:') ? row.consumer.slice('webhook:'.length) : null
        const app = appCode
          ? await ctx.db.query.applications.findFirst({ where: eq(schema.applications.code, appCode) })
          : undefined

        await ctx.db.transaction(async (tx) => {
          const deliveryWhere = app
            ? and(
                eq(schema.webhookDeliveries.eventId, row.eventId),
                eq(schema.webhookDeliveries.applicationId, app.id),
                eq(schema.webhookDeliveries.status, 'dead'),
              )
            : and(
                eq(schema.webhookDeliveries.eventId, row.eventId),
                eq(schema.webhookDeliveries.status, 'dead'),
              )
          await tx
            .update(schema.webhookDeliveries)
            .set({
              status: 'pending',
              nextRetryAt: new Date(),
              attempts: 0,
              leaseExpiresAt: null,
              updatedAt: new Date(),
            })
            .where(deliveryWhere)
          await tx
            .update(schema.deadLetterEvents)
            .set({ resolvedAt: new Date(), autoRetryCount: priorResolved.length + 1 })
            .where(eq(schema.deadLetterEvents.id, row.id))
        })
        processed++
      }
    } catch (error) {
      failed++
      const errMsg = error instanceof Error ? error.message : String(error)
      await ctx.db
        .update(schema.deadLetterEvents)
        .set({ autoRetryCount: row.autoRetryCount + 1, error: errMsg })
        .where(eq(schema.deadLetterEvents.id, row.id))
      console.error(`[dead-letter] 重放失败 ${row.eventId}:`, error)
    }
  }
  return { processed, failed }
}
