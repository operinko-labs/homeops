import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decide, type Facts } from './decide.ts'

const NOW = new Date('2026-12-28T12:00:00Z')
const HOUR = 3600 * 1000
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
const NEXT = 'alpine-202612280300@sha256:' + 'b'.repeat(64)
const A = 'CVE-2026-38754', B = 'CVE-2026-124747', C = 'CVE-2026-999999'

// One deployed CVE, still in the pinned image, and nothing that helps.
const step = (over: Partial<Facts> = {}) => decide({
  deployed: new Set([A]), pinned: new Set([`busybox|${A}`]), candidate: null, next: NEXT, rebuildable: false,
  lastRebuild: null, builtElsewhere: false, fixedUpstream: true, newerBranch: null, langOnly: false, rebuildsTried: 0, ...over,
}, NOW)
const why = (s: ReturnType<typeof step>) => ('why' in s ? s.why : '')

test('a candidate that clears one and adds none is a bump, listing both', () => {
  assert.deepEqual(step({
    deployed: new Set([B, A]), pinned: new Set([`busybox|${A}`, `ssl_client|${A}`, `busybox|${B}`]), candidate: new Set([`busybox|${B}`]),
  }), { do: 'bump', next: NEXT, clears: [A], stays: [B] })
})

test('a bump wins over everything that comes later', () => {
  const s = step({ candidate: new Set(), rebuildable: true, builtElsewhere: true, langOnly: true, newerBranch: '8.6.1-fpm-alpine' })
  assert.deepEqual(s, { do: 'bump', next: NEXT, clears: [A], stays: [] })
})

test('a CVE still in one package is not cleared', () => {
  const s = step({ pinned: new Set([`busybox|${A}`, `ssl_client|${A}`]), candidate: new Set([`ssl_client|${A}`]) })
  assert.deepEqual(s, { do: 'no-fix' })
})

test('a candidate that clears one but adds one goes to Olli, naming the new CVE', () => {
  const s = step({ candidate: new Set([`openssl|${C}`]), rebuildable: true })
  assert.equal(s.do, 'ask-olli')
  assert.match(why(s), new RegExp(`${C} in openssl`))
})

test('what the pinned image already has is not added, reported or not', () => {
  const s = step({ pinned: new Set([`busybox|${A}`, `openssl|${C}`]), candidate: new Set([`openssl|${C}`]) })
  assert.equal(s.do, 'bump')
})

test('a deployed CVE that only the candidate has among the two is added', () => {
  const s = step({ deployed: new Set([A, B]), candidate: new Set([`busybox|${B}`]) })
  assert.equal(s.do, 'ask-olli')
  assert.match(why(s), new RegExp(B))
})

test('the same CVE in another package is added', () => {
  const s = step({ deployed: new Set([A, B]), pinned: new Set([`busybox|${A}`, `busybox|${B}`]), candidate: new Set([`busybox|${B}`, `wget|${B}`]) })
  assert.equal(s.do, 'ask-olli')
  assert.match(why(s), new RegExp(`${B} in wget`))
  assert.doesNotMatch(why(s), /busybox/)
})

test('a candidate that clears none is no reason to act, whatever it adds', () => {
  assert.deepEqual(step({ candidate: new Set([`busybox|${A}`, `openssl|${C}`]) }), { do: 'no-fix' })
})

test('a pin that is already fixed waits for the rollout', () => {
  assert.equal(step({ pinned: new Set() }).do, 'wait')
  assert.equal(step({ pinned: new Set([`openssl|${C}`]), newerBranch: '9.2', fixedUpstream: false }).do, 'wait')
})

test('a package our own Dockerfile installs is rebuilt, not waited on', () => {
  assert.equal(step({ pinned: new Set(), rebuildable: true }).do, 'rebuild')
})

test('a CVE that was never in the pinned image is not cleared by the next one', () => {
  assert.equal(step({ pinned: new Set(), candidate: new Set(), rebuildable: true }).do, 'rebuild')
  assert.equal(step({ pinned: new Set(), candidate: new Set() }).do, 'wait')
})

test('fixed upstream and rebuildable is rebuilt, at most once in 24 hours', () => {
  assert.equal(step({ rebuildable: true }).do, 'rebuild')
  assert.equal(step({ rebuildable: true, lastRebuild: ago(24 * HOUR) }).do, 'rebuild')
  assert.equal(step({ rebuildable: true, lastRebuild: ago(24 * HOUR - 1) }).do, 'wait')
})

test('without a fix upstream a rebuild is pointless', () => {
  assert.deepEqual(step({ rebuildable: true, fixedUpstream: false }), { do: 'no-fix' })
})

test('an image of ours that still has the CVE waits for its own finding', () => {
  assert.equal(step({ builtElsewhere: true }).do, 'wait')
  assert.equal(step({ builtElsewhere: true, langOnly: true, newerBranch: '9.2' }).do, 'wait')
})

test("a CVE in an app's own packages waits for lock-file support", () => {
  assert.deepEqual(step({ langOnly: true, newerBranch: '9.2' }), { do: 'ask-olli', why: 'waiting for lock-file support' })
})

test("a CVE in an app's own packages is not rebuilt", () => {
  const expected = { do: 'ask-olli', why: 'waiting for lock-file support' }
  assert.deepEqual(step({ langOnly: true, rebuildable: true }), expected)
  assert.deepEqual(step({ langOnly: true, rebuildable: true, lastRebuild: ago(HOUR) }), expected)
  assert.deepEqual(step({ langOnly: true, rebuildable: true, pinned: new Set() }), expected)
  assert.deepEqual(step({ langOnly: true, rebuildable: true, pinned: new Set(), builtElsewhere: true }), expected)
})

test("a CVE in a site's Composer packages is the Composer lane's: a wait, not a question for Olli", () => {
  const s = step({ langOnly: true, composerOnly: true, rebuildable: true, pinned: new Set() })
  assert.equal(s.do, 'wait')
  assert.match(why(s), /Composer lane/)
  // Not when our own base image has it: that one's fix is another.
  assert.doesNotMatch(why(step({ langOnly: true, composerOnly: true, builtElsewhere: true })), /Composer lane/)
})

test("a CVE in an app's own packages that is gone from the pin waits for the rollout", () => {
  assert.equal(step({ langOnly: true, pinned: new Set() }).do, 'wait')
  assert.equal(step({ langOnly: true, pinned: new Set(), builtElsewhere: true }).do, 'wait')
})

test('after two rebuilds that changed nothing, Olli hears of it', () => {
  const tried = { rebuildable: true, rebuildsTried: 2 }
  assert.equal(step({ ...tried, rebuildsTried: 1 }).do, 'rebuild')
  const s = step(tried)
  assert.equal(s.do, 'ask-olli')
  assert.match(why(s), /rebuilding did not clear it/)
  // Not worth another day's wait either, and the reason stays the same.
  assert.deepEqual(step({ ...tried, lastRebuild: ago(HOUR) }), s)
  assert.deepEqual(step({ ...tried, rebuildsTried: 3 }), s)
  assert.deepEqual(step({ ...tried, rebuildable: false }), s)
})

test('after two rebuilds the later rules still come first', () => {
  const tried = { rebuildable: true, rebuildsTried: 2 }
  assert.equal(step({ ...tried, builtElsewhere: true }).do, 'wait')
  assert.match(why(step({ ...tried, newerBranch: '8.6.1-fpm-alpine' })), /8\.6/)
  assert.deepEqual(step({ ...tried, fixedUpstream: false }), { do: 'no-fix' })
})

test('a reason reads the same from run to run', () => {
  const later = (tag: string, digit: string) => `${tag}@sha256:${digit.repeat(64)}`
  const adds = { candidate: new Set([`openssl|${C}`]) }
  assert.deepEqual(step({ ...adds, next: later('alpine-202701040300', 'c') }), step({ ...adds, next: later('alpine-202701110300', 'd') }))
  assert.deepEqual(step({ rebuildable: true, lastRebuild: ago(HOUR) }), step({ rebuildable: true, lastRebuild: ago(2 * HOUR) }))
  assert.deepEqual(step({ newerBranch: '8.6.1-fpm-alpine' }), step({ newerBranch: '8.6.2-fpm-alpine' }))
})

test('facts that make no sense throw', () => {
  assert.throws(() => step({ deployed: new Set() }), /deployed/)
  assert.throws(() => step({ rebuildable: true, lastRebuild: 'yesterday' }), /lastRebuild/)
})

test('a newer branch goes to Olli by name', () => {
  const s = step({ newerBranch: '8.6.1-fpm-alpine' })
  assert.equal(s.do, 'ask-olli')
  assert.match(why(s), /: 8\.6$/)
  assert.match(why(step({ newerBranch: 'v4.9.0' })), /: v4\.9$/)
})

test('nothing that helps is no fix', () => {
  assert.deepEqual(step(), { do: 'no-fix' })
})
