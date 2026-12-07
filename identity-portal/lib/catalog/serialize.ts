// lib/catalog/serialize.ts
import { dump, load } from 'js-yaml'
import { catalogDocSchema, type CatalogApp, type CatalogDoc } from './schema'

const ENV_WHOLE = /^\$\{([A-Z][A-Z0-9_]*)\}$/
const ENV_PLACEHOLDER = /\$\{([^}]+)\}/g
const ALLOWED_CATALOG_ENV_RE = /^(?:[A-Z][A-Z0-9_]*_(?:LOGIN|ADMIN|WEBHOOK)_URL|(?:APP|CATALOG)_[A-Z0-9_]*_URL)$/
const FORBIDDEN_ENV_PREFIX_RE =
  /^(?:DATABASE|PG|POSTGRES|KINGBASE|REDIS|RABBITMQ|AMQP|KEYCLOAK|KC|AUTH|NEXTAUTH|PII|CAPTCHA|SEED|AWS|GITHUB|SMTP|MAIL)_/
const FORBIDDEN_ENV_TERM_RE = /(?:SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE_KEY|API_KEY|CREDENTIAL)/

/** 仅允许业务应用目录 URL 类环境变量展开,显式排除平台基础设施与密钥变量 */
export function isAllowedCatalogEnvVar(name: string): boolean {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return false
  if (FORBIDDEN_ENV_PREFIX_RE.test(name) || FORBIDDEN_ENV_TERM_RE.test(name)) return false
  return ALLOWED_CATALOG_ENV_RE.test(name)
}

export type ParseCatalogOptions = {
  /** 是否允许展开 ${ENV} 占位符(仅 CLI/种子脚本可开启;Web 控制台 apply 必须关闭) */
  allowEnvInterpolation?: boolean
}

/** 整值即 ${NAME} 且未定义 → undefined(可选字段落空);否则内联替换,未定义按空串 */
function interpolate(value: unknown, env: NodeJS.ProcessEnv, allowEnvInterpolation: boolean): unknown {
  if (typeof value !== 'string') return value
  if (!allowEnvInterpolation) {
    if (ENV_PLACEHOLDER.test(value)) {
      ENV_PLACEHOLDER.lastIndex = 0
      throw new Error('禁止在控制台目录配置中使用环境变量占位符')
    }
    ENV_PLACEHOLDER.lastIndex = 0
    return value
  }
  const whole = value.match(ENV_WHOLE)
  if (whole) {
    if (!isAllowedCatalogEnvVar(whole[1])) {
      throw new Error(`不允许在目录 YAML 中展开环境变量 ${whole[1]}`)
    }
    return env[whole[1]]
  }
  return value.replace(ENV_PLACEHOLDER, (_, name: string) => {
    if (!isAllowedCatalogEnvVar(name)) {
      throw new Error(`不允许在目录 YAML 中展开环境变量 ${name}`)
    }
    return env[name] ?? ''
  })
}

function interpolateApp(
  app: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  allowEnvInterpolation: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...app }
  if ('loginUrl' in out) {
    const v = interpolate(out.loginUrl, env, allowEnvInterpolation)
    if (v === undefined) delete out.loginUrl
    else out.loginUrl = v
  }
  if ('adminUrl' in out) {
    const v = interpolate(out.adminUrl, env, allowEnvInterpolation)
    if (v === undefined) delete out.adminUrl
    else out.adminUrl = v
  }
  if (out.webhook && typeof out.webhook === 'object') {
    const w = { ...(out.webhook as Record<string, unknown>) }
    const url = interpolate(w.url, env, allowEnvInterpolation)
    if (url === undefined) delete out.webhook // url 缺失 → 整个 webhook 省略(secretRef 不单独插值)
    else out.webhook = { ...w, url }
  }
  return out
}

/** 解析 YAML 文本 → 白名单 ${ENV} 插值(可选) → zod 校验 → CatalogDoc */
export function parseCatalogYaml(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  options: ParseCatalogOptions = {},
): CatalogDoc {
  const allowEnvInterpolation = options.allowEnvInterpolation ?? true
  const raw = load(text)
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('catalog YAML 为空或非对象')
  }
  const doc = raw as Record<string, unknown>
  const apps = Array.isArray(doc.applications) ? doc.applications : []
  return catalogDocSchema.parse({
    ...doc,
    applications: apps.map((a) => interpolateApp(a as Record<string, unknown>, env, allowEnvInterpolation)),
  })
}

type AppRow = {
  id: string
  code: string
  name: string
  status: string
  keycloakClientId: string
  accessClientRole: string
  webhookUrl: string | null
  webhookSecretRef: string | null
  loginUrl: string | null
  adminUrl: string | null
}
type RoleRow = {
  id: string
  applicationId: string
  code: string
  name: string
  description: string | null
  status: string
}

/** DB 行 → CatalogApp[](排除 pending_deactivate 和 deactivated 的应用与角色;这些是待停用/已停用墓碑,不进可编辑 YAML) */
export function toCatalogApps(appRows: AppRow[], roleRows: RoleRow[]): CatalogApp[] {
  return appRows
    .filter((a) => a.status !== 'pending_deactivate' && a.status !== 'deactivated')
    .map((a) => ({
      code: a.code,
      name: a.name,
      status: (a.status === 'disabled' ? 'disabled' : 'active') as 'active' | 'disabled',
      keycloak: { clientId: a.keycloakClientId, accessRole: a.accessClientRole },
      webhook:
        a.webhookUrl && a.webhookSecretRef
          ? { url: a.webhookUrl, secretRef: a.webhookSecretRef }
          : undefined,
      loginUrl: a.loginUrl ?? undefined,
      adminUrl: a.adminUrl ?? undefined,
      roles: roleRows
        .filter((r) => r.applicationId === a.id && r.status !== 'pending_deactivate' && r.status !== 'deactivated')
        .map((r) => ({ code: r.code, name: r.name, description: r.description ?? undefined })),
    }))
}

/** CatalogApp[] → YAML 文本(secretRef 原样;url 输出已解析值,不反解 ${ENV}) */
export function renderCatalogYaml(apps: CatalogApp[]): string {
  const doc: CatalogDoc = { version: 1, applications: apps }
  return dump(doc, { lineWidth: 100, noRefs: true, sortKeys: false })
}
