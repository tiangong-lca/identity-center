import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import * as schema from '@/db/schema'
import type { MqMessage } from '@/lib/mq/types'
import type { JobContext, JobResult } from './types'

const BATCH_SIZE = 100
const MAX_PUBLISH_ATTEMPTS = 5
export const OUTBOX_LEASE_MS = 60_000

/**
 * Outbox 派发(决议 11):pending → processing(带租约) → MQ → published。
 * FOR UPDATE SKIP LOCKED + 状态切换 processing + lease_expires_at 保证多实例/并发安全;
 * 发布失败回退 pending 等待下轮(达上限则标记 failed 并进死信),进程崩溃超租约后自动回收。
 */
export async function dispatchOutboxEvents(ctx: JobContext): Promise<JobResult> {
  let processed = 0
  let failed = 0
  const now = new Date()
  const leaseExpiresAt = new Date(now.getTime() + OUTBOX_LEASE_MS)

  const batch = await ctx.db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(schema.outboxEvents)
      .where(
        or(
          eq(schema.outboxEvents.status, 'pending'),
          and(
            eq(schema.outboxEvents.status, 'processing'),
            or(
              lte(schema.outboxEvents.leaseExpiresAt, now),
              isNull(schema.outboxEvents.leaseExpiresAt),
            ),
          ),
        ),
      )
      .orderBy(asc(schema.outboxEvents.createdAt))
      .limit(BATCH_SIZE)
      .for('update', { skipLocked: true })

    if (rows.length > 0) {
      await tx
        .update(schema.outboxEvents)
        .set({
          status: 'processing',
          attempts: sql`${schema.outboxEvents.attempts} + 1`,
          leaseExpiresAt,
        })
        .where(inArray(schema.outboxEvents.id, rows.map((r) => r.id)))
    }
    return rows
  })

  for (const row of batch) {
    const message = row.payload as MqMessage
    try {
      await ctx.mq.publish(row.eventType, message)
      await ctx.db
        .update(schema.outboxEvents)
        .set({ status: 'published', publishedAt: new Date(), leaseExpiresAt: null, lastError: null })
        .where(and(eq(schema.outboxEvents.id, row.id), eq(schema.outboxEvents.status, 'processing')))
      processed++
    } catch (error) {
      failed++
      const attempts = row.attempts + 1
      const message2 = error instanceof Error ? error.message : String(error)
      if (attempts >= MAX_PUBLISH_ATTEMPTS) {
        await ctx.db.transaction(async (tx) => {
          await tx
            .update(schema.outboxEvents)
            .set({ status: 'failed', leaseExpiresAt: null, lastError: message2 })
            .where(eq(schema.outboxEvents.id, row.id))
          await tx.insert(schema.deadLetterEvents).values({
            source: 'outbox',
            eventId: (row.payload as { eventId?: string }).eventId ?? row.id,
            eventType: row.eventType,
            eventVersion: row.eventVersion,
            payload: row.payload,
            error: message2,
            attempts,
            traceId: row.traceId,
            operationId: row.operationId,
          })
        })
      } else {
        await ctx.db
          .update(schema.outboxEvents)
          .set({ status: 'pending', leaseExpiresAt: null, lastError: message2 })
          .where(eq(schema.outboxEvents.id, row.id))
      }
    }
  }
  return { processed, failed }
}
