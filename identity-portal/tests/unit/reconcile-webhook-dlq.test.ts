import { afterEach, describe, expect, it, vi } from 'vitest'
import { deliverDueWebhooks } from '@/server/jobs/deliver-webhooks'
import { RECONCILE_BATCH_SIZE, reconcileApplicationProjections, reconcileKeycloakUsers } from '@/server/jobs/reconcile'
import { MAX_DLQ_AUTO_REPLAYS, retryDeadLetterEvents } from '@/server/jobs/retry-dead-letters'
import type { JobContext } from '@/server/jobs/types'

describe('Item #8: 对账全量分页与批量查用户、Webhook 超时与认领锁、死信重放次数上限', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('reconcileKeycloakUsers 按游标分页扫完全部超过 500 人的用户并修复第 501 与第 1120 人的漂移', async () => {
    const total = RECONCILE_BATCH_SIZE * 2 + 120 // 1120 人
    const allUsers = Array.from({ length: total }, (_, i) => {
      const idx = String(i + 1).padStart(5, '0')
      return {
        id: `u-${idx}`,
        email: `user-${idx}@example.com`,
        keycloakUserId: `kc-${idx}`,
        status: i === 500 || i === total - 1 ? 'disabled' : 'active',
        syncStatus: 'in_sync',
      }
    })
    let offset = 0
    const findMany = vi.fn(async ({ limit }: { limit: number }) => {
      const slice = allUsers.slice(offset, offset + limit)
      offset += slice.length
      return slice
    })
    const setUserEnabled = vi.fn(async () => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const ctx = {
      db: {
        query: { portalUsers: { findMany } },
        update: () => ({ set: () => ({ where: async () => {} }) }),
      },
      keycloak: {
        // Keycloak 上所有用户都是 enabled=true，因此第 501 人和第 1120 人(平台 disabled)存在漂移
        getUser: vi.fn(async (id: string) => ({ id, enabled: true })),
        setUserEnabled,
      },
      mq: {},
    } as unknown as JobContext

    const res = await reconcileKeycloakUsers(ctx)
    expect(findMany).toHaveBeenCalledTimes(3) // 500 + 500 + 120
    expect(res.processed).toBe(total)
    expect(res.failed).toBe(0)
    expect(res.details).toEqual({ drift: 2 })
    expect(setUserEnabled).toHaveBeenCalledWith('kc-00501', false)
    expect(setUserEnabled).toHaveBeenCalledWith('kc-01120', false)
    warnSpy.mockRestore()
  })

  it('reconcileApplicationProjections 分页扫描且批量查用户(消除 N+1 portalUsers.findFirst)', async () => {
    const total = RECONCILE_BATCH_SIZE + 10
    const allAssignments = Array.from({ length: total }, (_, i) => ({
      id: `a-${String(i + 1).padStart(5, '0')}`,
      applicationId: 'app-1',
      portalUserId: `u-${String(i + 1).padStart(5, '0')}`,
      status: 'active',
      updatedAt: new Date(),
    }))
    const allUsers = Array.from({ length: total }, (_, i) => ({
      id: `u-${String(i + 1).padStart(5, '0')}`,
      email: `u${i}@example.com`,
      keycloakUserId: `kc-${i}`,
    }))
    let offset = 0
    const assignmentFindMany = vi.fn(async ({ limit }: { limit: number }) => {
      const slice = allAssignments.slice(offset, offset + limit)
      offset += slice.length
      return slice
    })
    const userFindMany = vi.fn(async () => allUsers)
    const userFindFirst = vi.fn()

    const ctx = {
      db: {
        query: {
          applications: {
            findMany: async () => [{ id: 'app-1', code: 'demo', keycloakClientId: 'kc-demo', accessClientRole: 'demo_access' }],
          },
          applicationAssignments: { findMany: assignmentFindMany },
          portalUsers: { findMany: userFindMany, findFirst: userFindFirst },
        },
        update: () => ({ set: () => ({ where: async () => {} }) }),
      },
      keycloak: {
        findClientByClientId: async () => ({ id: 'kc-cid' }),
        listUserClientRoles: async () => [{ name: 'demo_access' }],
      },
      mq: {},
    } as unknown as JobContext

    const res = await reconcileApplicationProjections(ctx)
    expect(res.processed).toBe(total)
    expect(assignmentFindMany).toHaveBeenCalledTimes(2)
    expect(userFindMany).toHaveBeenCalledTimes(2) // 每页 1 次批量查询，而非 510 次 N+1
    expect(userFindFirst).not.toHaveBeenCalled()
  })

  it('deliverDueWebhooks 认领行(processing+lease)防并发重复投递、附带 AbortSignal 超时且生产阻断内网 SSRF', async () => {
    const deliveries = [
      {
        id: 'wh-1',
        applicationId: 'app-1',
        eventId: 'evt_1',
        eventType: 'identity.user.disabled',
        payload: { eventId: 'evt_1' },
        status: 'pending',
        attempts: 0,
        leaseExpiresAt: null as Date | null,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    ]

    let releaseFetch!: () => void
    let fetchStarted!: () => void
    const fetchStartedPromise = new Promise<void>((r) => (fetchStarted = r))
    const observedSignals: Array<AbortSignal | null | undefined> = []

    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      observedSignals.push(init?.signal)
      fetchStarted()
      await new Promise<void>((r) => (releaseFetch = r))
      return new Response(null, { status: 200 })
    })

    const db = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        fn({
          select: () => ({
            from: () => ({
              where: () => ({
                orderBy: () => ({
                  limit: () => ({
                    for: async () =>
                      deliveries
                        .filter((d) => d.status === 'pending' || d.status === 'failed')
                        .map((d) => ({ ...d })),
                  }),
                }),
              }),
            }),
          }),
          update: () => ({
            set: (patch: Record<string, unknown>) => ({
              where: async () => {
                for (const d of deliveries) {
                  if (d.status === 'pending' || d.status === 'failed') {
                    Object.assign(d, patch)
                  }
                }
              },
            }),
          }),
        }),
      query: {
        applications: {
          findFirst: async () => ({
            id: 'app-1',
            code: 'demo',
            webhookUrl: 'https://hooks.example.com/events',
            webhookSecretRef: 'DEMO_WEBHOOK_SECRET',
          }),
        },
      },
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: async () => {
            Object.assign(deliveries[0], patch)
          },
        }),
      }),
    }

    const ctx = { db, mq: {}, keycloak: {}, fetchImpl } as unknown as JobContext

    // Worker 1 认领并开始 HTTP 投递
    const w1 = deliverDueWebhooks(ctx)
    await fetchStartedPromise
    expect(deliveries[0].status).toBe('processing')
    expect(deliveries[0].leaseExpiresAt).toBeInstanceOf(Date)

    // Worker 2 并发扫描：不得重复投递
    const r2 = await deliverDueWebhooks(ctx)
    expect(r2).toEqual({ processed: 0, failed: 0 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    releaseFetch()
    const r1 = await w1
    expect(r1).toEqual({ processed: 1, failed: 0 })
    expect(deliveries[0].status).toBe('delivered')
    expect(observedSignals[0]).toBeInstanceOf(AbortSignal)

    // 生产环境下内网 Webhook 地址在 fetch 前即被阻断
    vi.stubEnv('NODE_ENV', 'production')
    const ssrfFetch = vi.fn()
    deliveries[0].status = 'pending'
    deliveries[0].attempts = 0
    const ssrfCtx = {
      db: {
        ...db,
        query: {
          applications: {
            findFirst: async () => ({
              id: 'app-1',
              code: 'demo',
              webhookUrl: 'http://169.254.169.254/latest/meta-data/',
              webhookSecretRef: 'DEMO_WEBHOOK_SECRET',
            }),
          },
        },
      },
      mq: {},
      keycloak: {},
      fetchImpl: ssrfFetch,
    } as unknown as JobContext

    const ssrfRes = await deliverDueWebhooks(ssrfCtx)
    expect(ssrfRes.failed).toBe(1)
    expect(ssrfFetch).not.toHaveBeenCalled()
  })

  it('retryDeadLetterEvents 对 webhook 与 outbox 死信施加自动重放次数上限，避免无限循环重放', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    // 场景 A: webhook 同一 (eventId, consumer) 已经历史重放了 MAX_DLQ_AUTO_REPLAYS 次 → 停止再重置投递单
    const webhookDlq = {
      id: 'dlq-wh-3',
      source: 'webhook',
      eventId: 'evt_broken',
      eventType: 'identity.user.disabled',
      consumer: 'webhook:broken-app',
      payload: {},
      autoRetryCount: 0,
      resolvedAt: null as Date | null,
    }
    const priorResolved = Array.from({ length: MAX_DLQ_AUTO_REPLAYS }, (_, i) => ({
      id: `dlq-wh-${i + 1}`,
      source: 'webhook',
      eventId: 'evt_broken',
      consumer: 'webhook:broken-app',
      resolvedAt: new Date(),
    }))
    const txSpy = vi.fn()
    let findManyCall = 0
    const whDb = {
      query: {
        deadLetterEvents: {
          findMany: vi.fn(async () => {
            findManyCall++
            if (findManyCall === 1) return [webhookDlq]
            return priorResolved
          }),
        },
      },
      transaction: txSpy,
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: async () => {
            Object.assign(webhookDlq, patch)
          },
        }),
      }),
    }

    const whRes = await retryDeadLetterEvents({ db: whDb, mq: {}, keycloak: {} } as unknown as JobContext)
    expect(whRes).toEqual({ processed: 0, failed: 0 })
    expect(txSpy).not.toHaveBeenCalled() // 不再重置 webhook_deliveries
    expect(webhookDlq.resolvedAt).toBeNull() // 保留未解决供告警/人工处理
    expect(webhookDlq.autoRetryCount).toBe(MAX_DLQ_AUTO_REPLAYS) // 下轮 SQL WHERE auto_retry_count < MAX 自动跳过

    // 场景 B: outbox 死信连续重放失败达到 MAX_DLQ_AUTO_REPLAYS 次后终止自动重放
    const outboxDlq = {
      id: 'dlq-ob-1',
      source: 'outbox',
      eventId: 'evt_ob_fail',
      eventType: 'identity.user.updated',
      consumer: null,
      payload: { eventId: 'evt_ob_fail' },
      autoRetryCount: 0,
      resolvedAt: null as Date | null,
    }
    const obPublish = vi.fn(async () => {
      throw new Error('broker down')
    })
    const obDb = {
      query: {
        deadLetterEvents: {
          findMany: async () =>
            outboxDlq.resolvedAt === null && outboxDlq.autoRetryCount < MAX_DLQ_AUTO_REPLAYS ? [outboxDlq] : [],
        },
      },
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: async () => {
            Object.assign(outboxDlq, patch)
          },
        }),
      }),
    }
    const obCtx = { db: obDb, mq: { publish: obPublish }, keycloak: {} } as unknown as JobContext

    for (let i = 0; i < MAX_DLQ_AUTO_REPLAYS + 3; i++) {
      await retryDeadLetterEvents(obCtx)
    }
    expect(obPublish).toHaveBeenCalledTimes(MAX_DLQ_AUTO_REPLAYS)
    expect(outboxDlq.autoRetryCount).toBe(MAX_DLQ_AUTO_REPLAYS)
    expect(outboxDlq.resolvedAt).toBeNull()

    warnSpy.mockRestore()
    errSpy.mockRestore()
  })
})
