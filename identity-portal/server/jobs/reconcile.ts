import { and, asc, eq, gt, inArray, type SQL } from 'drizzle-orm'
import * as schema from '@/db/schema'
import type { JobContext, JobResult } from './types'
import { projectAssignment } from './project-assignments'

export const RECONCILE_BATCH_SIZE = 500

/**
 * 用户状态对账(高风险,每小时):按 id 游标分页扫全量用户,以平台事实为准修 Keycloak enabled;
 * KC 缺用户 → sync_status=failed 并告警日志(人工介入)。
 */
export async function reconcileKeycloakUsers(ctx: JobContext): Promise<JobResult> {
  let processed = 0
  let failed = 0
  let drift = 0
  let cursorId: string | null = null

  while (true) {
    const where: SQL | undefined = cursorId
      ? and(inArray(schema.portalUsers.status, ['active', 'disabled']), gt(schema.portalUsers.id, cursorId))
      : inArray(schema.portalUsers.status, ['active', 'disabled'])
    const users: Array<typeof schema.portalUsers.$inferSelect> = await ctx.db.query.portalUsers.findMany({
      where,
      orderBy: [asc(schema.portalUsers.id)],
      limit: RECONCILE_BATCH_SIZE,
    })
    if (users.length === 0) break

    for (const user of users) {
      if (!user.keycloakUserId) continue
      try {
        const kcUser = await ctx.keycloak.getUser(user.keycloakUserId)
        if (!kcUser) {
          failed++
          await ctx.db
            .update(schema.portalUsers)
            .set({ syncStatus: 'failed', updatedAt: new Date() })
            .where(eq(schema.portalUsers.id, user.id))
          console.error(`[reconcile] KC 缺用户 ${user.email}(${user.keycloakUserId}),需人工处理`)
          continue
        }
        const expectedEnabled = user.status === 'active'
        if (kcUser.enabled !== expectedEnabled) {
          drift++
          await ctx.keycloak.setUserEnabled(user.keycloakUserId, expectedEnabled)
          console.warn(
            `[reconcile] 修复用户状态漂移 ${user.email}: KC enabled=${kcUser.enabled} → ${expectedEnabled}`,
          )
        }
        if (user.syncStatus !== 'in_sync') {
          await ctx.db
            .update(schema.portalUsers)
            .set({ syncStatus: 'in_sync', updatedAt: new Date() })
            .where(eq(schema.portalUsers.id, user.id))
        }
        processed++
      } catch (error) {
        failed++
        console.error(`[reconcile] 用户 ${user.email} 对账失败:`, error)
      }
    }

    cursorId = users[users.length - 1].id
    if (users.length < RECONCILE_BATCH_SIZE) break
  }
  return { processed, failed, details: { drift } }
}

/**
 * 准入投影对账(高风险,每小时):按 id 游标分页并批量加载关联用户(消除 N+1),
 * 对比平台事实与 KC Client Role 实际,以平台为准补齐/移除(active 应有、revoked/expired 应无)。
 */
export async function reconcileApplicationProjections(ctx: JobContext): Promise<JobResult> {
  const apps = await ctx.db.query.applications.findMany({
    where: eq(schema.applications.status, 'active'),
  })
  let processed = 0
  let failed = 0
  let drift = 0

  for (const app of apps) {
    const kcClient = await ctx.keycloak.findClientByClientId(app.keycloakClientId)
    if (!kcClient?.id) {
      console.error(`[reconcile] 应用 ${app.code} 的 KC client 缺失`)
      failed++
      continue
    }

    let cursorId: string | null = null
    while (true) {
      const where: SQL | undefined = cursorId
        ? and(
            eq(schema.applicationAssignments.applicationId, app.id),
            gt(schema.applicationAssignments.id, cursorId),
          )
        : eq(schema.applicationAssignments.applicationId, app.id)
      const assignments: Array<typeof schema.applicationAssignments.$inferSelect> =
        await ctx.db.query.applicationAssignments.findMany({
        where,
        orderBy: [asc(schema.applicationAssignments.id)],
        limit: RECONCILE_BATCH_SIZE,
      })
      if (assignments.length === 0) break

      const userIds = [...new Set(assignments.map((a) => a.portalUserId))]
      const users =
        userIds.length > 0
          ? await ctx.db.query.portalUsers.findMany({
              where: inArray(schema.portalUsers.id, userIds),
            })
          : []
      const userById = new Map(users.map((u) => [u.id, u]))

      for (const assignment of assignments) {
        const user = userById.get(assignment.portalUserId)
        if (!user?.keycloakUserId) continue
        try {
          const roles = await ctx.keycloak.listUserClientRoles(user.keycloakUserId, kcClient.id)
          const has = roles.some((r) => r.name === app.accessClientRole)
          const shouldHave = assignment.status === 'active'
          if (has !== shouldHave) {
            drift++
            await projectAssignment(ctx, assignment)
            await ctx.db
              .update(schema.applicationAssignments)
              .set({ projectionStatus: 'projected', projectedAt: new Date(), lastProjectionError: null })
              .where(
                and(
                  eq(schema.applicationAssignments.id, assignment.id),
                  eq(schema.applicationAssignments.status, assignment.status),
                  eq(schema.applicationAssignments.updatedAt, assignment.updatedAt),
                ),
              )
            console.warn(
              `[reconcile] 修复准入漂移 app=${app.code} user=${user.email} 应有=${shouldHave} 实际=${has}`,
            )
          }
          processed++
        } catch (error) {
          failed++
          console.error(`[reconcile] 准入对账失败 app=${app.code}:`, error)
        }
      }

      cursorId = assignments[assignments.length - 1].id
      if (assignments.length < RECONCILE_BATCH_SIZE) break
    }
  }
  return { processed, failed, details: { drift } }
}
