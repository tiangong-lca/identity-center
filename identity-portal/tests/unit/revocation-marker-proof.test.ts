import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { assertRevocationMarker } from '../auth-compatibility/revocation-marker.mjs'
import { qualificationCase } from '../auth-compatibility/qualification-case.mjs'
import { currentCase } from '../auth-compatibility/current-case.mjs'
import { recordSubjectRevocation, isTokenRevoked, resolveNewTokenIssuedAtMs } from '../../lib/auth/revocation'

const now = 1797048137317
const modern = (raw: string | null, previousRaw: string | null = null, startedAtMs = now, completedAtMs = now + 10) => assertRevocationMarker({ format: 'cutoff-ms', raw, previousRaw, startedAtMs, completedAtMs })

it('validates the actual current product write, old-session denial and later-login ordering', async () => {
  let value: string | null = null
  const redis = { get: async () => value, set: async (_key: string, raw: string) => { value = raw; return 'OK' as const } }
  await recordSubjectRevocation(redis, 'owned-subject', now + 1)
  expect(modern(value)).toEqual({format:'cutoff-ms',fresh:true,monotonic:true,bounded:true})
  expect(isTokenRevoked(now - 1, value, true)).toBe(true)
  const nextIssuedAt = await resolveNewTokenIssuedAtMs(redis, 'owned-subject', now + 1)
  expect(nextIssuedAt).toBe(now + 2)
  expect(isTokenRevoked(nextIssuedAt, value, true)).toBe(false)
  const previous = value
  await recordSubjectRevocation(redis, 'owned-subject', now + 1)
  expect(value).toBe(String(now + 2))
  expect(() => modern(value, previous, now + 1, now + 1)).not.toThrow()
})

it('rejects missing, legacy, malformed, stale, future and non-advancing modern markers', () => {
  for (const raw of [null,'','1','0','01','1e12','NaN','-1','1.2',String(Number.MAX_SAFE_INTEGER+1),String(now-1),String(now+11)]) expect(()=>modern(raw),String(raw)).toThrow()
  expect(()=>modern(String(now+1),String(now+1))).toThrow()
  expect(()=>modern(String(now+1),'invalid')).toThrow()
  expect(()=>modern(String(now+1),null,now+2,now)).toThrow()
  expect(()=>assertRevocationMarker({format:'unknown',raw:'1',previousRaw:null,startedAtMs:now,completedAtMs:now})).toThrow()
})

it('keeps historical exact-marker assertions distinct from the current source case', () => {
  expect(qualificationCase(currentCase).revocationFormat).toBe('cutoff-ms')
  for (const name of ['auth-client','react19.3-catalog-fixed','security-audit','database-2026-11-19']) expect(qualificationCase(name).revocationFormat).toBeUndefined()
  const legacy = (raw: string | null) => assertRevocationMarker({format:'legacy-boolean',raw,previousRaw:null,startedAtMs:0,completedAtMs:0})
  expect(legacy('1')).toEqual({format:'legacy-boolean'})
  for (const raw of [null,'',String(now),'true']) expect(()=>legacy(raw)).toThrow()
})

it('uses the proof helper without removing callback, TTL, session and protected-route assertions', () => {
  const source=fs.readFileSync(path.resolve(__dirname,'../auth-compatibility/browser.proof.spec.ts'),'utf8')
  for (const value of ["expect(callback.ownedSubject).toBe(true)","expect(callback.tokenShape.algorithm).toBe('RS256')","expect(ttl).toBeGreaterThan(0)","expect(ttl).toBeLessThanOrEqual(2592000)","expect((await after.json())?.user).toBeUndefined()","expect(protectedResponse.status()).toBe(401)",'assertRevocationMarker({','previousRaw','revocationStartedAtMs']) expect(source).toContain(value)
  expect(source.indexOf('const revocationStartedAtMs')).toBeLessThan(source.indexOf('await admin.logoutUserSessions'))
})
