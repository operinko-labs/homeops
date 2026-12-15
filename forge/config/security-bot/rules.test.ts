import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prActionOf, STILL_LOOK_MARK, type PrView, type ReviewView, type CommentView } from './rules.ts'

const NOW = '2026-12-16T12:00:00Z'
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3600e3).toISOString()
const view = (over: Partial<PrView> = {}): PrView => ({
  state: 'open', headSha: 'h1', pushedHead: 'h1', pushedAt: hoursAgo(1), check: 'success',
  reviews: [], comments: [], flagged: false, fixRounds: 0, agyRerequestedFor: null, now: NOW, ...over,
})
const review = (over: Partial<ReviewView> = {}): ReviewView => ({ user: 'agy-reviewer', state: 'APPROVED', commitId: 'h1', body: 'Looks good.', submittedAt: hoursAgo(0.5), dismissed: false, ...over })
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
test('an Olli comment does not flag', () => assert.equal(kind(view({ comments: [comment({ user: 'ollie-admin' })] })), 'wait'))
test('25 h without a verdict flags', () => assert.equal(kind(view({ pushedAt: hoursAgo(25) })), 'flag'))
test('flagged: Olli approval merges on green, waits otherwise', () => {
  const reviews = [review({ user: 'ollie-admin' })]
  assert.equal(kind(view({ flagged: true, reviews })), 'merge')
  assert.equal(kind(view({ flagged: true, reviews, check: 'pending' })), 'wait')
})
test('flagged: Olli REQUEST_CHANGES gives an olli fix round', () => {
  assert.deepEqual(prActionOf(view({ flagged: true, reviews: [review({ user: 'ollie-admin', state: 'REQUEST_CHANGES', body: 'redo' })] })), { kind: 'fix-round', trigger: 'olli', text: 'redo' })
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
