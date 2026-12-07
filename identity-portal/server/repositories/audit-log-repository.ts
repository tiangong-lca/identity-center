import { createHash } from 'node:crypto'
import { and, count, desc, eq, sql, type SQL } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import * as schema from '@/db/schema'
import { buildPageResult, paginate, type PageParams, type PageResult } from '@/lib/db/pagination'

type Db = NodePgDatabase<typeof schema>

export type AuditLog = typeof schema.auditLogs.$inferSelect
export type AppendAuditLog = Omit<
  typeof schema.auditLogs.$inferInsert,
  'id' | 'recordHash' | 'previousHash' | 'createdAt'
>

export type ListAuditLogsParams = PageParams & {
  action?: string
  actorKeycloakSub?: string
  targetType?: string
  targetId?: string
}

/** 稳定序列化(键排序),保证 hash 与 JSON 键序无关 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`
}

export function computeRecordHash(previousHash: string | null, record: AppendAuditLog): string {
  return createHash('sha256')
    .update(`${previousHash ?? ''}|${canonicalize(record)}`)
    .digest('hex')
}

/**
 * 审计日志仓储(append-only):
 * 每条记录 record_hash = sha256(previous_hash + canonical(record)) 构成 hash 链。
 * 仅提供 append 与查询,不提供更新/删除。
 */
export function createAuditLogRepository(db: Db) {
  return {
    async append(entry: AppendAuditLog): Promise<AuditLog> {
      // 事务级咨询锁串行化链尾读取与写入,防止 Read Committed 并发导致哈希链分叉;
      // 持锁后按单调递增的 createdAt 落库,避免先 BEGIN 后拿锁的事务产生乱序时间戳。
      return db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(1953066092, 1)`)
        const [last] = await tx
          .select({
            recordHash: schema.auditLogs.recordHash,
            createdAt: schema.auditLogs.createdAt,
          })
          .from(schema.auditLogs)
          .orderBy(desc(schema.auditLogs.createdAt), desc(schema.auditLogs.id))
          .limit(1)
        const previousHash = last?.recordHash ?? null
        const recordHash = computeRecordHash(previousHash, entry)
        const now = new Date()
        const createdAt =
          last?.createdAt && now.getTime() <= last.createdAt.getTime()
            ? new Date(last.createdAt.getTime() + 1)
            : now
        const [row] = await tx
          .insert(schema.auditLogs)
          .values({ ...entry, previousHash, recordHash, createdAt })
          .returning()
        return row
      })
    },

    async list(params: ListAuditLogsParams): Promise<PageResult<AuditLog>> {
      const { page, pageSize, limit, offset } = paginate(params)
      const conditions: SQL[] = []
      if (params.action) conditions.push(eq(schema.auditLogs.action, params.action))
      if (params.actorKeycloakSub)
        conditions.push(eq(schema.auditLogs.actorKeycloakSub, params.actorKeycloakSub))
      if (params.targetType) conditions.push(eq(schema.auditLogs.targetType, params.targetType))
      if (params.targetId) conditions.push(eq(schema.auditLogs.targetId, params.targetId))
      const where = conditions.length > 0 ? and(...conditions) : undefined

      const items = await db
        .select()
        .from(schema.auditLogs)
        .where(where)
        .orderBy(desc(schema.auditLogs.createdAt), desc(schema.auditLogs.id))
        .limit(limit)
        .offset(offset)
      const [{ n: total }] = await db.select({ n: count() }).from(schema.auditLogs).where(where)
      return buildPageResult(items, total, page, pageSize)
    },
  }
}

export type AuditLogRepository = ReturnType<typeof createAuditLogRepository>
