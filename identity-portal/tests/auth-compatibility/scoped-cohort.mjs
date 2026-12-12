import assert from 'node:assert/strict'

export function assertRegistryDecision(decision, versions) {
  assert.equal(decision.schema, 1)
  assert.equal(decision.registry, 'https://registry.npmjs.org')
  assert.equal(decision.cooldownDays, 7)
  const assessed = Date.parse(decision.assessedAt)
  const cutoff = Date.parse(decision.eligibleBefore)
  assert.ok(Number.isFinite(assessed) && cutoff === assessed - 7 * 86400000, 'Exact seven-day publication cutoff required')
  assert.deepEqual(Object.keys(decision.packages).sort(), Object.keys(versions).sort(), 'Only selected dependency updates may be admitted')
  for (const [name, record] of Object.entries(decision.packages)) {
    assert.match(record.version, /^\d+\.\d+\.\d+$/u, 'Stable selected versions only')
    assert.equal(record.version, versions[name])
    assert.ok(Number.isFinite(Date.parse(record.publishedAt)) && Date.parse(record.publishedAt) <= cutoff, 'Selected version has not completed cooldown')
    assert.match(record.integrity, /^sha512-[A-Za-z0-9+/]+=*$/u)
    assert.ok(record.tarball.startsWith('https://registry.npmjs.org/'))
    assert.deepEqual(record.dependencies, record.baselineDependencies, 'A changed package closure needs separate review')
  }
  return decision
}

// Input dictionaries come from the existing YAML parser in unit checks. The
// production source gate independently binds the exact reviewed raw lock bytes.
export function assertScopedLockDelta(before, after, decision, edges = []) {
  const expected = structuredClone(before)
  for (const [name, record] of Object.entries(decision.packages)) {
    const oldKey = `${name}@${record.from}`
    const newKey = `${name}@${record.version}`
    assert.ok(expected.packages[oldKey] && expected.snapshots[oldKey], 'Known baseline package and snapshot required')
    assert.equal(expected.importers['.'].dependencies[name].specifier, `^${record.from}`)
    assert.equal(expected.importers['.'].dependencies[name].version, record.from)
    expected.importers['.'].dependencies[name] = { specifier: `^${record.version}`, version: record.version }
    expected.packages[newKey] = { ...expected.packages[oldKey], resolution: { integrity: record.integrity } }
    expected.snapshots[newKey] = expected.snapshots[oldKey]
    delete expected.packages[oldKey]
    delete expected.snapshots[oldKey]
  }
  for (const [parent, name, from, to] of edges) {
    assert.equal(expected.snapshots[parent].dependencies[name], from)
    expected.snapshots[parent].dependencies[name] = to
  }
  assert.deepEqual(after, expected, 'Unreviewed resolver churn or dependency scope change')
  const changed = field => [...new Set([...Object.keys(before[field]), ...Object.keys(after[field])])].filter(key => JSON.stringify(before[field][key]) !== JSON.stringify(after[field][key])).sort()
  return { packages: changed('packages'), snapshots: changed('snapshots'), unchangedPackages: Object.keys(before.packages).filter(key => JSON.stringify(before.packages[key]) === JSON.stringify(after.packages[key])).length, unchangedSnapshots: Object.keys(before.snapshots).filter(key => JSON.stringify(before.snapshots[key]) === JSON.stringify(after.snapshots[key])).length }
}
