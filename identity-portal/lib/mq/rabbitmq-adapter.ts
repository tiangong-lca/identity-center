import amqplib, { type Channel, type ChannelModel, type ConfirmChannel } from 'amqplib'
import type { ConsumeHandler, ConsumeOptions, MqAdapter, MqMessage } from './types'

const EXCHANGE = 'identity.events'
const DLX_EXCHANGE = 'identity.events.dlx'

/**
 * RabbitMQ 实现(总体架构 §11:Quorum Queue + publisher confirm + DLX 死信兜底):
 * topic exchange `identity.events`,durable + persistent 投递,at-least-once。
 */
export function createRabbitMqAdapter(url: string): MqAdapter {
  let connection: ChannelModel | null = null
  let publishChannel: ConfirmChannel | null = null
  const consumerChannels: Channel[] = []
  let closing = false

  async function getConnection(): Promise<ChannelModel> {
    if (!connection) {
      connection = await amqplib.connect(url)
      connection.on('error', (err) => {
        console.error('[mq] 连接错误:', err.message)
        connection = null
        publishChannel = null
      })
      connection.on('close', () => {
        connection = null
        publishChannel = null
      })
    }
    return connection
  }

  async function getPublishChannel(): Promise<ConfirmChannel> {
    if (!publishChannel) {
      const conn = await getConnection()
      publishChannel = await conn.createConfirmChannel()
      await publishChannel.assertExchange(EXCHANGE, 'topic', { durable: true })
    }
    return publishChannel
  }

  return {
    async publish(topic, message) {
      const ch = await getPublishChannel()
      const body = Buffer.from(JSON.stringify(message))
      ch.publish(EXCHANGE, topic, body, {
        persistent: true,
        contentType: 'application/json',
        messageId: message.eventId,
        type: message.eventType,
      })
      await ch.waitForConfirms()
    },

    async consume(queue, topics, handler: ConsumeHandler, options: ConsumeOptions) {
      const conn = await getConnection()
      const ch = await conn.createChannel()
      consumerChannels.push(ch)
      let stopped = false
      let disconnectNotified = false

      const notifyDisconnect = (reason: string) => {
        const idx = consumerChannels.indexOf(ch)
        if (idx >= 0) consumerChannels.splice(idx, 1)
        if (stopped || closing || disconnectNotified) return
        disconnectNotified = true
        console.error(`[mq] 消费通道断开 queue=${queue} consumer=${options.consumer}: ${reason}`)
        options.onDisconnect?.(reason)
      }
      ch.on('error', (err) => notifyDisconnect(err.message))
      ch.on('close', () => notifyDisconnect('channel closed'))

      const dlq = `${queue}.dlq`
      await ch.assertExchange(EXCHANGE, 'topic', { durable: true })
      await ch.assertExchange(DLX_EXCHANGE, 'direct', { durable: true })
      await ch.assertQueue(dlq, {
        durable: true,
        arguments: { 'x-queue-type': 'quorum' },
      })
      await ch.bindQueue(dlq, DLX_EXCHANGE, queue)
      await ch.assertQueue(queue, {
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-dead-letter-exchange': DLX_EXCHANGE,
          'x-dead-letter-routing-key': queue,
        },
      })
      for (const topic of topics) await ch.bindQueue(queue, EXCHANGE, topic)
      await ch.prefetch(10)

      const { consumerTag } = await ch.consume(queue, (msg) => {
        if (!msg) return
        const rawBody = msg.content.toString()
        let parsed: MqMessage
        try {
          parsed = JSON.parse(rawBody) as MqMessage
        } catch (parseError) {
          console.error(`[mq] 消息 JSON 解析失败 queue=${queue} consumer=${options.consumer}:`, parseError)
          Promise.resolve(options.onError?.(parseError, null, rawBody))
            .catch((hookError) => console.error('[mq] onError 回调失败:', hookError))
            .finally(() => ch.nack(msg, false, false))
          return
        }
        handler(parsed)
          .then(() => ch.ack(msg))
          .catch(async (err) => {
            console.error(
              `[mq] 消费失败 queue=${queue} consumer=${options.consumer} eventId=${parsed.eventId}:`,
              err,
            )
            // 若允许重投且尚未重投过,仅允许重投一次;已重投仍失败或禁止重投则路由至 DLX 避免死循环
            const shouldRequeue = Boolean(options.requeueOnError) && !msg.fields.redelivered
            if (!shouldRequeue) {
              try {
                await options.onError?.(err, parsed, rawBody)
              } catch (hookError) {
                console.error('[mq] onError 回调失败:', hookError)
              }
            }
            ch.nack(msg, false, shouldRequeue)
          })
      })

      return async () => {
        stopped = true
        const idx = consumerChannels.indexOf(ch)
        if (idx >= 0) consumerChannels.splice(idx, 1)
        await ch.cancel(consumerTag)
        await ch.close()
      }
    },

    async healthCheck() {
      try {
        const ch = await getPublishChannel()
        await ch.checkExchange(EXCHANGE)
        return true
      } catch {
        return false
      }
    },

    async close() {
      closing = true
      for (const ch of [...consumerChannels]) {
        await ch.close().catch(() => {})
      }
      consumerChannels.length = 0
      await publishChannel?.close().catch(() => {})
      await connection?.close().catch(() => {})
      connection = null
      publishChannel = null
      closing = false
    },
  }
}
