import { and, asc, eq, inArray, isNotNull, isNull, lte, or } from 'drizzle-orm'
import * as schema from '@/db/schema'
import { isSafeCatalogUrl, WEBHOOK_SECRET_REF_RE } from '@/lib/catalog/schema'
import type { MqMessage } from '@/lib/mq/types'
import {
  signWebhook,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_DELAYS_MS,
} from '@/lib/sync/webhook-signature'
import type { JobContext, JobResult } from './types'

export const WEBHOOK_FETCH_TIMEOUT_MS = 10_000
export const WEBHOOK_LEASE_MS = 60_000

/** 应用 webhook secret 解析:仅允许专用前缀/后缀的环境变量名(WEBHOOK_SECRET_* 或 *_WEBHOOK_SECRET) */
export function resolveWebhookSecret(ref: string | null): string | null {
  if (!ref || !WEBHOOK_SECRET_REF_RE.test(ref)) return null
  return process.env[ref] ?? null
}

/** 消费端异常落库 dead_letter_events(与 RabbitMQ DLX 双重兜底) */
export async function recordConsumerDeadLetter(
  ctx: Pick<JobContext, 'db'>,
  consumer: string,
  error: unknown,
  message: MqMessage | null,
  rawBody: string,
): Promise<void> {
  const errMsg = error instanceof Error ? error.message : String(error)
  await ctx.db.insert(schema.deadLetterEvents).values({
    source: 'consumer',
    eventId: message?.eventId ?? `unparseable_${Date.now()}`,
    eventType: message?.eventType ?? 'unknown',
    eventVersion: message?.eventVersion ?? 1,
    payload: (message ?? { rawBody }) as unknown as Record<string, unknown>,
    consumer,
    error: errMsg,
    attempts: 1,
    traceId: message?.traceId ?? null,
    operationId: message?.operationId ?? null,
  })
}

/**
 * 事件扇出(MQ 消费侧):在单个数据库事务内原子登记幂等键 processed_events 与各业务应用投递单 webhook_deliveries,
 * 避免中间崩溃导致幂等键已落库而投递单丢失。
 */
export async function enqueueWebhookDeliveries(ctx: JobContext, message: MqMessage): Promise<number> {
  return ctx.db.transaction(async (tx) => {
    const inserted = await tx
      .insert(schema.processedEvents)
      .values({ eventId: message.eventId, consumer: 'webhook-fanout' })
      .onConflictDoNothing()
      .returning()
    if (inserted.length === 0) return 0 // 已处理过,幂等跳过

    const apps = await tx.query.applications.findMany({
      where: and(eq(schema.applications.status, 'active'), isNotNull(schema.applications.webhookUrl)),
    })
    if (apps.length === 0) return 0

    const rows = apps.map((app) => ({
      applicationId: app.id,
      eventId: message.eventId,
      eventType: message.eventType,
      payload: message as unknown as Record<string, unknown>,
      status: 'pending' as const,
      nextRetryAt: new Date(),
    }))
    await tx.insert(schema.webhookDeliveries).values(rows)
    return rows.length
  })
}

/**
 * 投递到期的 webhook(FOR UPDATE SKIP LOCKED + processing 租约认领,带请求超时与 SSRF 校验):
 * 签名头投递,2xx→delivered;失败按退避重试,5 次后 dead + 死信。
 */
export async function deliverDueWebhooks(ctx: JobContext): Promise<JobResult> {
  const fetchImpl = ctx.fetchImpl ?? fetch
  const now = new Date()
  const leaseExpiresAt = new Date(now.getTime() + WEBHOOK_LEASE_MS)

  const due = await ctx.db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(schema.webhookDeliveries)
      .where(
        or(
          and(
            inArray(schema.webhookDeliveries.status, ['pending', 'failed']),
            or(
              lte(schema.webhookDeliveries.nextRetryAt, now),
              isNull(schema.webhookDeliveries.nextRetryAt),
            ),
          ),
          and(
            eq(schema.webhookDeliveries.status, 'processing'),
            or(
              lte(schema.webhookDeliveries.leaseExpiresAt, now),
              isNull(schema.webhookDeliveries.leaseExpiresAt),
            ),
          ),
        ),
      )
      .orderBy(asc(schema.webhookDeliveries.createdAt))
      .limit(100)
      .for('update', { skipLocked: true })

    if (rows.length > 0) {
      await tx
        .update(schema.webhookDeliveries)
        .set({ status: 'processing', leaseExpiresAt, updatedAt: now })
        .where(inArray(schema.webhookDeliveries.id, rows.map((r) => r.id)))
    }
    return rows
  })

  let processed = 0
  let failed = 0
  for (const delivery of due) {
    const app = await ctx.db.query.applications.findFirst({
      where: eq(schema.applications.id, delivery.applicationId),
    })
    if (!app?.webhookUrl) {
      await ctx.db
        .update(schema.webhookDeliveries)
        .set({ status: 'dead', leaseExpiresAt: null, lastError: '应用未配置 webhookUrl', updatedAt: new Date() })
        .where(eq(schema.webhookDeliveries.id, delivery.id))
      continue
    }
    const secret = resolveWebhookSecret(app.webhookSecretRef)

    const rawBody = JSON.stringify(delivery.payload)
    const timestamp = String(Math.floor(Date.now() / 1000))
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-webhook-event-id': delivery.eventId,
      'x-webhook-event-type': delivery.eventType,
      'x-webhook-timestamp': timestamp,
    }
    if (secret) headers['x-webhook-signature'] = signWebhook(secret, timestamp, rawBody)

    const attempts = delivery.attempts + 1
    try {
      if (
        !isSafeCatalogUrl(app.webhookUrl, {
          rejectPrivate: process.env.NODE_ENV === 'production',
        })
      ) {
        throw new Error('Webhook URL 不允许指向内网或非法地址')
      }
      const res = await fetchImpl(app.webhookUrl, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(WEBHOOK_FETCH_TIMEOUT_MS),
      })
      if (res.status >= 200 && res.status < 300) {
        await ctx.db
          .update(schema.webhookDeliveries)
          .set({
            status: 'delivered',
            attempts,
            deliveredAt: new Date(),
            leaseExpiresAt: null,
            lastError: null,
            updatedAt: new Date(),
          })
          .where(eq(schema.webhookDeliveries.id, delivery.id))
        processed++
        continue
      }
      throw new Error(`HTTP ${res.status}`)
    } catch (error) {
      failed++
      const message = error instanceof Error ? error.message : String(error)
      if (attempts >= WEBHOOK_MAX_ATTEMPTS) {
        await ctx.db.transaction(async (tx) => {
          await tx
            .update(schema.webhookDeliveries)
            .set({ status: 'dead', attempts, leaseExpiresAt: null, lastError: message, updatedAt: new Date() })
            .where(eq(schema.webhookDeliveries.id, delivery.id))
          await tx.insert(schema.deadLetterEvents).values({
            source: 'webhook',
            eventId: delivery.eventId,
            eventType: delivery.eventType,
            payload: delivery.payload as Record<string, unknown>,
            consumer: `webhook:${app.code}`,
            error: message,
            attempts,
          })
        })
        console.error(`[webhook] ${app.code} ${delivery.eventId} 投递 5 连败进入死信: ${message}`)
      } else {
        const delay = WEBHOOK_RETRY_DELAYS_MS[attempts - 1] ?? 600_000
        await ctx.db
          .update(schema.webhookDeliveries)
          .set({
            status: 'failed',
            attempts,
            lastError: message,
            leaseExpiresAt: null,
            nextRetryAt: new Date(Date.now() + delay),
            updatedAt: new Date(),
          })
          .where(eq(schema.webhookDeliveries.id, delivery.id))
      }
    }
  }
  return { processed, failed }
}
