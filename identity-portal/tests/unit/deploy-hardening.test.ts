import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

const portalRoot = path.resolve(__dirname, '../..')
const composeProdPath = path.join(portalRoot, 'deploy/docker/docker-compose.prod.yml')
const dockerfilePath = path.join(portalRoot, 'deploy/docker/Dockerfile')
const initScriptPath = path.join(portalRoot, 'deploy/docker/postgres-init/01-init-databases.sh')

describe('Item #5: 生产 Compose 构建目标与 PostgreSQL 初始化口令 fail-closed', () => {
  it('docker-compose.prod.yml 显式指定 portal.build.target=runner(匹配 Dockerfile)且 worker 使用非 root 用户', () => {
    const compose = load(fs.readFileSync(composeProdPath, 'utf8')) as {
      services: {
        portal: { build?: { target?: string; dockerfile?: string } }
        worker: { build?: { target?: string }; user?: string }
      }
    }
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8')
    const stages = [...dockerfile.matchAll(/^FROM\s+.+\s+AS\s+([a-z0-9_-]+)/gim)].map((m) => m[1])

    expect(stages).toContain('runner')
    expect(stages.at(-1)).toBe('worker') // 证实未指定 target 时会落到 worker 阶段
    expect(compose.services.portal.build?.target).toBe('runner')
    expect(compose.services.worker.build?.target).toBe('worker')
    expect(compose.services.worker.user).toBe('node')
  })

  it('01-init-databases.sh 不含硬编码弱口令，且缺少必需密码环境变量时 fail-closed', () => {
    const script = fs.readFileSync(initScriptPath, 'utf8')
    expect(script).not.toMatch(/PASSWORD\s+'identity'/i)
    expect(script).not.toMatch(/PASSWORD\s+'keycloak'/i)
    expect(script).toContain('APP_DB_PASSWORD:?')
    expect(script).toContain('KC_DB_PASSWORD:?')

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-db-test-'))
    const argsLog = path.join(tmpDir, 'psql-args.txt')
    const stdinLog = path.join(tmpDir, 'psql-stdin.txt')
    const fakeBin = path.join(tmpDir, 'bin')
    fs.mkdirSync(fakeBin)
    fs.writeFileSync(
      path.join(fakeBin, 'psql'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsLog}"\ncat > "${stdinLog}"\n`,
      { mode: 0o755 },
    )
    const run = (env: Record<string, string>) =>
      execFileSync('bash', [initScriptPath], {
        env: { PATH: `${fakeBin}:/usr/bin:/bin`, NODE_ENV: 'test', ...env },
        encoding: 'utf8',
        stdio: 'pipe',
      })

    try {
      // 缺少 APP_DB_PASSWORD → 非零退出且不调用 psql
      expect(() => run({ POSTGRES_USER: 'postgres', KC_DB_PASSWORD: 'kc-strong-password' })).toThrow()
      expect(fs.existsSync(argsLog)).toBe(false)

      // 缺少 KC_DB_PASSWORD → 非零退出且不调用 psql
      expect(() => run({ POSTGRES_USER: 'postgres', APP_DB_PASSWORD: 'app-strong-password' })).toThrow()
      expect(fs.existsSync(argsLog)).toBe(false)

      // 空字符串口令同样拒绝
      expect(() =>
        run({ POSTGRES_USER: 'postgres', APP_DB_PASSWORD: '', KC_DB_PASSWORD: 'kc-strong-password' }),
      ).toThrow()
      expect(fs.existsSync(argsLog)).toBe(false)

      // 完整提供口令(含单引号特殊字符)→ 成功并经 psql -v 变量安全传参
      run({
        POSTGRES_USER: 'postgres',
        APP_DB_PASSWORD: "app'strong!2026",
        KC_DB_PASSWORD: "kc'strong!2026",
      })
      const passedArgs = fs.readFileSync(argsLog, 'utf8')
      const passedSql = fs.readFileSync(stdinLog, 'utf8')
      expect(passedArgs).toContain("app_db_password=app'strong!2026")
      expect(passedArgs).toContain("kc_db_password=kc'strong!2026")
      expect(passedSql).toContain("format('CREATE USER identity WITH PASSWORD %L', :'app_db_password')")
      expect(passedSql).toContain("format('CREATE USER keycloak WITH PASSWORD %L', :'kc_db_password')")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
