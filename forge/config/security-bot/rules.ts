import { AGY, BOT, KONFLATE, OLLI } from './sites.ts'

export interface ReviewView { id: number; user: string; state: 'APPROVED' | 'REQUEST_CHANGES' | 'COMMENT' | 'REQUEST_REVIEW'; commitId: string; body: string; submittedAt: string; dismissed: boolean }
export interface CommentView { user: string; body: string; createdAt: string }
/** What `main` asks of a merge: its required checks (none without protection), and whether agy reviews the repo's PRs. */
export interface Gate { contexts: string[]; agy: boolean }
export interface PrView {
  state: 'open' | 'closed' | 'merged'; headSha: string; pushedHead: string; pushedAt: string
  check: 'success' | 'failure' | 'error' | 'pending' | 'missing'
  reviews: ReviewView[]; comments: CommentView[]
  flagged: boolean; fixRounds: number; agyRerequestedFor: string | null; now: string
  base: string // the branch the PR merges into
  gate: Gate // main's
  olliNoFix?: string | null // submittedAt of the Olli changes request whose fix round found no fix
}
/** What the bot remembers of a PR it opened, as far as these rules go. */
export interface PrMemory { state: string; pushedHead: string; pushedAt: string; fixRounds: number; agyRerequestedFor: string | null; olliNoFix?: string }
export type PrAction =
  | { kind: 'merge'; by: 'olli' | 'agy' } | { kind: 'wait' } | { kind: 'closed' } | { kind: 'merged' }
  | { kind: 'rerequest-agy' } | { kind: 'flag'; reason: string }
  | { kind: 'fix-round'; trigger: 'agy' | 'ci' | 'olli'; text: string; submittedAt?: string } // submittedAt: the Olli review's

export const STILL_LOOK_MARK = 'Approved only so the earlier "Changes required" no longer holds the merge'
const MAX_FIX_ROUNDS = 3
const DAY_MS = 24 * 3600 * 1000

/** The PR as the rules see it: the agy notice a re-request answered is old news. */
export function viewOf(rec: PrMemory, pull: { state: PrView['state']; headSha: string; base: string }, reviews: ReviewView[], comments: CommentView[], gate: Gate, check: PrView['check'], now: Date): PrView {
  let all = comments
  if (rec.agyRerequestedFor === pull.headSha) {
    const answered = all
      .filter(c => c.user === AGY && Date.parse(c.createdAt) > Date.parse(rec.pushedAt))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0]
    all = all.filter(c => c !== answered)
  }
  return {
    state: pull.state, headSha: pull.headSha, pushedHead: rec.pushedHead, pushedAt: rec.pushedAt, base: pull.base, gate, check, reviews, comments: all,
    flagged: rec.state === 'flagged', fixRounds: rec.fixRounds, agyRerequestedFor: rec.agyRerequestedFor, now: now.toISOString(),
    olliNoFix: rec.olliNoFix ?? null,
  }
}

// The newest live review by `user` on the PR's current head; `states` limits which kinds count.
function latestOnHead(v: PrView, user: string, states: ReviewView['state'][]): ReviewView | undefined {
  return v.reviews
    .filter(r => r.user === user && !r.dismissed && r.commitId === v.headSha && states.includes(r.state))
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
    .at(-1)
}

const ciFailed = (v: PrView) => v.check === 'failure' || v.check === 'error'

function ciFix(v: PrView): PrAction {
  return v.fixRounds >= MAX_FIX_ROUNDS
    ? { kind: 'flag', reason: 'The required check still fails after 3 fix rounds.' }
    : { kind: 'fix-round', trigger: 'ci', text: '' }
}

// An approval whose check hasn't passed: keep waiting, but not for ever.
function approvedWaiting(v: PrView): PrAction {
  return Date.parse(v.now) - Date.parse(v.pushedAt) > DAY_MS
    ? { kind: 'flag', reason: `Approved, but the required check is ${v.check}.` }
    : { kind: 'wait' }
}

const NO_CHECKS: PrAction = { kind: 'flag', reason: "main has no required checks, so the bot won't merge this: please review it and merge it by hand." }

// Anyone but the bot, agy and Olli. Konflate comments on every homeops PR, so its comments don't count; a review by it does.
const strangerActed = (v: PrView) =>
  v.comments.some(c => ![BOT, AGY, OLLI, KONFLATE].includes(c.user)) ||
  v.reviews.some(r => ![BOT, AGY, OLLI].includes(r.user) && r.state !== 'REQUEST_REVIEW')

export function prActionOf(v: PrView): PrAction {
  if (v.state === 'closed') return { kind: 'closed' }
  if (v.state === 'merged') return { kind: 'merged' }

  // The gate is main's, so it says nothing about a merge into another branch: not even Olli's approval merges there.
  if (v.base !== 'main') return v.flagged ? { kind: 'wait' } : { kind: 'flag', reason: "The PR's base isn't main, so the bot won't merge it: please set the base back to main, or close it." }

  // Olli decides, even on a head the bot didn't push or a PR already flagged.
  const olli = latestOnHead(v, OLLI, ['APPROVED', 'REQUEST_CHANGES'])
  if (olli?.state === 'APPROVED') {
    if (v.check === 'success') return { kind: 'merge', by: 'olli' }
    if (v.flagged) return { kind: 'wait' }
    if (!v.gate.contexts.length) return NO_CHECKS
    return ciFailed(v) ? ciFix(v) : approvedWaiting(v)
  }
  if (olli?.state === 'REQUEST_CHANGES') {
    // A changes request already answered with no fix stays with Olli until he reviews again.
    // By the moment, not the text: Forgejo writes it with the offset of the day.
    return v.olliNoFix && Date.parse(olli.submittedAt) === Date.parse(v.olliNoFix) ? { kind: 'wait' } : { kind: 'fix-round', trigger: 'olli', text: olli.body, submittedAt: olli.submittedAt }
  }

  if (v.flagged) return { kind: 'wait' }

  // agy's approval merges only behind a whole gate. Without one there is nothing to wait for, so Olli is asked at once.
  if (!v.gate.contexts.length) return NO_CHECKS
  if (!v.gate.agy) return { kind: 'flag', reason: 'The repository has no agy review workflow, so this merges only on your approval.' }

  if (v.headSha !== v.pushedHead) return { kind: 'flag', reason: "The branch has a commit the bot didn't push (its head differs from the one the bot pushed)." }
  if (strangerActed(v)) return { kind: 'flag', reason: 'Someone else commented on the PR.' }

  if (ciFailed(v)) return ciFix(v)

  const agy = latestOnHead(v, AGY, ['APPROVED', 'REQUEST_CHANGES', 'COMMENT'])
  if (agy?.state === 'APPROVED') {
    if (agy.body.includes(STILL_LOOK_MARK)) return { kind: 'flag', reason: 'agy approved only to lift its earlier changes request, so a person should look.' }
    return v.check === 'success' ? { kind: 'merge', by: 'agy' } : approvedWaiting(v)
  }
  if (agy?.state === 'REQUEST_CHANGES') {
    return v.fixRounds >= MAX_FIX_ROUNDS
      ? { kind: 'flag', reason: 'agy still asks for changes after 3 fix rounds.' }
      : { kind: 'fix-round', trigger: 'agy', text: agy.body }
  }
  if (agy?.state === 'COMMENT') return { kind: 'flag', reason: 'agy says it needs a closer look.' }

  if (v.comments.some(c => c.user === AGY && Date.parse(c.createdAt) > Date.parse(v.pushedAt))) {
    return v.agyRerequestedFor === v.headSha
      ? { kind: 'flag', reason: "agy didn't review this head even after a second request." }
      : { kind: 'rerequest-agy' }
  }

  if (Date.parse(v.now) - Date.parse(v.pushedAt) > DAY_MS) return { kind: 'flag', reason: 'No verdict from agy in 24 hours.' }
  return { kind: 'wait' }
}
