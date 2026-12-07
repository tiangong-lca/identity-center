/**
 * MQ adapter 最小接口(确认决议 22):只抽象可靠传输;
 * 重试/死信/延迟等语义由 Outbox 与应用层承担,便于国产 MQ 替换。
 */
export type MqMessage = {
  /** 幂等键(evt_*) */
  eventId: string
  eventType: string
  eventVersion: number
  payload: unknown
  traceId?: string
  operationId?: string
}

export type ConsumeHandler = (message: MqMessage) => Promise<void>

export type ConsumeOptions = {
  /** 消费者标识,用于幂等表 (event_id, consumer) */
  consumer: string
  /** handler 抛错时是否重新入队(默认 false → 路由至死信交换机 DLX,不静默丢弃) */
  requeueOnError?: boolean
  /** 解析或 handler 失败时的回调(用于记录错误日志与落库 dead_letter_events) */
  onError?: (error: unknown, message: MqMessage | null, rawBody: string) => void | Promise<void>
  /** 消费通道或连接异常断开时的通知(供 worker 重建或非零退出重启) */
  onDisconnect?: (reason: string) => void
}

export type MqAdapter = {
  /** 发布到 topic(routing key),持久化投递 */
  publish(topic: string, message: MqMessage): Promise<void>
  /** 绑定队列消费 topics;返回停止函数 */
  consume(
    queue: string,
    topics: string[],
    handler: ConsumeHandler,
    options: ConsumeOptions,
  ): Promise<() => Promise<void>>
  healthCheck(): Promise<boolean>
  close(): Promise<void>
}
