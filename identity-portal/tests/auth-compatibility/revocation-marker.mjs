import assert from 'node:assert/strict'

function cutoff(raw) {
  assert.equal(typeof raw, 'string', 'A stored revocation cutoff is required')
  assert.match(raw, /^[1-9]\d*$/u, 'Canonical integer revocation cutoff required')
  const value = Number(raw)
  assert.ok(Number.isSafeInteger(value), 'Safe integer revocation cutoff required')
  return value
}

export function assertRevocationMarker({ format, raw, previousRaw, startedAtMs, completedAtMs }) {
  if (format === 'legacy-boolean') {
    assert.equal(raw, '1', 'Historical source requires its exact legacy marker')
    return { format }
  }
  assert.equal(format, 'cutoff-ms', 'Unknown revocation marker contract')
  assert.ok(Number.isSafeInteger(startedAtMs) && startedAtMs > 1)
  assert.ok(Number.isSafeInteger(completedAtMs) && completedAtMs >= startedAtMs)
  const previous = previousRaw === null ? null : cutoff(previousRaw)
  const observed = cutoff(raw)
  const advance = previous === null ? 0 : previous + 1
  assert.ok(Number.isSafeInteger(advance), 'Monotonic cutoff cannot overflow')
  assert.ok(observed >= Math.max(startedAtMs, advance), 'Cutoff must be fresh and advance the prior marker')
  assert.ok(observed <= Math.max(completedAtMs, advance), 'Cutoff must be bounded by the observed logout operation')
  return { format, fresh: true, monotonic: true, bounded: true }
}
