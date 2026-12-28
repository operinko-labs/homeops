import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ImageState, type ImagePr } from './image-state.ts'
import { SeenLog } from './state.ts'

const newPath = () => join(mkdtempSync(join(tmpdir(), 'image-')), 'state.db')
const d0 = new Date('2026-12-28T03:00:00Z')
const pr = (over: Partial<ImagePr> = {}): ImagePr => ({
  pin: 'charts/nginx', repo: 'operinko-labs/charts', number: 1, branch: 'security/image-charts-nginx-1', state: 'pr-open',
  pushedHead: 'a'.repeat(40), pushedAt: d0.toISOString(), openedAt: d0.toISOString(), agyRerequestedFor: null,
  ref: 'alpine-2@sha256:' + 'b'.repeat(64), keys: ['leo_cal|nginx|nginx|CVE-1'], mergedSha: null, mergedAt: null, verifiedAt: null, ...over,
})

test('openPr is the newest open or flagged PR of the repo', () => {
  const s = new ImageState(newPath())
  assert.equal(s.openPr('operinko-labs/charts'), undefined)
  s.savePr(pr())
  s.savePr(pr({ number: 2, state: 'flagged', openedAt: '2026-12-29T00:00:00Z' }))
  s.savePr(pr({ number: 3, state: 'closed', openedAt: '2026-12-30T00:00:00Z' }))
  s.savePr(pr({ number: 9, repo: 'operinko-labs/homeops' }))
  assert.deepEqual(s.openPr('operinko-labs/charts'), pr({ number: 2, state: 'flagged', openedAt: '2026-12-29T00:00:00Z' }))
  s.close()
})

test('unverified holds merged PRs until their rollout is verified', () => {
  const s = new ImageState(newPath())
  const merged = pr({ state: 'merged', mergedSha: 'c'.repeat(40), mergedAt: d0.toISOString() })
  s.savePr(merged)
  s.savePr(pr({ number: 2 }))
  assert.deepEqual(s.unverified(), [merged])
  assert.equal(s.openPr('operinko-labs/charts')?.number, 2)
  s.savePr({ ...merged, verifiedAt: d0.toISOString() })
  assert.deepEqual(s.unverified(), [])
  s.close()
})

test('a pending push is kept per repo until cleared', () => {
  const s = new ImageState(newPath())
  const p = { branch: 'security/image-x', head: 'd'.repeat(40), pin: 'charts/nginx', ref: 'r', keys: ['k'] }
  s.setPending('operinko-labs/charts', p)
  assert.deepEqual(s.pending('operinko-labs/charts'), p)
  assert.equal(s.pending('operinko-labs/homeops'), undefined)
  s.setPending('operinko-labs/charts', null)
  assert.equal(s.pending('operinko-labs/charts'), undefined)
  s.close()
})

test('rebuiltAt is the last rebuild of that pin', () => {
  const s = new ImageState(newPath())
  assert.equal(s.rebuiltAt('lab-images/dragonfly'), undefined)
  s.saveRebuild('lab-images/dragonfly', d0)
  s.saveRebuild('lab-images/dragonfly', new Date('2026-12-29T03:00:00Z'))
  assert.equal(s.rebuiltAt('lab-images/dragonfly'), '2026-12-29T03:00:00.000Z')
  assert.equal(s.rebuiltAt('lab-images/nginx-brotli'), undefined)
  s.close()
})

test('a hold on one namespace blocks a chart change but not another site, and survives a restart', () => {
  const path = newPath()
  const s = new ImageState(path)
  s.hold(['ruoka'], 'charts#1 failed to roll out')
  s.close()
  const again = new ImageState(path)
  assert.deepEqual(again.held(['leo-cal', 'ruoka', 'medikabalans']), [{ namespace: 'ruoka', why: 'charts#1 failed to roll out' }])
  assert.deepEqual(again.held(['leo-cal']), [])
  again.release('ruoka')
  assert.deepEqual(again.held(['ruoka']), [])
  again.close()
})

test('firstTime is true once per key, kind and reason', () => {
  const path = newPath()
  const s = new ImageState(path)
  assert.equal(s.firstTime('k', 'no-fix', 'upstream'), true)
  assert.equal(s.firstTime('k', 'no-fix', 'upstream'), false)
  assert.equal(s.firstTime('k', 'ask-olli', 'upstream'), true)
  assert.equal(s.firstTime('k', 'no-fix', 'another reason'), true)
  assert.equal(s.firstTime('k2', 'no-fix', 'upstream'), true)
  s.close()
  const again = new ImageState(path)
  assert.equal(again.firstTime('k', 'no-fix', 'upstream'), false)
  again.close()
})

test('a finding that went away is new again; keys the caller cannot judge are kept', () => {
  const s = new ImageState(newPath())
  for (const key of ['a|gone', 'a|open', 'b|stale']) s.firstTime(key, 'no-fix', 'why')
  s.forgetGone(['a|open'], (key) => key.startsWith('a|'))
  assert.equal(s.firstTime('a|gone', 'no-fix', 'why'), true)
  assert.equal(s.firstTime('a|open', 'no-fix', 'why'), false)
  assert.equal(s.firstTime('b|stale', 'no-fix', 'why'), false)
  s.close()
})

test('shares the file with SeenLog: neither locks the other out, and its tables are untouched', () => {
  const path = newPath()
  const seen = new SeenLog(path)
  const s = new ImageState(path)
  seen.setPendingPush('leo_cal', { branch: 'b', head: 'h' })
  s.setPending('leo_cal', { branch: 'c', head: 'i', pin: 'p', ref: 'r', keys: [] })
  seen.mark(['leo_cal|x'], 'no-fix', d0)
  s.savePr(pr({ repo: 'leo_cal' }))
  assert.deepEqual(seen.pendingPush('leo_cal'), { branch: 'b', head: 'h' })
  assert.equal(seen.openPr('leo_cal'), undefined)
  assert.equal(s.pending('leo_cal')?.branch, 'c')
  s.close()
  seen.close()
})
