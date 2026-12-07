import { generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isTokenRevoked, recordSubjectRevocation, subjectRevocationKey } from '@/lib/auth/revocation'
import { loadGrants, requirePermission } from '@/server/policies/admin-policy'
import { createUserService } from '@/server/services/user-service'
import type { ServiceContext } from '@/server/services/context'

const redisStore = vi.hoisted(() => {
  const map = new Map<string, string>()
  return {
    map,
    delCalls: [] as string[],
    client: {
      get: vi.fn(async (key: string) => map.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        map.set(key, value)
        return 'OK'
      }),
      del: vi.fn(async (...keys: string[]) => {
        for (const k of keys) {
          redisStore.delCalls.push(k)
          map.delete(k)
        }
        return keys.length
      }),
      exists: vi.fn(async (key: string) => (map.has(key) ? 1 : 0)),
    },
  }
})

const jwksState = vi.hoisted(() => ({
  publicKey: null as unknown,
}))

vi.mock('jose', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jose')>()
  return {
    ...actual,
    createRemoteJWKSet: () => async () => jwksState.publicKey,
  }
})

vi.mock('@/lib/rate-limit/redis', () => ({
  getRedis: () => redisStore.client,
}))

import { POST as backchannelLogout } from '@/app/api/auth/backchannel-logout/route'
import { authConfig } from '@/lib/auth/auth-config'

describe('Item #3: 会话吊销时间戳(重登录不复活旧 Cookie)与禁用用户权限拦截', () => {
  beforeEach(() => {
    redisStore.map.clear()
    redisStore.delCalls.length = 0
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('重登录绝不删除 oidc:revoked:{sub}，登出前签发的旧 JWT 在重登录后依然永久失效，新会话正常可用', async () => {
    const jwtCb = authConfig.callbacks!.jwt!
    const sub = 'user-sub-resurrection'

    // 1. 首次登录签发旧 token1
    const token1 = await jwtCb({
      token: { sub },
      user: { id: sub },
      account: {
        provider: 'keycloak',
        type: 'oidc',
        providerAccountId: sub,
        access_token: '',
        id_token: 'id-1',
      },
      profile: { sub },
    })
    expect(token1).not.toBeNull()
    expect(typeof token1!.issuedAt).toBe('number')

    // 2. 触发 backchannel logout(写入毫秒时间戳)
    const revokedAt = await recordSubjectRevocation(redisStore.client as never, sub)
    expect(redisStore.map.get(subjectRevocationKey(sub))).toBe(String(revokedAt))

    // 3. 旧 token1 被拒绝
    const checkOldBeforeRelogin = await jwtCb({
      token: { ...token1! },
      user: { id: sub },
      account: null,
    })
    expect(checkOldBeforeRelogin).toBeNull()

    // 4. 用户重新登录签发新 token2：绝不删除吊销键！
    const token2 = await jwtCb({
      token: { sub },
      user: { id: sub },
      account: {
        provider: 'keycloak',
        type: 'oidc',
        providerAccountId: sub,
        access_token: '',
        id_token: 'id-2',
      },
      profile: { sub },
    })
    expect(token2).not.toBeNull()
    expect(token2!.issuedAt!).toBeGreaterThan(revokedAt)
    expect(redisStore.delCalls).toHaveLength(0)
    expect(redisStore.map.has(subjectRevocationKey(sub))).toBe(true)

    // 5. 攻击者重放旧 token1：即使受害者已重登录，旧 token1 仍被永久拒绝！
    const replayOldAfterRelogin = await jwtCb({
      token: { ...token1! },
      user: { id: sub },
      account: null,
    })
    expect(replayOldAfterRelogin).toBeNull()

    // 6. 合法用户使用新 token2：正常放行！
    const checkNew = await jwtCb({
      token: { ...token2! },
      user: { id: sub },
      account: null,
    })
    expect(checkNew).not.toBeNull()
    expect(checkNew!.keycloakSub).toBe(sub)

    // 7. 再次登出后，新 token2 也被拒绝
    await recordSubjectRevocation(redisStore.client as never, sub)
    const checkNewAfterSecondLogout = await jwtCb({
      token: { ...token2! },
      user: { id: sub },
      account: null,
    })
    expect(checkNewAfterSecondLogout).toBeNull()
  })

  it('POST /api/auth/backchannel-logout 写入毫秒级吊销时间戳而非固定布尔值 "1"，且不复活登出前旧会话', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    jwksState.publicKey = publicKey
    const sub = 'user-sub-bcl'
    const jwtCb = authConfig.callbacks!.jwt!

    const oldToken = await jwtCb({
      token: { sub },
      user: { id: sub },
      account: {
        provider: 'keycloak',
        type: 'oidc',
        providerAccountId: sub,
        access_token: '',
        id_token: 'id-before',
      },
      profile: { sub },
    })

    const logoutToken = await new SignJWT({
      sub,
      events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer('http://localhost:8080/realms/company-dev')
      .setAudience('user-portal')
      .setIssuedAt()
      .sign(privateKey)

    const res = await backchannelLogout(
      new Request('http://localhost:3000/api/auth/backchannel-logout', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ logout_token: logoutToken }),
      }),
    )
    expect(res.status).toBe(200)
    const raw = redisStore.map.get(subjectRevocationKey(sub))
    expect(raw).not.toBe('1')
    expect(Number(raw)).toBeGreaterThan(1_000_000_000_000)

    // 重登录后旧 token 仍被拒绝，新 token 正常放行
    const newToken = await jwtCb({
      token: { sub },
      user: { id: sub },
      account: {
        provider: 'keycloak',
        type: 'oidc',
        providerAccountId: sub,
        access_token: '',
        id_token: 'id-after',
      },
      profile: { sub },
    })
    expect(await jwtCb({ token: { ...oldToken! }, user: { id: sub }, account: null })).toBeNull()
    expect(await jwtCb({ token: { ...newToken! }, user: { id: sub }, account: null })).not.toBeNull()
  })

  it('isTokenRevoked 对缺签发时间、历史布尔值 "1" 与畸形吊销值均 fail-closed', () => {
    expect(isTokenRevoked(1_700_000_000_000, null)).toBe(false)
    expect(isTokenRevoked(undefined, '1700000000000')).toBe(true)
    expect(isTokenRevoked(1_700_000_000_000, '1700000000000')).toBe(true)
    expect(isTokenRevoked(1_700_000_000_001, '1700000000000')).toBe(false)
    expect(isTokenRevoked(1_700_000_000_000, '1', false)).toBe(true)
    expect(isTokenRevoked(1_700_000_000_000, '1', true)).toBe(false)
    expect(isTokenRevoked(1_700_000_000_000, 'corrupted')).toBe(true)
  })

  it('admin-policy loadGrants/requirePermission 拦截已禁用(disabled)管理员', async () => {
    const makeDb = (status: string) =>
      ({
        query: {
          portalUsers: {
            findFirst: vi.fn(async () => ({ id: 'u1', keycloakSub: 'admin-sub', status })),
          },
          adminUserRoles: {
            findMany: vi.fn(async () => [{ portalUserId: 'u1', adminRoleId: 'r1', scopeType: 'global', scopeId: '' }]),
          },
          adminRoles: {
            findMany: vi.fn(async () => [{ id: 'r1', code: 'platform_admin' }]),
          },
          adminRolePermissions: {
            findMany: vi.fn(async () => [{ adminRoleId: 'r1', adminPermissionId: 'p1' }]),
          },
          adminPermissions: {
            findMany: vi.fn(async () => [{ id: 'p1', code: 'user:read' }]),
          },
        },
      }) as never

    const disabledDb = makeDb('disabled')
    expect(await loadGrants(disabledDb, 'admin-sub')).toEqual([])
    await expect(requirePermission(disabledDb, 'admin-sub', 'user:read')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })

    const activeDb = makeDb('active')
    const grants = await loadGrants(activeDb, 'admin-sub')
    expect(grants).toHaveLength(1)
    await expect(requirePermission(activeDb, 'admin-sub', 'user:read')).resolves.toBeUndefined()
  })

  it('user-service.disable 即使 Keycloak logoutUserSessions 失败，仍写入本地 Redis 吊销时间戳', async () => {
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379')
    const userRow = {
      id: 'u-disable-1',
      keycloakSub: 'sub-disable-1',
      keycloakUserId: 'kc-disable-1',
      email: 'disabled@example.com',
      status: 'active',
    }
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [userRow],
          }),
        }),
      }),
      query: {
        portalUsers: {
          findFirst: vi.fn(async () => userRow),
        },
      },
      transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          execute: async () => ({ rows: [] }),
          select: () => ({
            from: () => ({
              orderBy: () => ({
                limit: async () => [],
              }),
            }),
          }),
          update: () => ({
            set: () => ({
              where: () => ({
                returning: async () => [{ ...userRow, status: 'disabled' }],
              }),
            }),
          }),
          insert: () => ({
            values: () => ({
              returning: async () => [{ id: 'row-1' }],
            }),
          }),
        }),
    }
    const ctx = {
      db,
      keycloak: {
        setUserEnabled: vi.fn(async () => {}),
        logoutUserSessions: vi.fn(async () => {
          throw new Error('KC logout endpoint timeout')
        }),
      },
    } as unknown as ServiceContext

    const updated = await createUserService(ctx).disable('u-disable-1')
    expect(updated.status).toBe('disabled')
    const marker = redisStore.map.get(subjectRevocationKey('sub-disable-1'))
    expect(marker).toBeTruthy()
    expect(Number(marker)).toBeGreaterThan(0)
  })
})
