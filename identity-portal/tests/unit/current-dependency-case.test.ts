import { expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'
import { currentCase, foundationCase, authCase, currentCohort, currentProfiles, currentProfile, currentChangedPathPolicy, currentSourceInputs, assertCurrentArchive, assertCurrentVersions, currentMqCompose } from '../auth-compatibility/current-case.mjs'
import { qualificationCase } from '../auth-compatibility/qualification-case.mjs'
import { databaseCase } from '../auth-compatibility/database-case.mjs'
import { securityInputsForCase } from '../auth-compatibility/framework-patch.mjs'

const app = path.resolve(__dirname,'../..')
const root = path.resolve(app,'..')
const active = currentCohort()!
const retained = JSON.parse(fs.readFileSync(path.join(root,active.baselineFixture),'utf8'))
const legacyRetained = JSON.parse(fs.readFileSync(path.join(app,'tests/auth-compatibility/fixtures/manifest-database-case.json'),'utf8'))
const foundationLock = gunzipSync(Buffer.from(legacyRetained.lockGzipBase64,'base64'))
const baselineLock = gunzipSync(Buffer.from(retained.lockGzipBase64,'base64'))

it('keeps historical cases separate and binds one exact current baseline and independent cohort',()=>{
  expect(qualificationCase(currentCase)).toEqual({name:currentCase,baseline:active.baseline,currentRegression:true,revocationFormat:'cutoff-ms',behaviorCase:'react19.3-catalog-fixed'})
  expect(qualificationCase(databaseCase).baseline).toBe('68e1fafce35e7e931ee0e7c65b5c6e0b4ccf8e8b')
  expect(Object.keys(currentProfiles)).toEqual(['unchanged','auth','queue'])
  expect(Object.values(currentProfiles).map(profile=>profile.lock)).not.toContain('7a5b24a1c858834b92de6bfc332f8f66a8ed12b0033c053d0173acedddda0f41')
  expect(Object.values(currentProfiles).map(profile=>profile.lock)).not.toContain('ecea350f7c8ce5a9c68a508eb4425ffaa38f92c85c9dbf656479bbee2047f088')
  expect(currentProfile(legacyRetained.manifest,foundationLock,foundationCase).name).toBe('unchanged')
  expect(()=>currentProfile(legacyRetained.manifest+' ',foundationLock,foundationCase)).toThrow('Unreviewed current dependency cohort')
  expect(()=>currentProfile(legacyRetained.manifest,Buffer.concat([foundationLock,Buffer.from(' ')]),foundationCase)).toThrow()
  const current = currentSourceInputs(root,null)
  expect(Object.keys(current.candidateHashes).length).toBeGreaterThan(7)
  expect(()=>assertCurrentArchive(app,'candidate',current)).not.toThrow()
  expect(()=>assertCurrentArchive(app,'candidate',{...current,candidateHashes:{...current.candidateHashes,'identity-portal/package.json':'0'.repeat(64)}})).toThrow('archive source mismatch')
  const historical = securityInputsForCase(databaseCase,fs.readFileSync(path.join(app,'tests/auth-compatibility/security-inputs.json')))
  expect(current.baselineHashes).toEqual({...historical.candidateHashes,'identity-portal/package.json':active.baselineManifest,'identity-portal/pnpm-lock.yaml':active.baselineLock})
  expect(()=>currentProfile(legacyRetained.manifest,foundationLock)).toThrow('Unreviewed current dependency cohort')
  expect(currentProfile(retained.manifest,baselineLock,authCase).name).toBe('auth')
  expect(()=>currentProfile(retained.manifest,baselineLock)).toThrow('Unreviewed current dependency cohort')
  const rollback=fs.readFileSync(path.join(app,'package.json'),'utf8').replace('^6.2.19','^6.2.12')
  expect(()=>currentProfile(rollback,fs.readFileSync(path.join(app,'pnpm-lock.yaml')))).toThrow('Unreviewed current dependency cohort')
})

it('rejects unknown or renamed product inputs, mixed profiles and wrong installed auth/MQ versions',()=>{
  for (const file of ['--library-css','identity-portal/lib/auth/session.ts','identity-portal/lib/mq/rabbitmq-adapter.ts','identity-portal/deploy/docker/Dockerfile','new-config.json']) expect(()=>currentChangedPathPolicy(file)).toThrow('Unreviewed current dependency path')
  expect(currentChangedPathPolicy('identity-portal/tests/auth-compatibility/new-control.mjs')).toBe('qualification-support')
  expect(currentChangedPathPolicy('identity-portal/tests/unit/security-behavior.test.ts')).toBe('qualification-support')
  expect(()=>currentChangedPathPolicy('identity-portal/tests/unit/security-behavior-extra.test.ts')).toThrow()
  for (const profile of Object.values(currentProfiles)) {
    const versions = {next:'16.4.6',react:'19.3.1','react-dom':'19.3.1','@types/react':'19.3.0','@types/react-dom':'19.3.0',...profile.versions}
    expect(()=>assertCurrentVersions(versions,profile)).not.toThrow()
    for (const key of Object.keys(versions)) expect(()=>assertCurrentVersions({...versions,[key]:'0.0.0'},profile)).toThrow()
  }
})

it('adds RabbitMQ only with an immutable image, synthetic credentials and a separate loopback port',()=>{
  const c={project:'identity34-candidate-'+'a'.repeat(20),mqOrigin:'http://localhost:42005',mqPassword:'b'.repeat(43),portalOrigin:'http://localhost:42001',keycloakOrigin:'http://localhost:42002',redisOrigin:'http://localhost:42003',postgresOrigin:'http://localhost:42004'}
  const mq=currentMqCompose(c,{rabbitmq:'rabbitmq:4-management@sha256:'+'c'.repeat(64)})
  expect(mq.service.ports).toEqual(['127.0.0.1:42005:5672'])
  expect(mq.service.volumes).toEqual(['rabbitmq-data:/var/lib/rabbitmq'])
  expect(mq.volume.labels['org.tiangong.identity-proof']).toBe(c.project)
  expect(()=>currentMqCompose(c,{rabbitmq:'rabbitmq:4-management'})).toThrow()
  expect(()=>currentMqCompose({...c,mqOrigin:c.portalOrigin},{rabbitmq:'rabbitmq:4-management@sha256:'+'c'.repeat(64)})).toThrow()
  expect(()=>currentMqCompose({...c,mqOrigin:'http://public.example:42005'},{rabbitmq:'rabbitmq:4-management@sha256:'+'c'.repeat(64)})).toThrow()
})

it('admits source before image builds, requires real MQ in both variants and keeps full UI/auth negatives',()=>{
  const workflow=fs.readFileSync(path.join(root,'.github/workflows/auth-compatibility.yml'),'utf8')
  expect(workflow.indexOf('run.mjs --validate-sources')).toBeLessThan(workflow.indexOf('Build and inspect isolated'))
  expect(workflow).toContain(`AUTH_PROOF_CASE: ${currentCase}`)
  expect(workflow).toContain('actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0')
  expect(workflow).not.toMatch(/secrets\.|pull_request_target|contents: write/)
  const runner=fs.readFileSync(path.join(app,'tests/auth-compatibility/run.mjs'),'utf8')
  for (const required of ['tests/integration/mq-adapter.test.ts','actual-mq-adapter','assertFixedReactUiReceipts(baseline, candidate)','route-controls','actual-redis-outage','assertHostedContext(process.env, process.platform, head)']) expect(runner).toContain(required)
  const program=execFileSync(process.execPath,['--input-type=module','-e',`import{assertHostedContext}from${JSON.stringify(new URL('../auth-compatibility/contract.mjs',import.meta.url).href)};try{assertHostedContext({},'darwin','a'.repeat(40));process.exit(9)}catch{console.log('denied')}`],{encoding:'utf8'})
  expect(program.trim()).toBe('denied')
})


it('executes the actual source fence against a real Git graph, exposing renames and stale heads',()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'identity-current-source-'))
  const git=(...args:string[])=>execFileSync('git',args,{cwd:temporary,encoding:'utf8',stdio:'pipe'}).trim()
  try {
    const inputs=securityInputsForCase(databaseCase,fs.readFileSync(path.join(app,'tests/auth-compatibility/security-inputs.json'))).candidateHashes
    for (const file of Object.keys(inputs)) {
      const target=path.join(temporary,file);fs.mkdirSync(path.dirname(target),{recursive:true})
      fs.writeFileSync(target,file.endsWith('/package.json')?retained.manifest:file.endsWith('/pnpm-lock.yaml')?baselineLock:fs.readFileSync(path.join(root,file)))
    }
    const contract=path.join(temporary,'identity-portal/tests/auth-compatibility/security-inputs.json');fs.mkdirSync(path.dirname(contract),{recursive:true});fs.copyFileSync(path.join(app,'tests/auth-compatibility/security-inputs.json'),contract)
    git('init','--quiet');git('config','user.name','Source fence test');git('config','user.email','ci@example.invalid');git('config','core.hooksPath','/dev/null')
    git('add','.');git('commit','--quiet','-m','owned baseline');const mappedBaseline=git('rev-parse','HEAD')
    fs.writeFileSync(path.join(temporary,'identity-portal/package.json'),fs.readFileSync(path.join(app,'package.json')))
    fs.writeFileSync(path.join(temporary,'identity-portal/pnpm-lock.yaml'),fs.readFileSync(path.join(app,'pnpm-lock.yaml')))
    if (active.registry) {const file=path.join(temporary,active.registry.path);fs.mkdirSync(path.dirname(file),{recursive:true});fs.copyFileSync(path.join(root,active.registry.path),file)}
    const support='identity-portal/tests/auth-compatibility/new-control.mjs'
    fs.mkdirSync(path.dirname(path.join(temporary,support)),{recursive:true});fs.writeFileSync(path.join(temporary,support),'export const control = true')
    git('add','.');git('commit','--quiet','-m','support');let head=git('rev-parse','HEAD')
    // Map only the immutable baseline identity to this owned Git graph. Diff,
    // ancestry, source bytes and rename handling remain actual Git operations.
    const execute=(command:string,args:string[],options:object)=>{
      expect(command).toBe('git')
      const result=execFileSync(command,args.map(value=>value.replace(active.baseline,mappedBaseline)),options)
      return args[0]==='merge-base'?String(result).replace(mappedBaseline,active.baseline):result
    }
    const hash=(value:Buffer)=>createHash('sha256').update(value).digest('hex')
    const invoke=new Function('assert','execFileSync','currentCase','currentChangedPathPolicy','currentSourceInputs','hash','reviewBody',fs.readFileSync(path.join(app,'tests/auth-compatibility/current-case.mjs'),'utf8').split('export function assertCurrentSources')[1].split('export function assertCurrentArchive')[0].replace(/^/, 'function assertCurrentSources')+'; return assertCurrentSources')(assert,execute,currentCase,currentChangedPathPolicy,currentSourceInputs,hash,()=>{throw Error('No metadata fixture')})
    expect(invoke({cwd:temporary,head,requestedHead:head}).profile.name).toBe(active.name)
    expect(()=>invoke({cwd:temporary,head,requestedHead:'f'.repeat(40)})).toThrow('exact requested head')
    const deceptive=' identity-portal/tests/auth-compatibility/strange.mjs'
    fs.mkdirSync(path.dirname(path.join(temporary,deceptive)),{recursive:true});fs.writeFileSync(path.join(temporary,deceptive),'unreviewed')
    git('add','.');git('commit','--quiet','-m','leading whitespace path');head=git('rev-parse','HEAD')
    expect(()=>invoke({cwd:temporary,head,requestedHead:head})).toThrow('Unreviewed current dependency path')
    git('rm',deceptive);git('commit','--quiet','-m','remove deceptive path')
    fs.mkdirSync(path.join(temporary,'identity-portal/lib/auth'),{recursive:true});git('mv',support,'identity-portal/lib/auth/new-control.mjs');git('commit','--quiet','-m','rename into product');head=git('rev-parse','HEAD')
    expect(()=>invoke({cwd:temporary,head,requestedHead:head})).toThrow('Unreviewed current dependency path')
    git('checkout','--orphan','wrong-origin');git('add','.');git('commit','--quiet','-m','wrong origin');head=git('rev-parse','HEAD')
    expect(()=>invoke({cwd:temporary,head,requestedHead:head})).toThrow()
  } finally {fs.rmSync(temporary,{recursive:true,force:true})}
})

it('executes the actual final MQ receipt gate and rejects missing or unsuccessful variant evidence',()=>{
  const source=fs.readFileSync(path.join(app,'tests/auth-compatibility/run.mjs'),'utf8')
  const line=source.split('\n').find(value=>value.includes('Both variants require actual MQ regression'))!
  const gate=new Function('assert','currentRegression','baseline','candidate',line)
  const receipt={mq:{executed:true,passed:true,version:'2.0.1'},versions:{amqplib:'2.0.1'}}
  expect(()=>gate(assert,true,receipt,receipt)).not.toThrow()
  for (const mq of [undefined,{...receipt.mq,executed:false},{...receipt.mq,passed:false},{...receipt.mq,version:'2.4.3'}]) expect(()=>gate(assert,true,receipt,{...receipt,mq})).toThrow()
})
