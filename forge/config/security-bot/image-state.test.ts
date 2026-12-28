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

const NGINX = 'harbor.vaderrp.com/operinko-labs/nginx-brotli'
const hold = (namespace: string, over = {}) => ({ namespace, image: NGINX, ref: 'r1', why: 'charts#1 failed to roll out', ...over })

test('a hold on one namespace blocks a chart change but not another site, and survives a restart', () => {
  const path = newPath()
  const s = new ImageState(path)
  s.hold(['ruoka'], NGINX, 'r1', 'charts#1 failed to roll out')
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
  s.hold(['ruoka', 'leo-cal'], NGINX, 'r1', 'charts#1 failed to roll out')
  s.hold(['ruoka'], 'wodby/vinyl', 'r2', 'charts#2 failed to roll out')
  const vinyl = hold('ruoka', { image: 'wodby/vinyl', ref: 'r2', why: 'charts#2 failed to roll out' })
  assert.deepEqual(s.held(['ruoka']), [hold('ruoka'), vinyl])
  assert.deepEqual(s.holds(), [hold('leo-cal'), hold('ruoka'), vinyl])
  s.release('ruoka', NGINX)
  assert.deepEqual(s.held(['ruoka']), [vinyl])
  assert.deepEqual(s.held(['leo-cal']), [hold('leo-cal')])
  s.hold(['leo-cal'], NGINX, 'r3', 'again')
  assert.deepEqual(s.held(['leo-cal']), [hold('leo-cal', { ref: 'r3', why: 'again' })])
  s.close()
})

test('a hold over several namespaces is written whole or not at all', () => {
  const s = new ImageState(newPath())
  assert.throws(() => s.hold(['ruoka', null as any], NGINX, 'r1', 'why'))
  assert.deepEqual(s.holds(), [])
  s.hold(['leo-cal'], NGINX, 'r1', 'why') // no transaction is left open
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
  s.setPending('leo_cal', { branch: 'c', head: 'i', pin: 'p', ref: 'r', keys: [] })
  seen.mark(['leo_cal|x'], 'no-fix', d0)
  s.savePr(pr({ repo: 'leo_cal' }))
  assert.deepEqual(seen.pendingPush('leo_cal'), { branch: 'b', head: 'h' })
  assert.equal(seen.openPr('leo_cal'), undefined)
  assert.equal(s.pending('leo_cal')?.branch, 'c')
  s.close()
  seen.close()
})
