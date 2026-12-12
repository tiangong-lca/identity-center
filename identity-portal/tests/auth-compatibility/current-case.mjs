import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { databaseCase, databaseSource } from './database-case.mjs'
import { securityInputsForCase } from './framework-patch.mjs'

export const currentCase = 'current-dependencies-2026-12-12'
export const currentBaseline = '0db1b36f3986a9310b9930a5f5bd568149c905fe'
export const currentProfiles = Object.freeze({
  unchanged: { manifest: databaseSource.manifest, lock: databaseSource.lock, versions: { jose: '6.2.12', '@keycloak/keycloak-admin-client': '26.8.1', amqplib: '2.0.1' } },
  auth59: { manifest: '94ecd3f74a6185b9fc4aad68f9b461f812f683ad8583c32292f05af46f1f2c91', lock: '7a5b24a1c858834b92de6bfc332f8f66a8ed12b0033c053d0173acedddda0f41', versions: { jose: '6.2.19', '@keycloak/keycloak-admin-client': '26.8.2', amqplib: '2.0.1' } },
  queues60: { manifest: 'ae954f35de2ab17437f91605d700c1fdfa751cac931ff7b15b351733e6d16ec5', lock: 'ecea350f7c8ce5a9c68a508eb4425ffaa38f92c85c9dbf656479bbee2047f088', versions: { jose: '6.2.12', '@keycloak/keycloak-admin-client': '26.8.1', amqplib: '2.4.3' } },
})
const hash = value => createHash('sha256').update(value).digest('hex')
export function currentProfile(manifest, lock) {
  const selected = Object.entries(currentProfiles).find(([, value]) => value.manifest === hash(manifest) && value.lock === hash(lock))
  assert.ok(selected, 'Unreviewed current dependency cohort: manifest and lock must match one exact independent proposal')
  return { name: selected[0], ...selected[1] }
}
const metadata = new Set(['AGENTS.md','GOAL.md','.docpact/config.yaml','docs/README.md','docs/design/README.md','docs/implementation/README.md','docs/implementation/definition-of-done.md','docs/design/03-governance/02-deployment-operations-design/README.md','identity-portal/deploy/runbooks/README.md'])
export function currentChangedPathPolicy(file) {
  if (['identity-portal/package.json','identity-portal/pnpm-lock.yaml'].includes(file)) return 'bound-input'
  if (file.startsWith('identity-portal/tests/auth-compatibility/') || /^identity-portal\/tests\/unit\/(?:auth-compatibility-harness|catalog-qualification|security-qualification|security-behavior|database-cohort|image-security-proof|auth-image-cleanup|current-dependency-case)\.test\.ts$/u.test(file) || ['.github/workflows/ci.yml','.github/workflows/auth-compatibility.yml'].includes(file)) return 'qualification-support'
  if (metadata.has(file)) return 'review-metadata'
  if (['docs/guides/dependency-maintenance.md','docs/references/2026-07-02-l0-dependency-versions.md'].includes(file)) return 'qualification-doc'
  assert.fail(`Unreviewed current dependency path: ${file}`)
}
const reviewBody = bytes => bytes.toString().replace(/^(?:lastReviewedAt|lastReviewedCommit|lastReviewedNote):[^\r\n]*(?:\r?\n|$)/gm,'')
/** @param {string} root @param {string|null} [source] */
export function currentSourceInputs(root, source = 'HEAD') {
  const show = file => source === null ? fs.readFileSync(path.join(root,file)) : execFileSync('git',['show',`${source}:${file}`],{cwd:root,maxBuffer:4*1024*1024})
  const profile = currentProfile(show('identity-portal/package.json'),show('identity-portal/pnpm-lock.yaml'))
  const historical = securityInputsForCase(databaseCase, show('identity-portal/tests/auth-compatibility/security-inputs.json'))
  const baselineHashes = { ...historical.candidateHashes }
  const candidateHashes = { ...baselineHashes, 'identity-portal/package.json': profile.manifest, 'identity-portal/pnpm-lock.yaml': profile.lock }
  for (const [file,digest] of Object.entries(candidateHashes)) assert.equal(hash(show(file)),digest,`Current source input mismatch: ${file}`)
  return { baselineHashes, candidateHashes, profile }
}
export function assertCurrentSources({cwd,head,requestedHead}) {
  const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:4*1024*1024}).trim()
  assert.match(head,/^[a-f0-9]{40}$/u)
  assert.equal(head,requestedHead,'Candidate must be the exact requested head')
  assert.notEqual(head,currentBaseline)
  assert.equal(git('merge-base',currentBaseline,head),currentBaseline,'Current baseline ancestry required')
  const changed = execFileSync('git',['diff','--name-only','--no-renames','-z',currentBaseline,head],{cwd,encoding:'utf8',maxBuffer:4*1024*1024})
  for (const file of changed.split('\0').filter(Boolean)) {
    if (currentChangedPathPolicy(file) === 'review-metadata') assert.equal(reviewBody(execFileSync('git',['show',`${head}:${file}`],{cwd})),reviewBody(execFileSync('git',['show',`${currentBaseline}:${file}`],{cwd})),'Review metadata cannot change product policy')
  }
  const inputs = currentSourceInputs(cwd,head)
  for (const [file,digest] of Object.entries(inputs.baselineHashes)) assert.equal(hash(execFileSync('git',['show',`${currentBaseline}:${file}`],{cwd})),digest,'Immutable current baseline input mismatch')
  return inputs
}
export function assertCurrentArchive(app,variant,inputs) {
  assert.ok(['baseline','candidate'].includes(variant))
  for (const [file,digest] of Object.entries(variant === 'baseline' ? inputs.baselineHashes : inputs.candidateHashes)) assert.equal(hash(fs.readFileSync(path.join(app,file.slice('identity-portal/'.length)))),digest,'Current archive source mismatch')
}
export function assertCurrentVersions(versions,profile) {
  const expected = {next:'16.4.6',react:'19.3.1','react-dom':'19.3.1','@types/react':'19.3.0','@types/react-dom':'19.3.0',...profile.versions}
  for (const [name,version] of Object.entries(expected)) assert.equal(versions[name],version,`Current cohort version mismatch: ${name}`)
}

export const currentMqImage = 'rabbitmq:4-management'
export function currentMqCompose(c,images) {
  assert.match(images.rabbitmq,/^rabbitmq:4-management@sha256:[a-f0-9]{64}$/u,'Resolve the existing RabbitMQ test image to an immutable digest')
  const origin = new URL(c.mqOrigin)
  assert.equal(origin.origin,c.mqOrigin); assert.equal(origin.protocol,'http:'); assert.equal(origin.hostname,'localhost'); assert.ok(Number(origin.port)>1024)
  assert.ok(![c.portalOrigin,c.keycloakOrigin,c.redisOrigin,c.postgresOrigin].some(value=>new URL(value).port===origin.port),'MQ needs a distinct owned port')
  assert.match(c.mqPassword,/^[A-Za-z0-9_-]{32,}$/u)
  const label = {'org.tiangong.identity-proof':c.project}
  return { service: { image:images.rabbitmq, environment:{RABBITMQ_DEFAULT_USER:'identityproof',RABBITMQ_DEFAULT_PASS:c.mqPassword}, ports:[`127.0.0.1:${origin.port}:5672`], volumes:['rabbitmq-data:/var/lib/rabbitmq'], labels:label, healthcheck:{test:['CMD','rabbitmq-diagnostics','-q','ping'],interval:'2s',timeout:'3s',retries:60}}, volume:{labels:label}, url:`amqp://identityproof:${c.mqPassword}@127.0.0.1:${origin.port}` }
}
