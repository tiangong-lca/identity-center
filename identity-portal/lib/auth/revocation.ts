import type Redis from 'ioredis'

/** 吊销标记 TTL:30 天,与 NextAuth 默认 JWT maxAge 对齐 */
export const REVOCATION_TTL_SECONDS = 2592000

export function subjectRevocationKey(sub: string): string {
  return `oidc:revoked:${sub}`
}

export function parseRevokedAtMs(raw: string | null): number | null {
  if (raw === null) return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * 校验 JWT 是否已被按 subject 吊销。
 * - 无吊销标记 → 未吊销
 * - 历史布尔标记 "1" → 拒绝一切未携带显式 issuedAt 的旧 token
 * - 毫秒时间戳 → 签发时间 <= revokedAtMs 或缺少签发时间一律拒绝(fail-closed)
 */
export function isTokenRevoked(
  tokenIssuedAtMs: number | undefined,
  revokedRaw: string | null,
  hasExplicitIssuedAt = true,
): boolean {
  if (revokedRaw === null) return false
  if (revokedRaw === '1') {
    return !hasExplicitIssuedAt || tokenIssuedAtMs === undefined || !Number.isFinite(tokenIssuedAtMs)
  }
  const revokedAtMs = parseRevokedAtMs(revokedRaw)
  if (revokedAtMs === null) return true
  if (tokenIssuedAtMs === undefined || !Number.isFinite(tokenIssuedAtMs)) return true
  return tokenIssuedAtMs <= revokedAtMs
}

/** 写入单调递增的毫秒吊销时间戳(不依赖删除键;保证同一毫秒内重复吊销也能覆盖新签发会话) */
export async function recordSubjectRevocation(
  redis: Pick<Redis, 'get' | 'set'>,
  sub: string,
  nowMs = Date.now(),
): Promise<number> {
  const key = subjectRevocationKey(sub)
  const prev = parseRevokedAtMs(await redis.get(key))
  const revokedAtMs = prev !== null ? Math.max(nowMs, prev + 1) : nowMs
  await redis.set(key, String(revokedAtMs), 'EX', REVOCATION_TTL_SECONDS)
  return revokedAtMs
}

/**
 * 新登录时计算 JWT 签发毫秒时间戳:绝不删除 oidc:revoked:{sub},
 * 而是保证新会话 issuedAt 严格大于已有 revokedAt,使登出前签发的旧 Cookie 永久失效。
 */
export async function resolveNewTokenIssuedAtMs(
  redis: Pick<Redis, 'get'>,
  sub: string,
  nowMs = Date.now(),
): Promise<number> {
  const prev = parseRevokedAtMs(await redis.get(subjectRevocationKey(sub)))
  return prev !== null ? Math.max(nowMs, prev + 1) : nowMs
}
