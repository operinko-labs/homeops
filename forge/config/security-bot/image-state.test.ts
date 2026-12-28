import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ImageState, type ImagePr, type Rebuild } from './image-state.ts'
import { SeenLog } from './state.ts'

const newPath = () => join(mkdtempSync(join(tmpdir(), 'image-')), 'state.db')
const d0 = new Date('2026-12-28T03:00:00Z')
const pr = (over: Partial<ImagePr> = {}): ImagePr => ({
  pin: 'charts/nginx', repo: 'operinko-labs/charts', number: 1, branch: 'security/image-charts-nginx-1', state: 'pr-open',
  pushedHead: 'a'.repeat(40), pushedAt: d0.toISOString(), openedAt: d0.toISOString(), agyRerequestedFor: null,
  ref: 'alpine-2@sha256:' + 'b'.repeat(64), from: 'alpine-1', namespaces: ['leo-cal'], keys: ['leo_cal|nginx|nginx|CVE-1'], mergedSha: null, mergedAt: null, verifiedAt: null, ...over,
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
  const p = { branch: 'security/image-x', head: 'd'.repeat(40), pin: 'charts/nginx', ref: 'r', keys: ['k'], from: 'q', title: 't', body: 'b' }
  s.setPending('operinko-labs/charts', p)
  assert.deepEqual(s.pending('operinko-labs/charts'), p)
  assert.equal(s.pending('operinko-labs/homeops'), undefined)
  s.setPending('operinko-labs/charts', null)
  assert.equal(s.pending('operinko-labs/charts'), undefined)
  s.close()
})

const NGINX = 'harbor.vaderrp.com/operinko-labs/nginx-brotli'
const hold = (namespace: string, over = {}) => ({ namespace, image: NGINX, ref: 'r1', why: 'charts#1 failed to roll out', before: 'r0', ...over })

test('a hold on one namespace blocks a chart change but not another site, and survives a restart', () => {
  const path = newPath()
  const s = new ImageState(path)
  s.hold(['ruoka'], NGINX, 'r1', 'charts#1 failed to roll out', 'r0')
  s.close()
  const again = new ImageState(path)
  assert.deepEqual(again.held(['leo-cal', 'ruoka', 'medikabalans']), [hold('ruoka')])
  assert.deepEqual(again.held(['leo-cal']), [])
  assert.deepEqual(again.holds(), [hold('ruoka')])
  again.release('ruoka', NGINX)
  assert.deepEqual(again.held(['ruoka']), [])
  assert.deepEqual(again.holds(), [])
  again.close()
})

test('a namespace stays held until every failed image in it is released', () => {
  const s = new ImageState(newPath())
  s.hold(['ruoka', 'leo-cal'], NGINX, 'r1', 'charts#1 failed to roll out', 'r0')
  s.hold(['ruoka'], 'wodby/vinyl', 'r2', 'charts#2 failed to roll out', 'r0')
  const vinyl = hold('ruoka', { image: 'wodby/vinyl', ref: 'r2', why: 'charts#2 failed to roll out' })
  assert.deepEqual(s.held(['ruoka']), [hold('ruoka'), vinyl])
  assert.deepEqual(s.holds(), [hold('leo-cal'), hold('ruoka'), vinyl])
  s.release('ruoka', NGINX)
  assert.deepEqual(s.held(['ruoka']), [vinyl])
  assert.deepEqual(s.held(['leo-cal']), [hold('leo-cal')])
  s.hold(['leo-cal'], NGINX, 'r3', 'again', 'r0')
  assert.deepEqual(s.held(['leo-cal']), [hold('leo-cal', { ref: 'r3', why: 'again' })])
  s.close()
})

test('a hold over several namespaces is written whole or not at all', () => {
  const s = new ImageState(newPath())
  assert.throws(() => s.hold(['ruoka', null as any], NGINX, 'r1', 'why', 'r0'))
  assert.deepEqual(s.holds(), [])
  s.hold(['leo-cal'], NGINX, 'r1', 'why', 'r0') // no transaction is left open
  assert.equal(s.holds().length, 1)
  s.close()
})

const said = (key: string, what = 'no-fix: upstream') => ({ key, what })

test('a key counts as told only once it is marked, and stays so after a restart', () => {
  const path = newPath()
  const s = new ImageState(path)
  assert.equal(s.wasTold('k', 'no-fix: upstream'), false)
  assert.equal(s.wasTold('k', 'no-fix: upstream'), false) // asking records nothing
  s.markTold([said('k'), said('k2')])
  s.close()
  const again = new ImageState(path)
  assert.deepEqual(['k', 'k2', 'k3'].map((k) => again.wasTold(k, 'no-fix: upstream')), [true, true, false])
  again.close()
})

test('another outcome or reason is not told yet, and replaces what was', () => {
  const s = new ImageState(newPath())
  s.markTold([said('k')])
  assert.equal(s.wasTold('k', 'ask-olli: upstream'), false)
  assert.equal(s.wasTold('k', 'no-fix: another reason'), false)
  assert.equal(s.wasTold('k', 'no-fix: upstream'), true)
  s.markTold([said('k', 'ask-olli: newer branch')])
  assert.equal(s.wasTold('k', 'ask-olli: newer branch'), true)
  assert.equal(s.wasTold('k', 'no-fix: upstream'), false) // back again is news again
  s.close()
})

test('a finding that went away is new again; keys the caller cannot judge are kept', () => {
  const s = new ImageState(newPath())
  s.markTold(['a|gone', 'a|open', 'b|stale'].map((k) => said(k)))
  s.forgetGone(['a|open'], (key) => key.startsWith('a|'))
  assert.deepEqual(['a|gone', 'a|open', 'b|stale'].map((k) => s.wasTold(k, 'no-fix: upstream')), [false, true, true])
  s.close()
})

test('shares the file with SeenLog: each keeps its own tables', () => {
  const path = newPath()
  const seen = new SeenLog(path)
  const s = new ImageState(path)
  seen.setPendingPush('leo_cal', { branch: 'b', head: 'h' })
  s.setPending('leo_cal', { branch: 'c', head: 'i', pin: 'p', ref: 'r', keys: [], from: 'q', title: 't', body: 'b' })
  seen.mark(['leo_cal|x'], 'no-fix', d0)
  s.savePr(pr({ repo: 'leo_cal' }))
  assert.deepEqual(seen.pendingPush('leo_cal'), { branch: 'b', head: 'h' })
  assert.equal(seen.openPr('leo_cal'), undefined)
  assert.equal(s.pending('leo_cal')?.branch, 'c')
  s.close()
  seen.close()
})

const rebuild = (over: Partial<Rebuild> = {}): Rebuild => ({ pin: 'leo_cal/php-fpm', keys: ['k', 'k2'], at: d0.toISOString(), run: null, before: 'sha-1', state: 'started', ...over })

test('a started rebuild is kept with its time, and replaces the one before', () => {
  const s = new ImageState(newPath())
  s.startRebuild(rebuild({ state: 'failed', why: 'old' }))
  s.startRebuild(rebuild())
  assert.deepEqual(s.rebuilds(), [rebuild()])
  assert.equal(s.rebuiltAt('leo_cal/php-fpm'), d0.toISOString())
  s.saveRebuild(rebuild({ run: 12 }))
  assert.equal(s.rebuild('leo_cal/php-fpm')?.run, 12)
  assert.equal(s.rebuild('ruoka-admin/php-fpm'), undefined)
  s.close()
})

test('settling a rebuild counts it once for the findings it did not clear', () => {
  const s = new ImageState(newPath())
  s.startRebuild(rebuild())
  s.settleRebuild(rebuild({ state: 'failed' }), ['k', 'k2'])
  s.settleRebuild(null, ['k'], 'leo_cal/php-fpm')
  assert.deepEqual(['k', 'k2', 'k3'].map((k) => s.rebuildsTried(k)), [2, 1, 0])
  assert.deepEqual(s.rebuilds(), [])
  assert.equal(s.rebuiltAt('leo_cal/php-fpm'), d0.toISOString()) // still at most one a day
  s.close()
})

test('a wait counts from its first run, and from anew when its reason changes or it was cleared', () => {
  const s = new ImageState(newPath())
  assert.equal(s.waitedSince('k', 'rollout'), undefined)
  s.saveWait('k', 'rollout', d0)
  s.saveWait('k', 'rollout', new Date('2026-12-29T03:00:00Z'))
  assert.equal(s.waitedSince('k', 'rollout'), d0.toISOString())
  assert.equal(s.waitedSince('k', 'lag'), undefined)
  s.saveWait('k', 'lag', new Date('2026-12-29T03:00:00Z'))
  assert.equal(s.waitedSince('k', 'lag'), '2026-12-29T03:00:00.000Z')
  s.clearWait('k')
  assert.equal(s.waitedSince('k', 'lag'), undefined)
  s.close()
})

test('forgetGone drops the waits and rebuild counts of findings that went away too', () => {
  const s = new ImageState(newPath())
  for (const k of ['a|gone', 'a|open']) {
    s.saveWait(k, 'w', d0)
    s.settleRebuild(null, [k], 'p')
  }
  s.forgetGone(['a|open'], () => true)
  assert.deepEqual(['a|gone', 'a|open'].map((k) => [s.waitedSince(k, 'w') !== undefined, s.rebuildsTried(k)]), [[false, 0], [true, 1]])
  s.close()
})
