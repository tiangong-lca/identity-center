import type { NextAuthConfig } from 'next-auth'
import Keycloak from 'next-auth/providers/keycloak'
import { terminateKeycloakSession } from './end-session'
import {
  isTokenRevoked,
  resolveNewTokenIssuedAtMs,
  subjectRevocationKey,
} from './revocation'
import { getRedis } from '@/lib/rate-limit/redis'

const BASE_URL = process.env.KEYCLOAK_BASE_URL ?? 'http://localhost:8080'
const REALM = process.env.KEYCLOAK_REALM ?? 'company-dev'

export const ADMIN_CONSOLE_ROLE = 'admin_console_access'

/** 从 Keycloak access token 中解析 realm roles(不校验签名——token 来自受信 token endpoint 直连响应) */
function parseRealmRoles(accessToken?: string): string[] {
  if (!accessToken) return []
  try {
    const [, payload] = accessToken.split('.')
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as {
      realm_access?: { roles?: string[] }
    }
    return claims.realm_access?.roles ?? []
  } catch {
    return []
  }
}

export const authConfig: NextAuthConfig = {
  trustHost: true,
  providers: [
    Keycloak({
      issuer: `${BASE_URL}/realms/${REALM}`,
      clientId: process.env.KEYCLOAK_CLIENT_ID ?? 'user-portal',
      clientSecret: process.env.KEYCLOAK_CLIENT_SECRET,
      authorization: { params: { scope: 'openid email profile' } },
    }),
  ],
  session: { strategy: 'jwt' },
  pages: { signIn: '/login' },
  events: {
    /** 登出第二层:终止 Keycloak SSO 会话,避免下次登录免密直入 */
    async signOut(message) {
      const idToken = 'token' in message ? message.token?.idToken : undefined
      await terminateKeycloakSession(idToken)
    },
  },
  callbacks: {
    async jwt({ token, account, profile }) {
      if (account) {
        token.keycloakSub = (profile?.sub as string) ?? token.sub
        token.roles = parseRealmRoles(account.access_token)
        token.idToken = account.id_token
        // 新登录:保留历史吊销时间戳不删除,仅赋予晚于 revokedAt 的 issuedAt,确保登出前签发的旧 Cookie 永久作废
        const sub = token.keycloakSub
        token.issuedAt = sub ? await resolveNewTokenIssuedAtMs(getRedis(), sub) : Date.now()
        return token
      }
      // 会话轮询:比对 token 签发时间与 Redis 吊销时间戳(SID-only 范围仍由 #35 单独跟踪)
      const keycloakSub = token.keycloakSub
      if (keycloakSub) {
        const revokedRaw = await getRedis().get(subjectRevocationKey(keycloakSub))
        const hasExplicitIssuedAt = typeof token.issuedAt === 'number'
        const issuedAtMs = hasExplicitIssuedAt
          ? token.issuedAt
          : typeof token.iat === 'number'
            ? token.iat * 1000
            : undefined
        if (isTokenRevoked(issuedAtMs, revokedRaw, hasExplicitIssuedAt)) {
          return null
        }
      }
      return token
    },
    session({ session, token }) {
      session.user.keycloakSub = token.keycloakSub ?? token.sub ?? ''
      session.user.roles = token.roles ?? []
      session.user.isAdmin = (token.roles ?? []).includes(ADMIN_CONSOLE_ROLE)
      return session
    },
  },
}
