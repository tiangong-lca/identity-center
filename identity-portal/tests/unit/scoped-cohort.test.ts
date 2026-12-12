import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { load } from 'js-yaml'
import { assertRegistryDecision, assertScopedLockDelta } from '../auth-compatibility/scoped-cohort.mjs'
import { currentCohort, authCase, currentSourceInputs } from '../auth-compatibility/current-case.mjs'

const app=path.resolve(__dirname,'../..')
const cohort=currentCohort()!
const baseline=JSON.parse(fs.readFileSync(path.resolve(app,'..',cohort.baselineFixture),'utf8'))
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
  const name=Object.keys(decision.packages)[0]
  const fresh=structuredClone(decision);fresh.packages[name].publishedAt='2026-12-11T08:29:38.923Z'
  expect(()=>assertRegistryDecision(fresh,cohort.updates)).toThrow('cooldown')
  const prerelease=structuredClone(decision);prerelease.packages[name].version='2.4.3-beta.1'
  expect(()=>assertRegistryDecision(prerelease,{...cohort.updates,[name]:'2.4.3-beta.1'})).toThrow('Stable')
  const expanded=structuredClone(decision);expanded.packages[name].dependencies={unreviewed:'1.0.0'}
  expect(()=>assertRegistryDecision(expanded,cohort.updates)).toThrow('closure')
})

it('changes only MQ records while preserving and independently rechecking the auth cohort',()=>{
  const delta=assertScopedLockDelta(before,after,decision,cohort.edges)
  expect(delta.packages).toEqual(['amqplib@2.0.1','amqplib@2.4.3'])
  expect(delta.snapshots).toEqual(['amqplib@2.0.1','amqplib@2.4.3'])
  expect(delta.unchangedPackages).toBe(956)
  expect(delta.unchangedSnapshots).toBe(957)
  const auth=currentCohort(authCase)!
  const prior=JSON.parse(fs.readFileSync(path.resolve(app,'..',auth.baselineFixture),'utf8'))
  const authBefore=load(gunzipSync(Buffer.from(prior.lockGzipBase64,'base64')).toString())
  const authDecision=JSON.parse(fs.readFileSync(path.resolve(app,'..',auth.registry!.path),'utf8'))
  const retained=assertScopedLockDelta(authBefore,before,authDecision,auth.edges)
  expect(retained.packages).toEqual(['@keycloak/keycloak-admin-client@26.8.1','@keycloak/keycloak-admin-client@26.8.2','jose@6.2.12','jose@6.2.19'])
  expect(retained.snapshots).toEqual(['@auth/core@0.41.3','@keycloak/keycloak-admin-client@26.8.1','@keycloak/keycloak-admin-client@26.8.2','jose@6.2.12','jose@6.2.19'])
  expect(retained.unchangedPackages).toBe(955)
  expect(retained.unchangedSnapshots).toBe(955)
  expect(after.importers['.'].dependencies.jose).toEqual(before.importers['.'].dependencies.jose)
  expect(after.importers['.'].dependencies['@keycloak/keycloak-admin-client']).toEqual(before.importers['.'].dependencies['@keycloak/keycloak-admin-client'])
})

it('rejects unrelated resolver churn, omitted edges, changed install policy and cross-cohort updates',()=>{
  for (const mutate of [
    (value:Lock)=>{value.packages['rolldown@1.2.19']={resolution:{integrity:'unreviewed'}}},
    (value:Lock)=>{value.snapshots['@auth/core@0.41.3'].dependencies.jose='6.2.12'},
    (value:Lock)=>{value.overrides['monaco-editor@0.55.1>dompurify']='3.0.0'},
    (value:Lock)=>{value.importers['.'].dependencies['@keycloak/keycloak-admin-client']={specifier:'^26.8.1',version:'26.8.1'}},
  ]) {
    const changed=structuredClone(after);mutate(changed)
    expect(()=>assertScopedLockDelta(before,changed,decision,cohort.edges)).toThrow('resolver churn')
  }
})
