import { describe, expect, it } from 'vitest'
import { computeRecordHash, createAuditLogRepository } from '@/server/repositories/audit-log-repository'

type StoredAudit = {
  id: string
  actorKeycloakSub: string
  action: string
  targetType: string
  targetId: string
  result: string
  previousHash: string | null
  recordHash: string
  createdAt: Date
}

function sqlChunkText(query: unknown): string {
  const chunks = (query as { queryChunks?: Array<{ value?: unknown }> })?.queryChunks ?? []
  return chunks
    .map((c) => (Array.isArray(c.value) ? c.value.join('') : typeof c.value === 'string' ? c.value : ''))
    .join('')
}

describe('Item #7: 审计哈希链事务级咨询锁防并发分叉', () => {
  it('append() 在事务内先获取 pg_advisory_xact_lock 再读链尾，并发写入严格串行且链不断裂', async () => {
    const store: StoredAudit[] = []
    const lockEvents: string[] = []
    let seq = 0

    // 模拟 PostgreSQL pg_advisory_xact_lock 的事务级互斥队列
    let lockChain = Promise.resolve()

    const db = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        let releaseLock!: () => void
        const acquired = lockChain
        let lockHeld = false
        let readBeforeLock = false

        const tx = {
          execute: async (query: unknown) => {
            const text = sqlChunkText(query)
            if (text.includes('pg_advisory_xact_lock')) {
              lockChain = lockChain.then(
                () =>
                  new Promise<void>((resolve) => {
                    releaseLock = resolve
                  }),
              )
              await acquired
              lockHeld = true
              lockEvents.push('lock')
            }
            return { rows: [] }
          },
          select: () => ({
            from: () => ({
              orderBy: () => ({
                limit: async () => {
                  if (!lockHeld) readBeforeLock = true
                  // 故意引入异步让步：若无互斥锁，并发事务会同时读到相同链尾导致分叉
                  await new Promise((r) => setTimeout(r, 15))
                  const sorted = [...store].sort(
                    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
                  )
                  return sorted.slice(0, 1).map((r) => ({ recordHash: r.recordHash, createdAt: r.createdAt }))
                },
              }),
            }),
          }),
          insert: () => ({
            values: (val: Omit<StoredAudit, 'id'>) => ({
              returning: async () => {
                const row: StoredAudit = { ...val, id: `audit-${++seq}` }
                store.push(row)
                return [row]
              },
            }),
          }),
        }

        try {
          const result = await fn(tx)
          expect(readBeforeLock).toBe(false)
          return result
        } finally {
          if (lockHeld) {
            lockEvents.push('unlock')
            releaseLock()
          }
        }
      },
    }

    const repo = createAuditLogRepository(db as never)
    const base = {
      actorKeycloakSub: 'admin-1',
      targetType: 'user',
      result: 'success',
    }

    // 3 个并发 append 同时发起
    const results = await Promise.all([
      repo.append({ ...base, action: 'user.disable', targetId: 'u1' }),
      repo.append({ ...base, action: 'user.disable', targetId: 'u2' }),
      repo.append({ ...base, action: 'user.disable', targetId: 'u3' }),
    ])

    // 锁必须严格交替 lock/unlock（零重叠）
    expect(lockEvents).toEqual(['lock', 'unlock', 'lock', 'unlock', 'lock', 'unlock'])
    expect(results).toHaveLength(3)

    // 按插入顺序检查：无分叉、每条 previousHash 精确等于前一条 recordHash、createdAt 严格递增
    expect(store[0].previousHash).toBeNull()
    expect(store[1].previousHash).toBe(store[0].recordHash)
    expect(store[2].previousHash).toBe(store[1].recordHash)
    expect(store[1].createdAt.getTime()).toBeGreaterThan(store[0].createdAt.getTime())
    expect(store[2].createdAt.getTime()).toBeGreaterThan(store[1].createdAt.getTime())

    // 校验完整链哈希可重算
    let prev: string | null = null
    for (const row of store) {
      expect(row.previousHash).toBe(prev)
      const expected = computeRecordHash(prev, {
        actorKeycloakSub: row.actorKeycloakSub,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        result: row.result,
      })
      expect(row.recordHash).toBe(expected)
      prev = row.recordHash
    }
  })
})
