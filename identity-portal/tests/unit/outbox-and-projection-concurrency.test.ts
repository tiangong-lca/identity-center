import { describe, expect, it, vi } from 'vitest'
import { dispatchOutboxEvents } from '@/server/jobs/dispatch-outbox-events'
import { projectKeycloakAssignments } from '@/server/jobs/project-assignments'
import type { JobContext } from '@/server/jobs/types'

type OutboxRow = {
  id: string
  eventType: string
  eventVersion: number
  payload: Record<string, unknown>
  status: string
  attempts: number
  lastError: string | null
  leaseExpiresAt: Date | null
  publishedAt: Date | null
  traceId: string | null
  operationId: string | null
  createdAt: Date
}

function createOutboxFakeDb(initial: OutboxRow[]) {
  const rows = initial.map((r) => ({ ...r }))
  const deadLetters: unknown[] = []
  let forUpdateSkipLockedUsed = false

  const makeTx = () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              for: async (mode: string, opts?: { skipLocked?: boolean }) => {
                if (mode === 'update' && opts?.skipLocked) forUpdateSkipLockedUsed = true
                const now = Date.now()
                // 模拟 SQL WHERE: pending 或 lease 已过期的 processing
                return rows
                  .filter(
                    (r) =>
                      r.status === 'pending' ||
                      (r.status === 'processing' && (!r.leaseExpiresAt || r.leaseExpiresAt.getTime() <= now)),
                  )
                  .map((r) => ({ ...r }))
              },
            }),
          }),
        }),
      }),
    }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: async () => {
          // 批量认领或单行失败更新
          if (patch.status === 'processing' && patch.leaseExpiresAt instanceof Date) {
            const now = Date.now()
            for (const r of rows) {
              if (
                r.status === 'pending' ||
                (r.status === 'processing' && (!r.leaseExpiresAt || r.leaseExpiresAt.getTime() <= now))
              ) {
                r.status = 'processing'
                r.attempts += 1
                r.leaseExpiresAt = patch.leaseExpiresAt
              }
            }
          } else if (patch.status === 'failed') {
            for (const r of rows) {
              r.status = 'failed'
              r.leaseExpiresAt = null
              r.lastError = (patch.lastError as string) ?? null
            }
          }
        },
      }),
    }),
    insert: () => ({
      values: async (v: unknown) => {
        deadLetters.push(v)
      },
    }),
  })

  const db = {
    transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: async () => {
          for (const r of rows) {
            if (patch.status) r.status = patch.status as string
            if ('leaseExpiresAt' in patch) r.leaseExpiresAt = (patch.leaseExpiresAt as Date | null) ?? null
            if ('publishedAt' in patch) r.publishedAt = (patch.publishedAt as Date | null) ?? null
            if ('lastError' in patch) r.lastError = (patch.lastError as string | null) ?? null
          }
        },
      }),
    }),
  }

  return {
    db,
    rows,
    deadLetters,
    wasForUpdateSkipLockedUsed: () => forUpdateSkipLockedUsed,
  }
}

describe('Item #6: Outbox 租约防并发重复派发 与 准入投影单调并发守卫', () => {
  it('dispatchOutboxEvents 事务内原子切换 processing+lease，并发第二实例不会重复派发，超时租约可回收', async () => {
    const fake = createOutboxFakeDb([
      {
        id: 'ob-1',
        eventType: 'identity.user.disabled',
        eventVersion: 1,
        payload: { eventId: 'evt_1', eventType: 'identity.user.disabled', eventVersion: 1, payload: {} },
        status: 'pending',
        attempts: 0,
        lastError: null,
        leaseExpiresAt: null,
        publishedAt: null,
        traceId: null,
        operationId: null,
        createdAt: new Date(),
      },
    ])

    let releaseFirstPublish!: () => void
    let publishStarted!: () => void
    const publishStartedPromise = new Promise<void>((r) => (publishStarted = r))
    const publish = vi.fn(async () => {
      publishStarted()
      await new Promise<void>((r) => (releaseFirstPublish = r))
    })

    const ctx = { db: fake.db, mq: { publish }, keycloak: {} } as unknown as JobContext

    // 实例 A 开始派发并停在 MQ 发布中
    const workerA = dispatchOutboxEvents(ctx)
    await publishStartedPromise
    expect(fake.wasForUpdateSkipLockedUsed()).toBe(true)
    expect(fake.rows[0].status).toBe('processing')
    expect(fake.rows[0].leaseExpiresAt).toBeInstanceOf(Date)
    expect(fake.rows[0].attempts).toBe(1)

    // 实例 B 在发布未完成时并发运行：不得重复认领也不得重复发布
    const resB = await dispatchOutboxEvents(ctx)
    expect(resB).toEqual({ processed: 0, failed: 0 })
    expect(publish).toHaveBeenCalledTimes(1)
    expect(fake.rows[0].attempts).toBe(1)

    // 放行实例 A → published 且清空租约
    releaseFirstPublish()
    const resA = await workerA
    expect(resA).toEqual({ processed: 1, failed: 0 })
    expect(fake.rows[0].status).toBe('published')
    expect(fake.rows[0].leaseExpiresAt).toBeNull()

    // 模拟崩溃残留的过期租约：status=processing 且 leaseExpiresAt 已过期 → 应被下轮回收并发布
    const stale = createOutboxFakeDb([
      {
        ...fake.rows[0],
        id: 'ob-stale',
        status: 'processing',
        attempts: 1,
        leaseExpiresAt: new Date(Date.now() - 5_000),
        publishedAt: null,
      },
    ])
    const publish2 = vi.fn(async () => {})
    const recovered = await dispatchOutboxEvents({ db: stale.db, mq: { publish: publish2 }, keycloak: {} } as unknown as JobContext)
    expect(recovered).toEqual({ processed: 1, failed: 0 })
    expect(publish2).toHaveBeenCalledTimes(1)
    expect(stale.rows[0].status).toBe('published')
  })

  it('projectKeycloakAssignments 投影前重读最新事实，不被扫描时的旧 active 快照复活已撤销权限', async () => {
    const t1 = new Date('2026-12-07T01:00:00.000Z')
    const t2 = new Date('2026-12-07T01:00:05.000Z')
    const staleSnapshot = {
      id: 'asgn-1',
      applicationId: 'app-1',
      portalUserId: 'user-1',
      keycloakSub: 'sub-1',
      status: 'active',
      projectionStatus: 'pending',
      updatedAt: t1,
    }
    // 管理员在扫描后立即撤销
    const liveRow = { ...staleSnapshot, status: 'revoked', updatedAt: t2 }

    const grantClientRole = vi.fn(async () => {})
    const revokeClientRole = vi.fn(async () => {})

    const db = {
      query: {
        applicationAssignments: {
          findMany: async () => [staleSnapshot],
          findFirst: async () => ({ ...liveRow }),
        },
        applications: {
          findFirst: async () => ({ id: 'app-1', keycloakClientId: 'kc-c1', accessClientRole: 'app_access' }),
        },
        portalUsers: {
          findFirst: async () => ({ id: 'user-1', keycloakUserId: 'kc-u1', keycloakSub: 'sub-1' }),
        },
      },
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              Object.assign(liveRow, patch)
              return [{ id: liveRow.id }]
            },
          }),
        }),
      }),
    }

    const ctx = {
      db,
      mq: {},
      keycloak: {
        findClientByClientId: async () => ({ id: 'kc-client-uuid' }),
        grantClientRole,
        revokeClientRole,
      },
    } as unknown as JobContext

    const res = await projectKeycloakAssignments(ctx)
    expect(res).toEqual({ processed: 1, failed: 0 })
    expect(grantClientRole).not.toHaveBeenCalled()
    expect(revokeClientRole).toHaveBeenCalledWith('kc-u1', 'kc-client-uuid', 'app_access')
  })

  it('projectKeycloakAssignments 在授予投影进行期间若被并发撤销，写回守卫命中后立即补偿撤销角色', async () => {
    const t1 = new Date('2026-12-07T01:00:00.000Z')
    const t2 = new Date('2026-12-07T01:00:05.000Z')
    const liveRow = {
      id: 'asgn-race',
      applicationId: 'app-1',
      portalUserId: 'user-1',
      keycloakSub: 'sub-1',
      status: 'active',
      projectionStatus: 'pending',
      updatedAt: t1,
    }
    let writeAttempt = 0
    const grantClientRole = vi.fn(async () => {
      // 模拟在 grantClientRole 网络往返期间，管理员并发将准入撤销并刷新 updatedAt
      liveRow.status = 'revoked'
      liveRow.updatedAt = t2
    })
    const revokeClientRole = vi.fn(async () => {})

    const db = {
      query: {
        applicationAssignments: {
          findMany: async () => [{ ...liveRow }],
          findFirst: async () => ({ ...liveRow }),
        },
        applications: {
          findFirst: async () => ({ id: 'app-1', keycloakClientId: 'kc-c1', accessClientRole: 'app_access' }),
        },
        portalUsers: {
          findFirst: async () => ({ id: 'user-1', keycloakUserId: 'kc-u1', keycloakSub: 'sub-1' }),
        },
      },
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            writeAttempt++
            if (writeAttempt === 1) {
              // 首次写回携带旧 (status='active', updatedAt=t1)，因并发已改为 revoked/t2 而返回空集
              return { returning: async () => [] }
            }
            Object.assign(liveRow, patch)
            return Promise.resolve([])
          },
        }),
      }),
    }

    const ctx = {
      db,
      mq: {},
      keycloak: {
        findClientByClientId: async () => ({ id: 'kc-client-uuid' }),
        grantClientRole,
        revokeClientRole,
      },
    } as unknown as JobContext

    await projectKeycloakAssignments(ctx)
    expect(grantClientRole).toHaveBeenCalledTimes(1)
    expect(revokeClientRole).toHaveBeenCalledTimes(1)
    expect(revokeClientRole).toHaveBeenCalledWith('kc-u1', 'kc-client-uuid', 'app_access')
    expect(liveRow.status).toBe('revoked')
  })
})
