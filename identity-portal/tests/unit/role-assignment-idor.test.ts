import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAppRoleAssignmentService } from '@/server/services/app-role-assignment-service'
import type { ServiceContext } from '@/server/services/context'

const routeState = vi.hoisted(() => ({
  ctx: null as ServiceContext | null,
}))

vi.mock('@/lib/auth', () => ({
  auth: async () => null,
  handlers: { GET: () => {}, POST: () => {} },
  signIn: async () => {},
  signOut: async () => {},
  ADMIN_CONSOLE_ROLE: 'admin_console_access',
}))

vi.mock('@/lib/auth/require-admin', () => ({
  requireAdmin: async () => ({
    keycloakSub: 'app-a-admin',
    email: 'admin-a@example.com',
    roles: ['admin_console_access'],
    isAdmin: true,
  }),
}))

vi.mock('@/server/policies/admin-policy', () => ({
  requirePermission: vi.fn(async () => {}),
}))

vi.mock('@/lib/rate-limit/redis', () => ({
  getRedis: () => ({}),
}))

vi.mock('@/lib/rate-limit/sliding-window', () => ({
  RATE_LIMIT_RULES: { adminApi: { limit: 100, windowSec: 60 } },
  rateLimitKey: () => 'rl:test',
  hashDim: (v: string) => v,
  checkRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }),
}))

vi.mock('@/server/services/context', () => ({
  createServiceContext: () => {
    if (!routeState.ctx) throw new Error('test ctx not set')
    return routeState.ctx
  },
}))

import { DELETE } from '@/app/api/admin/applications/[id]/role-assignments/[assignmentId]/route'

function makeFakeContext(existing: {
  id: string
  applicationId: string
  applicationRoleId: string
  portalUserId: string
  keycloakSub: string
  scopeType: string
  scopeId: string
  status: string
} | null) {
  const txFn = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    const saved = existing ? { ...existing, status: 'revoked', projectionStatus: 'pending' } : null
    const tx = {
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => (saved ? [saved] : []),
          }),
        }),
      }),
      insert: () => ({
        values: () => ({
          returning: async () => [{ id: 'evt-1' }],
        }),
      }),
      execute: async () => ({ rows: [] }),
      select: () => ({
        from: () => ({
          orderBy: () => ({
            limit: async () => [],
          }),
        }),
      }),
    }
    return fn(tx)
  })

  const db = {
    query: {
      applicationUserRoles: { findFirst: vi.fn(async () => existing ?? undefined) },
      applicationRoles: { findFirst: vi.fn(async () => ({ id: 'role-1', code: 'editor' })) },
      applications: { findFirst: vi.fn(async () => ({ id: existing?.applicationId ?? 'app-a', code: 'app-a' })) },
    },
    transaction: txFn,
  }
  return {
    ctx: { db, keycloak: {} } as unknown as ServiceContext,
    txFn,
  }
}

describe('Item #2: 撤销应用角色归属校验(防跨应用 IDOR)', () => {
  beforeEach(() => {
    routeState.ctx = null
  })

  it('service.revoke 拒绝撤销属于其他应用的角色分配并抛出 NOT_FOUND，不执行写操作', async () => {
    const { ctx, txFn } = makeFakeContext({
      id: 'assign-b-1',
      applicationId: 'app-b',
      applicationRoleId: 'role-b-1',
      portalUserId: 'user-1',
      keycloakSub: 'sub-1',
      scopeType: 'global',
      scopeId: '',
      status: 'active',
    })
    const svc = createAppRoleAssignmentService(ctx)

    await expect(svc.revoke('app-a', 'assign-b-1')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(txFn).not.toHaveBeenCalled()
  })

  it('DELETE /api/admin/applications/[id]/role-assignments/[assignmentId] 跨应用返回 404 NOT_FOUND', async () => {
    const { ctx, txFn } = makeFakeContext({
      id: 'assign-b-1',
      applicationId: 'app-b',
      applicationRoleId: 'role-b-1',
      portalUserId: 'user-1',
      keycloakSub: 'sub-1',
      scopeType: 'global',
      scopeId: '',
      status: 'active',
    })
    routeState.ctx = ctx

    const req = new NextRequest('http://localhost:3000/api/admin/applications/app-a/role-assignments/assign-b-1', {
      method: 'DELETE',
    })
    const res = await DELETE(req, { params: Promise.resolve({ id: 'app-a', assignmentId: 'assign-b-1' }) })
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
    expect(txFn).not.toHaveBeenCalled()
  })

  it('同应用 active 角色分配允许撤销并返回 200；已撤销记录返回 409 CONFLICT', async () => {
    const active = makeFakeContext({
      id: 'assign-a-1',
      applicationId: 'app-a',
      applicationRoleId: 'role-a-1',
      portalUserId: 'user-1',
      keycloakSub: 'sub-1',
      scopeType: 'global',
      scopeId: '',
      status: 'active',
    })
    routeState.ctx = active.ctx
    const req = new NextRequest('http://localhost:3000/api/admin/applications/app-a/role-assignments/assign-a-1', {
      method: 'DELETE',
    })
    const res = await DELETE(req, { params: Promise.resolve({ id: 'app-a', assignmentId: 'assign-a-1' }) })
    expect(res.status).toBe(200)
    expect(active.txFn).toHaveBeenCalled()

    const alreadyRevoked = makeFakeContext({
      id: 'assign-a-2',
      applicationId: 'app-a',
      applicationRoleId: 'role-a-1',
      portalUserId: 'user-1',
      keycloakSub: 'sub-1',
      scopeType: 'global',
      scopeId: '',
      status: 'revoked',
    })
    await expect(
      createAppRoleAssignmentService(alreadyRevoked.ctx).revoke('app-a', 'assign-a-2'),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })
})
