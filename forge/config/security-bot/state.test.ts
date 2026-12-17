import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SeenLog, type PrRecord } from './state.ts'
import { keyOf, type Advisory } from './audit.ts'

const adv = (over: Partial<Advisory> = {}): Advisory => ({ site: 'leo_cal', advisoryId: 'PKSA-1', package: 'a/b', installed: '1.0.0', affected: '<1.1', title: 't', cve: null, link: null, ...over })
const pr = (over: Partial<PrRecord> = {}): PrRecord => ({ site: 'leo_cal', number: 1, branch: 'fix/x', state: 'pr-open', fixRounds: 0, agyRerequestedFor: null, pushedHead: 'abc', pushedAt: '2026-12-01T00:00:00Z', openedAt: '2026-12-01T00:00:00Z', mergedSha: null, rolloutChecked: false, ...over })
const fresh = () => { const path = join(mkdtempSync(join(tmpdir(), 'seen-')), 'seen.db'); return { path, log: new SeenLog(path) } }
const d0 = new Date('2026-12-01T03:00:00Z')
const days = (n: number) => new Date(d0.getTime() + n * 86400000)

test('a new key is due', () => {
  const { log } = fresh()
  const a = adv()
  assert.deepEqual(log.due([a], d0), [a])
  log.close()
})

test('handed-off is quiet for 30 days', () => {
  const { log } = fresh()
  const a = adv()
  log.mark([keyOf(a)], 'handed-off', d0)
  assert.deepEqual(log.due([a], days(29)), [])
  assert.deepEqual(log.due([a], days(31)), [a])
  log.close()
})

test('no-fix is quiet for 12 hours, then due at the next scan', () => {
  const { log } = fresh()
  const a = adv()
  log.mark([keyOf(a)], 'no-fix', d0)
  assert.deepEqual(log.due([a], new Date(d0.getTime() + 11 * 3600000)), [])
  assert.deepEqual(log.due([a], new Date(d0.getTime() + 13 * 3600000)), [a])
  log.close()
})

test('pr-open and flagged are never due', () => {
  const { log } = fresh()
  const a = adv(), b = adv({ advisoryId: 'PKSA-2' })
  log.mark([keyOf(a)], 'pr-open', d0, { pr: 5 })
  log.mark([keyOf(b)], 'flagged', d0, { pr: 5, reason: 'ci' })
  assert.deepEqual(log.due([a, b], days(400)), [])
  log.close()
})

test('merged is due again when the key reappears', () => {
  const { log } = fresh()
  const a = adv()
  log.mark([keyOf(a)], 'merged', d0)
  assert.deepEqual(log.due([a], days(1)), [a])
  log.close()
})

test('a different installed version is a new key', () => {
  const { log } = fresh()
  const a = adv(), b = adv({ installed: '1.0.1' })
  log.mark([keyOf(a)], 'handed-off', d0)
  assert.deepEqual(log.due([a, b], days(1)), [b])
  log.close()
})

test('openPr returns the flagged record, not a closed one', () => {
  const { log } = fresh()
  log.savePr(pr({ number: 1, state: 'closed' }))
  log.savePr(pr({ number: 2, state: 'flagged' }))
  assert.equal(log.openPr('leo_cal')?.number, 2)
  assert.equal(log.openPr('ruoka-admin'), undefined)
  log.savePr(pr({ number: 3, state: 'pr-open', openedAt: '2026-12-02T00:00:00Z' }))
  assert.equal(log.openPr('leo_cal')?.number, 3)
  log.close()
})

test('savePr upserts and unverifiedMerges lists merged unchecked', () => {
  const { log } = fresh()
  log.savePr(pr({ state: 'merged', mergedSha: 'deadbee' }))
  assert.equal(log.unverifiedMerges().length, 1)
  log.savePr(pr({ state: 'merged', mergedSha: 'deadbee', rolloutChecked: true }))
  assert.deepEqual(log.unverifiedMerges(), [])
  log.close()
})

test('newPrsOn counts the site\'s PRs opened that UTC day', () => {
  const { log } = fresh()
  log.savePr(pr({ number: 1, openedAt: '2026-12-01T05:00:00Z' }))
  log.savePr(pr({ number: 2, openedAt: '2026-12-01T20:00:00Z' }))
  log.savePr(pr({ number: 3, openedAt: '2026-12-02T01:00:00Z' }))
  log.savePr(pr({ site: 'other', number: 4, openedAt: '2026-12-01T06:00:00Z' }))
  assert.equal(log.newPrsOn('leo_cal', '2026-12-01'), 2)
  assert.equal(log.newPrsOn('other', '2026-12-01'), 1)
  assert.equal(log.newPrsOn('leo_cal', '2026-12-03'), 0)
  log.close()
})

test('scannedOn is false until markScanned', () => {
  const { log } = fresh()
  assert.equal(log.scannedOn('2026-12-01'), false)
  log.markScanned('2026-12-01')
  log.markScanned('2026-12-01')
  assert.equal(log.scannedOn('2026-12-01'), true)
  assert.equal(log.scannedOn('2026-12-02'), false)
  log.close()
})

test('the log survives reopening the file', () => {
  const { path, log } = fresh()
  const a = adv()
  log.mark([keyOf(a)], 'no-fix', d0)
  log.savePr(pr())
  log.markScanned('2026-12-01')
  log.close()
  const again = new SeenLog(path)
  assert.deepEqual(again.due([a], new Date(d0.getTime() + 3600000)), [])
  assert.equal(again.openPr('leo_cal')?.number, 1)
  assert.equal(again.scannedOn('2026-12-01'), true)
  again.close()
})

test('openKeysOf lists the PR\'s keys that are still pr-open or flagged, on that site only', () => {
  const { log } = fresh()
  const a = adv(), b = adv({ advisoryId: 'PKSA-2' }), c = adv({ advisoryId: 'PKSA-3' }), d = adv({ site: 'ruoka-admin' })
  log.mark([keyOf(a)], 'pr-open', d0, { pr: 7 })
  log.mark([keyOf(b)], 'flagged', d0, { pr: 7 })
  log.mark([keyOf(c)], 'no-fix', d0, { pr: 7 })
  log.mark([keyOf(d)], 'pr-open', d0, { pr: 7 })
  assert.deepEqual(log.openKeysOf('leo_cal', 7).sort(), [keyOf(a), keyOf(b)].sort())
  assert.deepEqual(log.openKeysOf('leo_cal', 8), [])
  log.close()
})

test('pendingPush round-trips and clears', () => {
  const { path, log } = fresh()
  assert.equal(log.pendingPush('leo_cal'), undefined)
  log.setPendingPush('leo_cal', { branch: 'fix/x', head: 'abc' })
  log.close()
  const again = new SeenLog(path)
  assert.deepEqual(again.pendingPush('leo_cal'), { branch: 'fix/x', head: 'abc' })
  again.setPendingPush('leo_cal', null)
  assert.equal(again.pendingPush('leo_cal'), undefined)
  again.close()
})
