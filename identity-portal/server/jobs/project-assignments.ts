import { and, eq, inArray } from 'drizzle-orm'
import * as schema from '@/db/schema'
import type { JobContext, JobResult } from './types'

type Assignment = typeof schema.applicationAssignments.$inferSelect

/** 单条准入投影(active→授予,revoked/expired→移除);供重投影任务与事件消费共用 */
export async function projectAssignment(ctx: JobContext, assignment: Assignment): Promise<void> {
  const app = await ctx.db.query.applications.findFirst({
    where: eq(schema.applications.id, assignment.applicationId),
  })
  if (!app) throw new Error(`应用 ${assignment.applicationId} 不存在`)
  const user = await ctx.db.query.portalUsers.findFirst({
    where: eq(schema.portalUsers.id, assignment.portalUserId),
  })
  if (!user) throw new Error(`用户 ${assignment.portalUserId} 不存在`)

  const kcClient = await ctx.keycloak.findClientByClientId(app.keycloakClientId)
  if (!kcClient?.id) throw new Error(`Keycloak client ${app.keycloakClientId} 不存在`)
  const kcUserId = user.keycloakUserId ?? user.keycloakSub

  if (assignment.status === 'active') {
    await ctx.keycloak.grantClientRole(kcUserId, kcClient.id, app.accessClientRole)
  } else {
    await ctx.keycloak.revokeClientRole(kcUserId, kcClient.id, app.accessClientRole)
  }
}

/**
 * Keycloak 投影重试任务:扫 projection_status ∈ {pending, failed} 的准入,
 * 每次投影前重读最新事实,写回时以 (status, updatedAt) 乐观并发守卫防止旧快照覆盖并发撤销;
 * 若在投影期间发生并发状态翻转(如 active → revoked),立即按最新状态补偿投影避免误授残留。
 */
export async function projectKeycloakAssignments(ctx: JobContext): Promise<JobResult> {
  const candidates = await ctx.db.query.applicationAssignments.findMany({
    where: inArray(schema.applicationAssignments.projectionStatus, ['pending', 'failed']),
    limit: 200,
  })
  let processed = 0
  let failed = 0
  for (const candidate of candidates) {
    const latest = await ctx.db.query.applicationAssignments.findFirst({
      where: eq(schema.applicationAssignments.id, candidate.id),
    })
    if (!latest || (latest.projectionStatus !== 'pending' && latest.projectionStatus !== 'failed')) {
      continue
    }
    try {
      await projectAssignment(ctx, latest)
      const updated = await ctx.db
        .update(schema.applicationAssignments)
        .set({ projectionStatus: 'projected', projectedAt: new Date(), lastProjectionError: null })
        .where(
          and(
            eq(schema.applicationAssignments.id, latest.id),
            eq(schema.applicationAssignments.status, latest.status),
            eq(schema.applicationAssignments.updatedAt, latest.updatedAt),
          ),
        )
        .returning({ id: schema.applicationAssignments.id })

      if (updated.length === 0) {
        // 并发期间事实已被修改(例如管理员撤销了刚准备授予的准入),立即按最新事实重投影避免旧授予残留
        const current = await ctx.db.query.applicationAssignments.findFirst({
          where: eq(schema.applicationAssignments.id, latest.id),
        })
        if (current && current.status !== latest.status) {
          await projectAssignment(ctx, current)
          await ctx.db
            .update(schema.applicationAssignments)
            .set({ projectionStatus: 'projected', projectedAt: new Date(), lastProjectionError: null })
            .where(
              and(
                eq(schema.applicationAssignments.id, current.id),
                eq(schema.applicationAssignments.status, current.status),
                eq(schema.applicationAssignments.updatedAt, current.updatedAt),
              ),
            )
        }
        continue
      }
      processed++
    } catch (error) {
      failed++
      await ctx.db
        .update(schema.applicationAssignments)
        .set({
          projectionStatus: 'failed',
          lastProjectionError: error instanceof Error ? error.message : String(error),
        })
        .where(
          and(
            eq(schema.applicationAssignments.id, latest.id),
            eq(schema.applicationAssignments.status, latest.status),
            eq(schema.applicationAssignments.updatedAt, latest.updatedAt),
          ),
        )
    }
  }
  return { processed, failed }
}
