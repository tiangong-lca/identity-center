import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MqMessage } from '@/lib/mq/types'
import { enqueueWebhookDeliveries, recordConsumerDeadLetter } from '@/server/jobs/deliver-webhooks'
import type { JobContext } from '@/server/jobs/types'

const amqpState = vi.hoisted(() => ({
  consumeCb: null as ((msg: unknown) => void) | null,
  channel: null as (EventEmitter & {
    assertExchange: ReturnType<typeof vi.fn>
    assertQueue: ReturnType<typeof vi.fn>
    bindQueue: ReturnType<typeof vi.fn>
    prefetch: ReturnType<typeof vi.fn>
    consume: ReturnType<typeof vi.fn>
    ack: ReturnType<typeof vi.fn>
    nack: ReturnType<typeof vi.fn>
    cancel: ReturnType<typeof vi.fn>
    close: ReturnType<typeof vi.fn>
  }) | null,
}))

vi.mock('amqplib', () => ({
  default: {
    connect: vi.fn(async () => {
      const conn = new EventEmitter() as EventEmitter & {
        createChannel: ReturnType<typeof vi.fn>
        close: ReturnType<typeof vi.fn>
      }
      conn.createChannel = vi.fn(async () => {
        const ch = Object.assign(new EventEmitter(), {
          assertExchange: vi.fn(async () => {}),
          assertQueue: vi.fn(async () => {}),
          bindQueue: vi.fn(async () => {}),
          prefetch: vi.fn(async () => {}),
          consume: vi.fn(async (_queue: string, cb: (msg: unknown) => void) => {
            amqpState.consumeCb = cb
            return { consumerTag: 'ctag-1' }
          }),
          ack: vi.fn(),
          nack: vi.fn(),
          cancel: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        })
        amqpState.channel = ch
        return ch
      })
      conn.close = vi.fn(async () => {})
      return conn
    }),
  },
}))

import { createRabbitMqAdapter } from '@/lib/mq/rabbitmq-adapter'

const flushAsync = () => new Promise((r) => setTimeout(r, 10))

describe('Item #4: RabbitMQ DLX/错误处理/断连感知 与 Webhook 扇出同事务原子性', () => {
  beforeEach(() => {
    amqpState.consumeCb = null
    amqpState.channel = null
    vi.clearAllMocks()
  })

  it('consume 声明 DLX/DLQ；handler 失败不静默吞错也不 ack，触发 onError 并 nack 到 DLX', async () => {
    const adapter = createRabbitMqAdapter('amqp://fake')
    const onError = vi.fn(async () => {})
    const onDisconnect = vi.fn()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await adapter.consume(
      'identity.webhook-fanout',
      ['identity.user.*'],
      async () => {
        throw new Error('DB timeout')
      },
      { consumer: 'webhook-fanout', onError, onDisconnect },
    )

    const ch = amqpState.channel!
    expect(ch.assertExchange).toHaveBeenCalledWith('identity.events.dlx', 'direct', { durable: true })
    expect(ch.assertQueue).toHaveBeenCalledWith('identity.webhook-fanout.dlq', {
      durable: true,
      arguments: { 'x-queue-type': 'quorum' },
    })
    expect(ch.bindQueue).toHaveBeenCalledWith('identity.webhook-fanout.dlq', 'identity.events.dlx', 'identity.webhook-fanout')
    expect(ch.assertQueue).toHaveBeenCalledWith('identity.webhook-fanout', {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-dead-letter-exchange': 'identity.events.dlx',
        'x-dead-letter-routing-key': 'identity.webhook-fanout',
      },
    })

    const msg: MqMessage = {
      eventId: 'evt_fail_1',
      eventType: 'identity.user.disabled',
      eventVersion: 1,
      payload: { keycloakSub: 'sub-1' },
    }
    const rawMsg = { content: Buffer.from(JSON.stringify(msg)), fields: { redelivered: false } }
    amqpState.consumeCb!(rawMsg)
    await flushAsync()

    expect(ch.ack).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(expect.any(Error), msg, JSON.stringify(msg))
    expect(ch.nack).toHaveBeenCalledWith(rawMsg, false, false)

    // 畸形 JSON 也触发 onError 并 nack 到 DLX
    const badMsg = { content: Buffer.from('{not-json'), fields: { redelivered: false } }
    amqpState.consumeCb!(badMsg)
    await flushAsync()
    expect(onError).toHaveBeenCalledWith(expect.any(Error), null, '{not-json')
    expect(ch.nack).toHaveBeenCalledWith(badMsg, false, false)

    // 异常断连触发 onDisconnect
    ch.emit('close')
    expect(onDisconnect).toHaveBeenCalledWith('channel closed')
    errSpy.mockRestore()
  })

  it('requeueOnError=true 时首次失败重投，已重投仍失败则转入 DLX 防止死循环', async () => {
    const adapter = createRabbitMqAdapter('amqp://fake')
    const onError = vi.fn()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await adapter.consume(
      'identity.retry-test',
      ['identity.user.*'],
      async () => {
        throw new Error('transient')
      },
      { consumer: 'test', requeueOnError: true, onError },
    )
    const ch = amqpState.channel!
    const body = Buffer.from(JSON.stringify({ eventId: 'evt_1', eventType: 'identity.user.updated', eventVersion: 1, payload: {} }))

    const firstDelivery = { content: body, fields: { redelivered: false } }
    amqpState.consumeCb!(firstDelivery)
    await flushAsync()
    expect(ch.nack).toHaveBeenCalledWith(firstDelivery, false, true)
    expect(onError).not.toHaveBeenCalled()

    const secondDelivery = { content: body, fields: { redelivered: true } }
    amqpState.consumeCb!(secondDelivery)
    await flushAsync()
    expect(ch.nack).toHaveBeenCalledWith(secondDelivery, false, false)
    expect(onError).toHaveBeenCalledTimes(1)
    errSpy.mockRestore()
  })

  it('enqueueWebhookDeliveries 在单事务内写入 processed_events 与 webhook_deliveries，中途失败整体回滚', async () => {
    const processedEvents = new Set<string>()
    const webhookDeliveries: unknown[] = []
    let failDeliveryInsert = true

    const ctx = {
      db: {
        transaction: vi.fn(async (fn: (tx: unknown) => Promise<number>) => {
          const txProcessed = new Set(processedEvents)
          const txDeliveries = [...webhookDeliveries]
          const tx = {
            insert: () => ({
              values: (vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
                // processedEvents has onConflictDoNothing().returning()
                if (!Array.isArray(vals) && 'consumer' in vals && 'eventId' in vals) {
                  return {
                    onConflictDoNothing: () => ({
                      returning: async () => {
                        const key = `${vals.eventId}:${vals.consumer}`
                        if (txProcessed.has(key)) return []
                        txProcessed.add(key)
                        return [vals]
                      },
                    }),
                  }
                }
                if (failDeliveryInsert) {
                  return Promise.reject(new Error('webhook_deliveries insert failed'))
                }
                txDeliveries.push(...(Array.isArray(vals) ? vals : [vals]))
                return Promise.resolve([])
              },
            }),
            query: {
              applications: {
                findMany: async () => [{ id: 'app-1', status: 'active', webhookUrl: 'https://a.example/hook' }],
              },
            },
          }
          const result = await fn(tx)
          // 仅在事务成功提交时持久化到外层存储
          processedEvents.clear()
          for (const k of txProcessed) processedEvents.add(k)
          webhookDeliveries.length = 0
          webhookDeliveries.push(...txDeliveries)
          return result
        }),
      },
    } as unknown as JobContext

    const message: MqMessage = {
      eventId: 'evt_atomic_1',
      eventType: 'identity.user.disabled',
      eventVersion: 1,
      payload: { keycloakSub: 'sub-1' },
    }

    // 首次投递单写入失败 → 整个事务回滚，processed_events 不得残留
    await expect(enqueueWebhookDeliveries(ctx, message)).rejects.toThrow('webhook_deliveries insert failed')
    expect(processedEvents.size).toBe(0)
    expect(webhookDeliveries).toHaveLength(0)

    // 恢复后重投 → 成功写入幂等记录与投递单
    failDeliveryInsert = false
    expect(await enqueueWebhookDeliveries(ctx, message)).toBe(1)
    expect(processedEvents.size).toBe(1)
    expect(webhookDeliveries).toHaveLength(1)

    // 再次重投 → 幂等跳过
    expect(await enqueueWebhookDeliveries(ctx, message)).toBe(0)
  })

  it('recordConsumerDeadLetter 将消费异常写入 dead_letter_events', async () => {
    const inserted: unknown[] = []
    const db = {
      insert: () => ({
        values: async (v: unknown) => {
          inserted.push(v)
        },
      }),
    }
    await recordConsumerDeadLetter(
      { db: db as never },
      'webhook-fanout',
      new Error('db down'),
      { eventId: 'evt_dlq_1', eventType: 'identity.user.disabled', eventVersion: 1, payload: { a: 1 } },
      '{}',
    )
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({
      source: 'consumer',
      eventId: 'evt_dlq_1',
      consumer: 'webhook-fanout',
      error: 'db down',
    })
  })
})
