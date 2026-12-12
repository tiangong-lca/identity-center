import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { databaseCase, databaseSource } from './database-case.mjs'
import { securityInputsForCase } from './framework-patch.mjs'
import { assertRegistryDecision } from './scoped-cohort.mjs'

export const foundationCase = 'current-dependencies-2026-12-12'
export const authCase = 'auth-dependencies-2026-12-12'
export const queueCase = 'queue-dependencies-2026-12-12'
export const currentCase = queueCase
export const currentBaseline = '0db1b36f3986a9310b9930a5f5bd568149c905fe'
export const currentProfiles = Object.freeze({
  unchanged: { baselineFixture: 'identity-portal/tests/auth-compatibility/fixtures/manifest-database-case.json', registry: null, updates: {}, edges: [], sourceCase: foundationCase, baseline: currentBaseline, baselineManifest: databaseSource.manifest, baselineLock: databaseSource.lock, baselineVersions: { jose: '6.2.12', '@keycloak/keycloak-admin-client': '26.8.1', amqplib: '2.0.1' }, manifest: databaseSource.manifest, lock: databaseSource.lock, versions: { jose: '6.2.12', '@keycloak/keycloak-admin-client': '26.8.1', amqplib: '2.0.1' } },
  auth: { baselineFixture: 'identity-portal/tests/auth-compatibility/fixtures/auth-cohort-baseline.json', sourceCase: authCase, baseline: 'a211c20d6440b9dc80d64071143bf3dcf859a664', baselineManifest: databaseSource.manifest, baselineLock: databaseSource.lock, baselineVersions: { jose: '6.2.12', '@keycloak/keycloak-admin-client': '26.8.1', amqplib: '2.0.1' }, manifest: '94ecd3f74a6185b9fc4aad68f9b461f812f683ad8583c32292f05af46f1f2c91', lock: '473b7111362e76b29cce4d1aa96b24b65502a5a46ff2109b5e22c698c1b6e017', versions: { jose: '6.2.19', '@keycloak/keycloak-admin-client': '26.8.2', amqplib: '2.0.1' }, registry: { path: 'identity-portal/tests/auth-compatibility/fixtures/auth-registry-2026-12-12.json', sha256: 'd2445bac93a0058c5059b21a9ee14b342913fdac54baf9ab16b95bd3add62f1b' }, updates: { '@keycloak/keycloak-admin-client': '26.8.2', jose: '6.2.19' }, edges: [['@auth/core@0.41.3', 'jose', '6.2.12', '6.2.19']] },
  queue: { sourceCase: queueCase, baseline: '9e2613f71c8a16c467ad49353942d98f4fd53f7c', baselineFixture: 'identity-portal/tests/auth-compatibility/fixtures/queue-cohort-baseline.json', baselineManifest: '94ecd3f74a6185b9fc4aad68f9b461f812f683ad8583c32292f05af46f1f2c91', baselineLock: '473b7111362e76b29cce4d1aa96b24b65502a5a46ff2109b5e22c698c1b6e017', baselineVersions: { jose: '6.2.19', '@keycloak/keycloak-admin-client': '26.8.2', amqplib: '2.0.1' }, manifest: 'ce5feda56f015a1a9bb85ecd1ae4b8960400c9c14eb0dfbad4a7038667a27b46', lock: 'b2306c976cbc840587a0d47e49f59fa3331d72cf21f75762d8414f7dac4f3365', versions: { jose: '6.2.19', '@keycloak/keycloak-admin-client': '26.8.2', amqplib: '2.4.3' }, registry: { path: 'identity-portal/tests/auth-compatibility/fixtures/queue-registry-2026-12-12.json', sha256: '3821e7f7c3c3dc17a8efb43e8d94cf800a44201b3afd50c506f868f4fbf18d91' }, updates: { amqplib: '2.4.3' }, edges: [] },
})
const hash = value => createHash('sha256').update(value).digest('hex')
export function currentCohort(sourceCase = currentCase) {
  const selected = Object.entries(currentProfiles).find(([, value]) => value.sourceCase === sourceCase)
  return selected ? { name: selected[0], ...selected[1] } : undefined
}
export function currentProfile(manifest, lock, sourceCase = currentCase) {
  const selected = currentCohort(sourceCase)
  assert.ok(selected && selected.manifest === hash(manifest) && selected.lock === hash(lock), 'Unreviewed current dependency cohort: manifest and lock must match the selected reviewed case')
  return selected
}

const metadata = new Set(['AGENTS.md','GOAL.md','.docpact/config.yaml','docs/README.md','docs/design/README.md','docs/implementation/README.md','docs/implementation/definition-of-done.md','docs/design/03-governance/02-deployment-operations-design/README.md','identity-portal/deploy/runbooks/README.md'])
export function currentChangedPathPolicy(file) {
  if (['identity-portal/package.json','identity-portal/pnpm-lock.yaml'].includes(file)) return 'bound-input'
  if (file.startsWith('identity-portal/tests/auth-compatibility/') || /^identity-portal\/tests\/unit\/(?:auth-compatibility-harness|catalog-qualification|security-qualification|security-behavior|database-cohort|image-security-proof|auth-image-cleanup|current-dependency-case|revocation-marker-proof|scoped-cohort)\.test\.ts$/u.test(file) || ['.github/workflows/ci.yml','.github/workflows/auth-compatibility.yml'].includes(file)) return 'qualification-support'
  if (metadata.has(file)) return 'review-metadata'
  if (['docs/guides/dependency-maintenance.md','docs/references/2026-07-02-l0-dependency-versions.md'].includes(file)) return 'qualification-doc'
  assert.fail(`Unreviewed current dependency path: ${file}`)
}
const reviewBody = bytes => bytes.toString().replace(/^(?:lastReviewedAt|lastReviewedCommit|lastReviewedNote):[^\r\n]*(?:\r?\n|$)/gm,'')
/** @param {string} root @param {string|null} [source] @param {string} [sourceCase] */
export function currentSourceInputs(root, source = 'HEAD', sourceCase = currentCase) {
  const show = file => source === null ? fs.readFileSync(path.join(root,file)) : execFileSync('git',['show',`${source}:${file}`],{cwd:root,maxBuffer:4*1024*1024})
  const profile = currentProfile(show('identity-portal/package.json'),show('identity-portal/pnpm-lock.yaml'),sourceCase)
  const historical = securityInputsForCase(databaseCase, show('identity-portal/tests/auth-compatibility/security-inputs.json'))
  const baselineHashes = { ...historical.candidateHashes, 'identity-portal/package.json': profile.baselineManifest, 'identity-portal/pnpm-lock.yaml': profile.baselineLock }
  if (profile.registry) {
    const bytes = show(profile.registry.path)
    assert.equal(hash(bytes),profile.registry.sha256,'Exact reviewed registry decision required')
    assertRegistryDecision(JSON.parse(bytes), profile.updates)
  }
  const candidateHashes = { ...baselineHashes, 'identity-portal/package.json': profile.manifest, 'identity-portal/pnpm-lock.yaml': profile.lock }
  for (const [file,digest] of Object.entries(candidateHashes)) assert.equal(hash(show(file)),digest,`Current source input mismatch: ${file}`)
  return { baselineHashes, candidateHashes, profile }
}
export function assertCurrentSources({cwd,head,requestedHead,sourceCase=currentCase}) {
  const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:4*1024*1024}).trim()
  assert.match(head,/^[a-f0-9]{40}$/u)
  assert.equal(head,requestedHead,'Candidate must be the exact requested head')
  const inputs = currentSourceInputs(cwd,head,sourceCase)
  const baseline = inputs.profile.baseline
  assert.notEqual(head,baseline)
  assert.equal(git('merge-base',baseline,head),baseline,'Exact known cohort origin ancestry required')
  const changed = execFileSync('git',['diff','--name-only','--no-renames','-z',baseline,head],{cwd,encoding:'utf8',maxBuffer:4*1024*1024})
  for (const file of changed.split('\0').filter(Boolean)) {
    if (currentChangedPathPolicy(file) === 'review-metadata') assert.equal(reviewBody(execFileSync('git',['show',`${head}:${file}`],{cwd})),reviewBody(execFileSync('git',['show',`${baseline}:${file}`],{cwd})),'Review metadata cannot change product policy')
  }
  for (const [file,digest] of Object.entries(inputs.baselineHashes)) assert.equal(hash(execFileSync('git',['show',`${baseline}:${file}`],{cwd})),digest,'Immutable current baseline input mismatch')
  return inputs
}
export function assertCurrentArchive(app,variant,inputs) {
  assert.ok(['baseline','candidate'].includes(variant))
  for (const [file,digest] of Object.entries(variant === 'baseline' ? inputs.baselineHashes : inputs.candidateHashes)) assert.equal(hash(fs.readFileSync(path.join(app,file.slice('identity-portal/'.length)))),digest,'Current archive source mismatch')
}
export function assertCurrentVersions(versions,profile,variant='candidate') {
  assert.ok(['baseline','candidate'].includes(variant))
  const expected = {next:'16.4.6',react:'19.3.1','react-dom':'19.3.1','@types/react':'19.3.0','@types/react-dom':'19.3.0',...(variant === 'baseline' ? profile.baselineVersions : profile.versions)}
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
