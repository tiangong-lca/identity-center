// lib/catalog/schema.ts
import { z } from 'zod'

/** 专用 Webhook 密钥环境变量名白名单(禁止任意指向 AUTH_SECRET/DATABASE_URL/KEYCLOAK_* 等系统密钥) */
export const WEBHOOK_SECRET_REF_RE = /^(?:WEBHOOK_SECRET_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_WEBHOOK_SECRET)$/

function isPrivateIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

function isMetadataHost(host: string): boolean {
  return host === 'metadata.google.internal' || host === 'metadata' || /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)
}

function extractIpv4FromMappedIpv6(host: string): string | null {
  const dotted = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
  if (dotted) return dotted[1]
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (!hex) return null
  const hi = parseInt(hex[1], 16)
  const lo = parseInt(hex[2], 16)
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

export function isPrivateOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '::' ||
    isMetadataHost(host) ||
    isPrivateIpv4(host)
  ) {
    return true
  }
  const mapped = extractIpv4FromMappedIpv6(host)
  if (mapped) return isPrivateIpv4(mapped) || isMetadataHost(mapped)
  // IPv6 ULA (fc00::/7) 与 link-local (fe80::/10)
  return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)
}

export function isSafeCatalogUrl(
  raw: string,
  opts?: { isProduction?: boolean; rejectPrivate?: boolean },
): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.username || u.password) return false
  const isProd = opts?.isProduction ?? (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production')
  const allowedProtocol = isProd ? u.protocol === 'https:' : u.protocol === 'https:' || u.protocol === 'http:'
  if (!allowedProtocol) return false
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const mapped = extractIpv4FromMappedIpv6(host)
  if (isMetadataHost(host) || (mapped && isMetadataHost(mapped))) return false
  if (opts?.rejectPrivate && isPrivateOrMetadataHost(host)) return false
  return true
}

/** 业务角色目录项(不含默认 member;经 webhook 交付,不建 KC client role) */
export const catalogRoleSchema = z.object({
  code: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9_-]+$/, 'role code 仅限小写字母/数字/下划线/连字符'),
  name: z.string().min(1).max(100),
  description: z.string().max(300).optional(),
})

export const catalogAppSchema = z.object({
  code: z
    .string()
    .min(2)
    .max(50)
    .regex(/^[a-z0-9-]+$/, 'app code 仅限小写字母/数字/连字符'),
  name: z.string().min(1).max(100),
  status: z.enum(['active', 'disabled']).default('active'),
  keycloak: z.object({
    clientId: z.string().min(1),
    accessRole: z.string().min(1),
  }),
  webhook: z
    .object({
      url: z
        .string()
        .min(1)
        .refine(
          (v) =>
            isSafeCatalogUrl(v, {
              rejectPrivate: typeof process !== 'undefined' && process.env?.NODE_ENV === 'production',
            }),
          'webhook.url 必须是合法的 URL(生产环境须为非内网 https 地址)',
        ),
      secretRef: z
        .string()
        .regex(
          WEBHOOK_SECRET_REF_RE,
          'secretRef 必须是专用 Webhook 环境变量名(WEBHOOK_SECRET_* 或 *_WEBHOOK_SECRET)',
        ),
    })
    .optional(),
  loginUrl: z
    .string()
    .refine((v) => isSafeCatalogUrl(v), 'loginUrl 必须是合法的 URL(生产环境须为 https)')
    .optional(),
  adminUrl: z
    .string()
    .refine((v) => isSafeCatalogUrl(v), 'adminUrl 必须是合法的 URL(生产环境须为 https)')
    .optional(),
  roles: z.array(catalogRoleSchema).default([]),
})

export const catalogDocSchema = z
  .object({
    version: z.literal(1),
    applications: z.array(catalogAppSchema),
  })
  .superRefine((doc, ctx) => {
    const appCodes = new Set<string>()
    doc.applications.forEach((app, i) => {
      if (appCodes.has(app.code)) {
        ctx.addIssue({ code: 'custom', message: `重复应用 code: ${app.code}`, path: ['applications', i, 'code'] })
      }
      appCodes.add(app.code)
      const roleCodes = new Set<string>()
      app.roles.forEach((role, j) => {
        if (roleCodes.has(role.code)) {
          ctx.addIssue({ code: 'custom', message: `应用 ${app.code} 内重复角色 code: ${role.code}`, path: ['applications', i, 'roles', j, 'code'] })
        }
        roleCodes.add(role.code)
      })
    })
  })

export type CatalogRole = z.infer<typeof catalogRoleSchema>
export type CatalogApp = z.infer<typeof catalogAppSchema>
export type CatalogDoc = z.infer<typeof catalogDocSchema>

/** JSON Schema(喂前端 Monaco 做结构级校验/补全;唯一性等 superRefine 不在内,由服务端 apply 兜底) */
export const catalogJsonSchema = z.toJSONSchema(catalogDocSchema)
