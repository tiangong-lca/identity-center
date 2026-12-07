import { getAuditContext } from '@/lib/audit/context'

export type AuditActorMetadata = {
  actorKeycloakSub: string
  actorEmail: string | undefined
  ip: string | undefined
  userAgent: string | undefined
  requestId: string | undefined
  traceId: string | undefined
  operationId: string | undefined
}

/** 从当前请求的 AuditContext 提取统一审计主体与请求元数据（无上下文时回落 system） */
export function actorOf(): AuditActorMetadata {
  const ctx = getAuditContext()
  const actor = ctx?.actor
  return {
    actorKeycloakSub: actor?.keycloakSub ?? 'system',
    actorEmail: actor?.email,
    ip: actor?.ip,
    userAgent: actor?.userAgent,
    requestId: ctx?.requestId,
    traceId: ctx?.traceId,
    operationId: ctx?.operationId,
  }
}
