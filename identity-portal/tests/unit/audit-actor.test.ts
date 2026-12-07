import { describe, expect, it, vi } from 'vitest'
import * as schema from '@/db/schema'
import { newAuditContext, runWithAuditContext } from '@/lib/audit/context'
import { createAdminRbacService } from '@/server/services/admin-rbac-service'
import { createAppRoleAssignmentService } from '@/server/services/app-role-assignment-service'
import { createApplicationService } from '@/server/services/application-service'
import { createAssignmentService } from '@/server/services/assignment-service'
import { actorOf } from '@/server/services/audit-actor'
import { createCatalogService } from '@/server/services/catalog-service'
import type { ServiceContext } from '@/server/services/context'
import { createOrganizationService } from '@/server/services/organization-service'
import { createRegistrationService } from '@/server/services/registration-service'
import { createUserService } from '@/server/services/user-service'

const TEST_ACTOR_CONTEXT = newAuditContext({
  requestId: 'req-audit-73',
  traceId: 'trace-audit-73',
  operationId: 'op-audit-73',
  actor: {
    keycloakSub: 'kc-admin-73',
    email: 'admin@example.com',
    ip: '203.0.113.42',
    userAgent: 'IdentityPortalTest/1.0',
  },
})

const EXPECTED_AUDIT_METADATA = {
  actorKeycloakSub: 'kc-admin-73',
  actorEmail: 'admin@example.com',
  ip: '203.0.113.42',
  userAgent: 'IdentityPortalTest/1.0',
  requestId: 'req-audit-73',
  traceId: 'trace-audit-73',
  operationId: 'op-audit-73',
}

function makeAuditCapturingContext() {
  const auditEntries: Array<Record<string, unknown>> = []
  const now = new Date('2026-12-07T00:00:00.000Z')

  const makeInsert = () => (table: unknown) => ({
    values: (val: Record<string, unknown>) => {
      if (table === schema.auditLogs) {
        auditEntries.push(val)
      }
      return {
        returning: async () => [{ id: 'row-1', updatedAt: now, status: 'active', ...val }],
      }
    },
  })

  const makeUpdate = () => () => ({
    set: (val: Record<string, unknown>) => ({
      where: () => ({
        returning: async () => [{ id: 'row-1', updatedAt: now, ...val }],
      }),
    }),
  })

  const makeDelete = () => () => ({
    where: () => ({
      returning: async () => [{ id: 'row-1' }],
    }),
  })

  const query = {
    applications: {
      findFirst: vi.fn(async () => ({
        id: 'app-1',
        code: 'crm',
        name: 'CRM',
        status: 'pending_deactivate',
        keycloakClientId: 'crm-web',
        accessClientRole: 'crm_access',
      })),
    },
    applicationRoles: {
      findFirst: vi.fn(async () => ({
        id: 'role-1',
        applicationId: 'app-1',
        code: 'editor',
        status: 'active',
      })),
    },
    applicationAssignments: {
      findFirst: vi.fn(async () => undefined),
    },
    applicationUserRoles: {
      findFirst: vi.fn(async () => ({
        id: 'assign-1',
        applicationId: 'app-1',
        applicationRoleId: 'role-1',
        portalUserId: 'user-1',
        keycloakSub: 'user-sub-1',
        scopeType: 'global',
        scopeId: '',
        status: 'active',
      })),
    },
    portalUsers: {
      findFirst: vi.fn(async () => ({
        id: 'user-1',
        keycloakSub: 'user-sub-1',
        keycloakUserId: 'kc-user-1',
        email: 'user@example.com',
        status: 'active',
      })),
    },
    registrationRequests: {
      findFirst: vi.fn(async () => ({
        id: 'reg-1',
        email: 'applicant@example.com',
        status: 'pending',
      })),
    },
  }

  const db = {
    query,
    insert: makeInsert(),
    update: makeUpdate(),
    delete: makeDelete(),
    select: () => ({
      from: () => ({
        where: async () => [{ value: 0 }],
        orderBy: () => ({
          limit: async () => [],
        }),
      }),
    }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const tx = {
        query,
        execute: async () => ({ rows: [] }),
        select: () => ({
          from: () => ({
            orderBy: () => ({
              limit: async () => [],
            }),
          }),
        }),
        insert: makeInsert(),
        update: makeUpdate(),
        delete: makeDelete(),
      }
      return fn(tx)
    },
  }

  const keycloak = {
    findClientByClientId: vi.fn(async () => ({ id: 'kc-client-1' })),
    grantClientRole: vi.fn(async () => {}),
    resetMfa: vi.fn(async () => {}),
  }

  return {
    ctx: { db, keycloak } as unknown as ServiceContext,
    auditEntries,
  }
}

describe('actorOf() 统一审计主体与元数据传播', () => {
  it('无 AuditContext 时回落 system 且元数据为 undefined', () => {
    expect(actorOf()).toEqual({
      actorKeycloakSub: 'system',
      actorEmail: undefined,
      ip: undefined,
      userAgent: undefined,
      requestId: undefined,
      traceId: undefined,
      operationId: undefined,
    })
  })

  it('AuditContext 无 actor 时保留链路 ID 并回落 system', async () => {
    const publicCtx = newAuditContext({
      requestId: 'req-pub',
      traceId: 'trace-pub',
      operationId: 'op-pub',
    })
    const actual = await runWithAuditContext(publicCtx, async () => actorOf())
    expect(actual).toEqual({
      actorKeycloakSub: 'system',
      actorEmail: undefined,
      ip: undefined,
      userAgent: undefined,
      requestId: 'req-pub',
      traceId: 'trace-pub',
      operationId: 'op-pub',
    })
  })

  it('AuditContext 含完整 actor 时原样透传 ip 与 userAgent 等字段', async () => {
    const actual = await runWithAuditContext(TEST_ACTOR_CONTEXT, async () => actorOf())
    expect(actual).toEqual(EXPECTED_AUDIT_METADATA)
  })

  it('全部 8 个业务服务的审计写入均传播 ip 与 userAgent 元数据', async () => {
    const cases: Array<{
      name: string
      expectedAction: string
      run: (ctx: ServiceContext) => Promise<unknown>
    }> = [
      {
        name: 'admin-rbac-service',
        expectedAction: 'admin_role.unbind_user',
        run: (ctx) => createAdminRbacService(ctx).unbindUser('binding-1'),
      },
      {
        name: 'app-role-assignment-service',
        expectedAction: 'role.revoke',
        run: (ctx) => createAppRoleAssignmentService(ctx).revoke('app-1', 'assign-1'),
      },
      {
        name: 'application-service',
        expectedAction: 'app.update',
        run: (ctx) => createApplicationService(ctx).update('app-1', { name: 'CRM v2' }),
      },
      {
        name: 'assignment-service',
        expectedAction: 'app.assign_user',
        run: (ctx) => createAssignmentService(ctx).grant('app-1', 'user-1'),
      },
      {
        name: 'catalog-service',
        expectedAction: 'catalog.deactivate',
        run: (ctx) => createCatalogService(ctx).confirmDeactivate({ appCode: 'crm' }),
      },
      {
        name: 'organization-service',
        expectedAction: 'org.remove_member',
        run: (ctx) => createOrganizationService(ctx).removeMember('org-1', 'user-1'),
      },
      {
        name: 'registration-service',
        expectedAction: 'registration.reject',
        run: (ctx) => createRegistrationService(ctx).reject('reg-1', { reviewComment: 'incomplete' }),
      },
      {
        name: 'user-service',
        expectedAction: 'user.reset_mfa',
        run: (ctx) => createUserService(ctx).resetMfa('user-1'),
      },
    ]

    for (const tc of cases) {
      const { ctx, auditEntries } = makeAuditCapturingContext()
      await runWithAuditContext(TEST_ACTOR_CONTEXT, () => tc.run(ctx))
      expect(auditEntries, `${tc.name} 应写入 1 条审计记录`).toHaveLength(1)
      expect(auditEntries[0], `${tc.name} 审计记录应包含完整 actor/ip/userAgent 元数据`).toMatchObject({
        ...EXPECTED_AUDIT_METADATA,
        action: tc.expectedAction,
      })
    }
  })
})
