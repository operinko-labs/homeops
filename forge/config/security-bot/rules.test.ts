import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prActionOf, STILL_LOOK_MARK, type PrView, type ReviewView, type CommentView } from './rules.ts'

const NOW = '2026-12-16T12:00:00Z'
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3600e3).toISOString()
const view = (over: Partial<PrView> = {}): PrView => ({
  state: 'open', headSha: 'h1', pushedHead: 'h1', pushedAt: hoursAgo(1), check: 'success',
  reviews: [], comments: [], flagged: false, fixRounds: 0, agyRerequestedFor: null, now: NOW, base: 'main', gate: { contexts: ['CI'], agy: true }, ...over,
})
const review = (over: Partial<ReviewView> = {}): ReviewView => ({ id: 1, user: 'agy-reviewer', state: 'APPROVED', commitId: 'h1', body: 'Looks good.', submittedAt: hoursAgo(0.5), dismissed: false, ...over })
const comment = (over: Partial<CommentView> = {}): CommentView => ({ user: 'agy-reviewer', body: 'could not review', createdAt: hoursAgo(0.5), ...over })
const kind = (v: PrView) => prActionOf(v).kind

test('agy approval on head merges', () => assert.equal(kind(view({ reviews: [review()] })), 'merge'))
test('STILL_LOOK approval flags', () => assert.equal(kind(view({ reviews: [review({ body: `x ${STILL_LOOK_MARK}: a person should still check this.` })] })), 'flag'))
test('approval on an older commit waits', () => assert.equal(kind(view({ reviews: [review({ commitId: 'old' })] })), 'wait'))
test('approval with pending check waits', () => assert.equal(kind(view({ check: 'pending', reviews: [review()] })), 'wait'))
test('dismissed approval waits', () => assert.equal(kind(view({ reviews: [review({ dismissed: true })] })), 'wait'))
test('latest agy review wins', () => {
  const v = view({ reviews: [review({ state: 'REQUEST_CHANGES', body: 'no', submittedAt: hoursAgo(0.8) }), review({ submittedAt: hoursAgo(0.4) })] })
  assert.equal(kind(v), 'merge')
})
test('REQUEST_REVIEW entries are ignored', () => assert.equal(kind(view({ reviews: [review({ state: 'REQUEST_REVIEW' })] })), 'wait'))
test('agy REQUEST_CHANGES gives a fix round with the body', () => {
  assert.deepEqual(prActionOf(view({ fixRounds: 1, reviews: [review({ state: 'REQUEST_CHANGES', body: 'fix it' })] })), { kind: 'fix-round', trigger: 'agy', text: 'fix it' })
})
test('agy REQUEST_CHANGES after 3 rounds flags', () => assert.equal(kind(view({ fixRounds: 3, reviews: [review({ state: 'REQUEST_CHANGES' })] })), 'flag'))
test('agy COMMENT flags', () => assert.equal(kind(view({ reviews: [review({ state: 'COMMENT' })] })), 'flag'))
test('failing check gives a ci fix round', () => assert.deepEqual(prActionOf(view({ check: 'failure' })), { kind: 'fix-round', trigger: 'ci', text: '' }))
test('erroring check after 3 rounds flags', () => assert.equal(kind(view({ check: 'error', fixRounds: 3 })), 'flag'))
test('agy comment after push re-requests once', () => {
  const v = view({ comments: [comment()] })
  assert.equal(kind(v), 'rerequest-agy')
  assert.equal(kind({ ...v, agyRerequestedFor: 'h1' }), 'flag')
})
test('agy comment before the push is ignored', () => assert.equal(kind(view({ comments: [comment({ createdAt: hoursAgo(2) })] })), 'wait'))
test('a head the bot did not push flags and says so', () => {
  const a = prActionOf(view({ headSha: 'h2', reviews: [review({ commitId: 'h2' })] }))
  assert.equal(a.kind, 'flag')
  assert.match((a as { reason: string }).reason, /head/)
})
test('a foreign comment flags', () => assert.equal(kind(view({ comments: [comment({ user: 'someone-else' })] })), 'flag'))
test('a konflate comment does not flag', () => assert.equal(kind(view({ comments: [comment({ user: 'konflate' })] })), 'wait'))
test('a review by konflate flags like any other stranger\'s, unlike its comment', () => {
  for (const user of ['konflate', 'someone-else']) {
    for (const state of ['REQUEST_CHANGES', 'COMMENT', 'APPROVED'] as const) assert.equal(kind(view({ reviews: [review(), review({ user, state })] })), 'flag', `${user} ${state}`)
    assert.equal(kind(view({ reviews: [review(), review({ user, state: 'REQUEST_REVIEW' })] })), 'merge')
  }
})
test('a base other than main flags and never merges, whoever approved', () => {
  for (const user of ['agy-reviewer', 'ollie-admin']) {
    const v = view({ base: 'production', reviews: [review({ user })] })
    const a = prActionOf(v)
    assert.equal(a.kind, 'flag', user)
    assert.match((a as { reason: string }).reason, /isn't main/)
    assert.equal(kind({ ...v, flagged: true }), 'wait', user)
  }
  assert.equal(kind(view({ base: 'production', state: 'merged' })), 'merged')
})
test('an Olli comment does not flag', () => assert.equal(kind(view({ comments: [comment({ user: 'ollie-admin' })] })), 'wait'))
test('25 h without a verdict flags', () => assert.equal(kind(view({ pushedAt: hoursAgo(25) })), 'flag'))
test('flagged: Olli approval merges on green, waits otherwise', () => {
  const reviews = [review({ user: 'ollie-admin' })]
  assert.equal(kind(view({ flagged: true, reviews })), 'merge')
  assert.equal(kind(view({ flagged: true, reviews, check: 'pending' })), 'wait')
})
test('flagged: Olli REQUEST_CHANGES gives an olli fix round', () => {
  assert.deepEqual(prActionOf(view({ flagged: true, reviews: [review({ user: 'ollie-admin', state: 'REQUEST_CHANGES', body: 'redo' })] })), { kind: 'fix-round', trigger: 'olli', text: 'redo', submittedAt: hoursAgo(0.5) })
})
test('an Olli REQUEST_CHANGES whose round already found no fix waits', () => {
  const reviews = [review({ user: 'ollie-admin', state: 'REQUEST_CHANGES', body: 'redo' })]
  assert.equal(kind(view({ flagged: true, reviews, olliNoFix: hoursAgo(0.5) })), 'wait')
  assert.equal(kind(view({ flagged: true, reviews, olliNoFix: hoursAgo(3) })), 'fix-round')
  // The same moment written with another offset, as Forgejo does after a change to or from summer time.
  const local = new Date(Date.parse(hoursAgo(0.5)) + 3 * 3600_000).toISOString().replace('Z', '+03:00')
  assert.equal(kind(view({ flagged: true, reviews, olliNoFix: local })), 'wait')
})
test('APPROVED then REQUEST_CHANGES by the same reviewer on the same head does not merge', () => {
  for (const user of ['agy-reviewer', 'ollie-admin']) {
    const v = view({ reviews: [review({ user, submittedAt: hoursAgo(0.8) }), review({ user, state: 'REQUEST_CHANGES', body: 'no', submittedAt: hoursAgo(0.4) })] })
    assert.deepEqual(prActionOf(v), { kind: 'fix-round', trigger: user === 'agy-reviewer' ? 'agy' : 'olli', text: 'no', ...(user === 'ollie-admin' ? { submittedAt: hoursAgo(0.4) } : {}) }, user)
  }
})
test('APPROVED with the check missing does not merge', () => {
  for (const user of ['agy-reviewer', 'ollie-admin']) {
    for (const flagged of [false, true]) assert.notEqual(kind(view({ check: 'missing', flagged, reviews: [review({ user })] })), 'merge', `${user} flagged=${flagged}`)
  }
})
test('flagged: agy approval waits', () => assert.equal(kind(view({ flagged: true, reviews: [review()] })), 'wait'))
test('flagged: changed head without an Olli review waits', () => assert.equal(kind(view({ flagged: true, headSha: 'h2' })), 'wait'))
test('flagged: foreign comment waits', () => assert.equal(kind(view({ flagged: true, comments: [comment({ user: 'someone-else' })] })), 'wait'))
test('Olli approval merges even on a head the bot did not push', () => {
  assert.equal(kind(view({ headSha: 'h2', reviews: [review({ user: 'ollie-admin', commitId: 'h2' })] })), 'merge')
})
test('Olli approval on an older commit does not merge', () => assert.equal(kind(view({ flagged: true, reviews: [review({ user: 'ollie-admin', commitId: 'old' })] })), 'wait'))
test('closed and merged', () => {
  assert.equal(kind(view({ state: 'closed' })), 'closed')
  assert.equal(kind(view({ state: 'merged' })), 'merged')
})
test('agy approval with a check stuck pending for 25 h flags', () => {
  const a = prActionOf(view({ check: 'pending', pushedAt: hoursAgo(25), reviews: [review()] }))
  assert.equal(a.kind, 'flag')
  assert.match((a as { reason: string }).reason, /pending/)
})
test('agy approval with a missing check at 1 h waits', () => assert.equal(kind(view({ check: 'missing', reviews: [review()] })), 'wait'))
test('Olli approval on an unflagged PR with a failing check gives a ci fix round', () => {
  assert.deepEqual(prActionOf(view({ check: 'failure', reviews: [review({ user: 'ollie-admin' })] })), { kind: 'fix-round', trigger: 'ci', text: '' })
})
test('Olli approval with a check stuck missing for 25 h flags when unflagged, waits when flagged', () => {
  const v = view({ check: 'missing', pushedAt: hoursAgo(25), reviews: [review({ user: 'ollie-admin' })] })
  assert.equal(kind(v), 'flag')
  assert.equal(kind({ ...v, flagged: true }), 'wait')
})
test('review times compare as instants, not strings', () => {
  // 11:00-05:00 = 16:00Z, later than 12:00Z although it sorts lower as a string
  const v = view({ reviews: [
    review({ state: 'REQUEST_CHANGES', body: 'old', submittedAt: '2026-12-16T12:00:00Z' }),
    review({ submittedAt: '2026-12-16T11:00:00-05:00' }),
  ] })
  assert.equal(kind(v), 'merge')
})
test('comment times compare as instants against pushedAt', () => {
  // 12:30+02:00 = 10:30Z, before the 11:00Z push although it sorts higher as a string
  const v = view({ pushedAt: '2026-12-16T11:00:00Z', comments: [comment({ createdAt: '2026-12-16T12:30:00+02:00' })] })
  assert.equal(kind(v), 'wait')
})
test('no required checks: Olli is asked at once, whatever agy says', () => {
  const gate = { contexts: [], agy: true }
  for (const v of [view({ gate, check: 'missing' }), view({ gate, check: 'missing', reviews: [review()] }), view({ gate, reviews: [review()] }), view({ gate, check: 'missing', reviews: [review({ user: 'ollie-admin' })] })]) {
    const a = prActionOf(v)
    assert.equal(a.kind, 'flag')
    assert.match((a as { reason: string }).reason, /no required checks.*by hand/)
  }
  assert.equal(kind(view({ gate, check: 'missing', flagged: true })), 'wait')
})
test('no agy workflow: Olli is asked at once, and only his approval merges', () => {
  const gate = { contexts: ['CI'], agy: false }
  const a = prActionOf(view({ gate, reviews: [review()] }))
  assert.equal(a.kind, 'flag')
  assert.match((a as { reason: string }).reason, /no agy review workflow/)
  assert.equal(kind(view({ gate })), 'flag')
  assert.equal(kind(view({ gate, flagged: true, reviews: [review()] })), 'wait')
  assert.equal(kind(view({ gate, flagged: true, reviews: [review({ user: 'ollie-admin' })] })), 'merge')
})
