import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { load } from 'js-yaml'
import { assertRegistryDecision, assertScopedLockDelta } from '../auth-compatibility/scoped-cohort.mjs'
import { currentCohort, currentSourceInputs } from '../auth-compatibility/current-case.mjs'

const app=path.resolve(__dirname,'../..')
const cohort=currentCohort()!
const baseline=JSON.parse(fs.readFileSync(path.join(app,'tests/auth-compatibility/fixtures/scoped-cohort-baseline.json'),'utf8'))
type Lock = {packages: Record<string, unknown>; snapshots: Record<string, {dependencies: Record<string,string>}>; overrides: Record<string,string>; importers: Record<string,{dependencies: Record<string,{specifier:string;version:string}>}>}
const before=load(gunzipSync(Buffer.from(baseline.lockGzipBase64,'base64')).toString()) as Lock
const after=load(fs.readFileSync(path.join(app,'pnpm-lock.yaml'),'utf8')) as Lock
const registryBytes=fs.readFileSync(path.resolve(app,'..',cohort.registry!.path))
const decision=JSON.parse(registryBytes.toString())

it('binds registry eligibility and SRI to the exact reviewed source and cooldown cutoff',()=>{
  expect(createHash('sha256').update(registryBytes).digest('hex')).toBe(cohort.registry!.sha256)
  expect(baseline.source).toBe(cohort.baseline)
  const policy=load(fs.readFileSync(path.resolve(app,'../.github/dependabot.yml'),'utf8')) as {updates: Array<{'package-ecosystem':string;cooldown:{'default-days':number}}> }
  expect(policy.updates.find(entry=>entry['package-ecosystem']==='npm')!.cooldown['default-days']).toBe(decision.cooldownDays)
  expect(()=>assertRegistryDecision(decision,cohort.updates)).not.toThrow()
  expect(()=>currentSourceInputs(path.resolve(app,'..'),null)).not.toThrow()
  const fresh=structuredClone(decision);fresh.packages.jose.publishedAt='2026-12-08T12:27:44.909Z'
  expect(()=>assertRegistryDecision(fresh,cohort.updates)).toThrow('cooldown')
  const prerelease=structuredClone(decision);prerelease.packages.jose.version='6.2.19-beta.1'
  expect(()=>assertRegistryDecision(prerelease,{...cohort.updates,jose:'6.2.19-beta.1'})).toThrow('Stable')
  const expanded=structuredClone(decision);expanded.packages.jose.dependencies={unreviewed:'1.0.0'}
  expect(()=>assertRegistryDecision(expanded,cohort.updates)).toThrow('closure')
})

it('changes only the selected auth package records and the explicit Auth.js jose edge',()=>{
  const delta=assertScopedLockDelta(before,after,decision,cohort.edges)
  expect(delta.packages).toEqual(['@keycloak/keycloak-admin-client@26.8.1','@keycloak/keycloak-admin-client@26.8.2','jose@6.2.12','jose@6.2.19'])
  expect(delta.snapshots).toEqual(['@auth/core@0.41.3','@keycloak/keycloak-admin-client@26.8.1','@keycloak/keycloak-admin-client@26.8.2','jose@6.2.12','jose@6.2.19'])
  expect(delta.unchangedPackages).toBe(955)
  expect(delta.unchangedSnapshots).toBe(955)
})

it('rejects unrelated resolver churn, omitted edges, changed install policy and cross-cohort updates',()=>{
  for (const mutate of [
    (value:Lock)=>{value.packages['rolldown@1.2.19']={resolution:{integrity:'unreviewed'}}},
    (value:Lock)=>{value.snapshots['@auth/core@0.41.3'].dependencies.jose='6.2.12'},
    (value:Lock)=>{value.overrides['monaco-editor@0.55.1>dompurify']='3.0.0'},
    (value:Lock)=>{value.importers['.'].dependencies.amqplib={specifier:'^2.4.3',version:'2.4.3'}},
  ]) {
    const changed=structuredClone(after);mutate(changed)
    expect(()=>assertScopedLockDelta(before,changed,decision,cohort.edges)).toThrow('resolver churn')
  }
})
