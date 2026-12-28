#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// security-run: the security bot's run, as secbot. The runner starts it three times a day
// (`sudo -n -u secbot /usr/local/bin/security-run [--scan|--dry-run]`), and a fourth time late on Wednesdays. It advances
// the bot's open PRs, checks that merged fixes reached the sites, scans for advisories on the first run of a UTC day at or
// after 03:00 and on the first run after 22:00 UTC on a Wednesday, and sends one summary.
// The OS side (checkouts, Claude stages, Composer, lock, cleanup) is in workspace.ts.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { keyOf, type Advisory } from './audit.ts'
import { movesOf, prBodyOf, prTitleOf, roundBrief, scanBrief } from './brief.ts'
import { forgejo } from './forgejo.ts'
import { blockedBy, imagePass, mergedLine, messageOf, rereadMarks, type ImageCtx, type ImageDeps, type ImageForge } from './image-run.ts'
import { imageReport, imageScan } from './image-scan.ts'
import { ImageState } from './image-state.ts'
import { hcPing, ntfy, summaryOf, type RunReport } from './notify.ts'
import { registry } from './registry.ts'
import { kubectlJson, kubectlRaw, rolloutStateOf, siteImageOf } from './rollout.ts'
import { prActionOf, viewOf, type CommentView, type PrAction, type ReviewView } from './rules.ts'
import { scanImage } from './scan.ts'
import { AGY, BOT, OLLI, OWNER, SITES, type Site } from './sites.ts'
import { SeenLog, type PrRecord } from './state.ts'
import { reviewItemsOf } from './gate.ts'
import { CWD, FORGEJO, STATE_DB, assertUser, attemptFix, auditAt, branchHeadOf, checkoutOf, cleanupOld, secret, stampOf, takeLock, type Checkout } from './workspace.ts'

const NTFY_URL = 'https://ntfy.vaderrp.com/alerts'
// A brake on a site that keeps getting new PRs (a fix that never sticks), not a budget: each site gets its own.
const MAX_NEW_PRS_PER_SITE = 3
const POLL_EVERY = 3 * 60_000
const POLL_FOR = 90 * 60_000
const ROLLOUT_BUDGET = 45 * 60_000
const SHA = /^[0-9a-f]{40}$/

type Mode = 'scan' | 'advance' | 'dry-run'
type Forge = Pick<ReturnType<typeof forgejo>, 'raw' | 'openPulls' | 'pull' | 'reviews' | 'reviewComments' | 'comments' | 'gate' | 'check' | 'failedJobLog' | 'createPull' | 'merge' | 'requestReview' | 'comment' | 'close'> & ImageForge
/**
 * Extra fields in the record's JSON: the Olli changes request whose fix round found no fix (not run again), and the head
 * whose merge Forgejo refused (flagged once).
 */
type Rec = PrRecord & { olliNoFix?: string; mergeRefusedFor?: string }

export interface RunDeps {
  sites: Site[]
  forgejo: Forge
  seen: SeenLog
  now(): Date
  sleep(ms: number): Promise<void>
  lock(): (() => void) | null // null: another run holds it
  cleanup(): void
  hc(suffix: '' | '/start' | '/fail'): Promise<void>
  ntfy(msg: { title: string; body: string; priority: number }): Promise<void>
  audit(site: Site, ref: string): Promise<Advisory[]>
  checkout(site: Site, rev: string): Promise<Checkout | { cannotFix: string }>
  branchHead(site: Site, branch: string): Promise<string | null>
  rollout(site: Site, shortSha: string): 'done' | 'pending' | 'failed'
  images: ImageDeps
  log(line: string): void
}

/**
 * The scan a run at `now` owes: the day's, from 03:00 UTC, and on Wednesdays from 22:00 UTC a second one, after
 * Drupal's security release window (16:00-22:00 UTC: contrib every Wednesday, core on the third). Null before 03:00.
 */
export function scanSlotOf(now: Date): string | null {
  const day = now.toISOString().slice(0, 10), hour = now.getUTCHours()
  if (hour < 3) return null
  return now.getUTCDay() === 3 && hour >= 22 ? `${day} late` : day
}

export function modeOf(argv: string[], now: Date, scanned: (slot: string) => boolean): Mode {
  if (argv.length === 0) {
    const slot = scanSlotOf(now)
    return slot !== null && !scanned(slot) ? 'scan' : 'advance'
  }
  if (argv.length === 1 && argv[0] === '--scan') return 'scan'
  if (argv.length === 1 && argv[0] === '--dry-run') return 'dry-run'
  throw new Error('usage: security-run [--scan | --dry-run]')
}

const repoOf = (site: Site) => `${OWNER}/${site.repo}`
const urlOf = (site: Site, n: number) => `${FORGEJO}/${repoOf(site)}/pulls/${n}`
const idsOf = (a: Advisory[]) => [...new Set(a.map(x => x.advisoryId))].join(', ')
/** Model-written text going into a PR comment or the summary: one line, short, in a code span (no mentions or links). */
const quoted = (s: string) => `\`${s.replace(/\s+/g, ' ').trim().replace(/`/g, "'").slice(0, 300)}\``

interface Ctx extends ImageCtx {
  mode: Mode; deps: RunDeps; broken: boolean
  acted: Set<string> // PRs this run already fixed, flagged, merged or re-requested
  stuck: Set<string> // PRs whose fix round threw in this run: not tried again until the next run
}

function problem(ctx: Ctx, what: string, e: unknown): void {
  const line = `${what}: ${messageOf(e)}`
  if (!ctx.report.errors.includes(line)) ctx.report.errors.push(line)
  ctx.broken = true
  ctx.deps.log(line)
}

export async function run(mode: Mode, deps: RunDeps): Promise<RunReport> {
  const report: RunReport = { mode, merged: [], opened: [], waiting: [], flagged: [], handedOff: [], noFix: [], rebuilt: [], rolloutFailed: [], usageLimit: false, errors: [] }
  // The lock comes first: a run that finds it held leaves no trace, not even a Healthchecks ping.
  const release = deps.lock()
  if (!release) {
    deps.log('another run holds the lock')
    return report
  }
  try {
    return await underLock(mode, deps, report)
  } finally {
    release()
  }
}

/** The run itself, to its last ping: a second run before the summary is marked as told would repeat it. */
async function underLock(mode: Mode, deps: RunDeps, report: RunReport): Promise<RunReport> {
  const ctx: Ctx = { mode, deps, report, dry: mode === 'dry-run', broken: false, waiting: [], notes: [], acted: new Set(), stuck: new Set(), told: [], open: new Set(), covers: [], notMerged: new Set(), firstSites: new Map(), audits: new Map(), outcomes: [], problem: (what, e) => problem(ctx, what, e) }
  try {
    await deps.hc('/start')
    if (!ctx.dry) {
      try { deps.cleanup() } catch (e) { problem(ctx, 'cleanup', e) }
    }
    if (ctx.dry) await rereadMarks(ctx)
    let more = await pass(ctx)
    if (mode !== 'advance') await scan(ctx)
    // Every run does the images: they cost no model time, and Monday's builds are to go out the same day.
    if (await imagePass(ctx)) more = true
    await imageScan(ctx)
    more ||= report.opened.length > 0 || report.rebuilt.length > 0
    // Poll while a PR waits on agy or CI (not on Olli) or a rollout is still within its budget.
    if (!ctx.dry) {
      const until = deps.now().getTime() + POLL_FOR
      while (more && deps.now().getTime() + POLL_EVERY <= until) {
        await deps.sleep(POLL_EVERY)
        more = await pass(ctx)
        if (await imagePass(ctx)) more = true
      }
    }
  } catch (e) {
    problem(ctx, 'run', e)
  }
  try { imageReport(ctx) } catch (e) { problem(ctx, 'image report', e) }
  report.waiting = [...ctx.waiting, ...ctx.notes]
  try {
    await deps.ntfy(summaryOf(report))
    // Only now: marked before, what a failed send held would never be told.
    if (!ctx.dry) {
      deps.images.state.markTold(ctx.told)
      deps.images.state.forgetGone(ctx.open, key => ctx.covers.some(covers => covers(key)))
    }
  } catch (e) {
    deps.log(`summary not sent, or not marked as sent: ${messageOf(e)}`)
    ctx.broken = true
  }
  await deps.hc(ctx.broken ? '/fail' : '')
  return report
}

/** Advance every open PR once, then check unverified merges. True when another poll round is worth it. */
async function pass(ctx: Ctx): Promise<boolean> {
  ctx.waiting = []
  let more = false
  for (const site of ctx.deps.sites) {
    const rec = ctx.deps.seen.openPr(site.repo)
    if (!rec) continue
    try {
      if (await advance(ctx, site, rec)) more = true
    } catch (e) {
      problem(ctx, `${site.repo}#${rec.number}`, e)
    }
  }
  return (await verify(ctx)) || more
}

/** A fix round pushed but the run ended before recording it: record it as the round would have. */
async function adoptPendingPush(ctx: Ctx, site: Site, rec: Rec, headSha: string): Promise<Rec> {
  const { seen } = ctx.deps
  const p = seen.pendingPush(site.repo)
  if (!p || p.branch !== rec.branch) return rec
  let next = rec
  if (headSha === p.head) {
    // The record may already be saved (the review request failed after it): then only the request is redone.
    const olli = rec.state === 'flagged'
    if (rec.pushedHead !== p.head) {
      next = { ...rec, pushedHead: p.head, pushedAt: ctx.deps.now().toISOString(), fixRounds: rec.fixRounds + (olli ? 0 : 1) }
      seen.savePr(next)
    }
    await ctx.deps.forgejo.requestReview(repoOf(site), rec.number, olli ? OLLI : AGY)
  }
  seen.setPendingPush(site.repo, null)
  return next
}

async function advance(ctx: Ctx, site: Site, rec: Rec): Promise<boolean> {
  const { deps, report, dry } = ctx
  const fj = deps.forgejo, repo = repoOf(site), tag = `${site.repo}#${rec.number}`
  const pull = await fj.pull(repo, rec.number)
  if (rec.merging && pull.state === 'open') { // the merge asked for earlier didn't land
    rec = { ...rec, merging: undefined }
    if (!dry) deps.seen.savePr(rec)
  }
  if (!dry) rec = await adoptPendingPush(ctx, site, rec, pull.headSha)
  // Read on every pass: a gate that was removed stops merging too.
  const gate = pull.state === 'open' ? await fj.gate(repo) : { contexts: [], agy: false }
  const [reviews, comments, check] = pull.state === 'open'
    ? await Promise.all([fj.reviews(repo, rec.number), fj.comments(repo, rec.number), fj.check(repo, pull.headSha, gate.contexts)])
    : [[], [], 'missing' as const]
  const action = prActionOf(viewOf(rec, pull, reviews, comments, gate, check, deps.now()))
  if (['rerequest-agy', 'flag', 'merge', 'fix-round'].includes(action.kind)) ctx.acted.add(tag)
  switch (action.kind) {
    case 'wait':
      ctx.waiting.push(rec.state === 'flagged' ? `${tag} (on Olli)` : tag)
      return rec.state !== 'flagged'
    case 'rerequest-agy':
      if (dry) {
        ctx.waiting.push(`${tag} (would re-request agy)`)
        return false
      }
      await fj.requestReview(repo, rec.number, AGY)
      deps.seen.savePr({ ...rec, agyRerequestedFor: pull.headSha })
      ctx.waiting.push(tag)
      return true
    case 'flag':
      await flag(ctx, site, rec, action.reason)
      return false
    case 'merge':
      return merge(ctx, site, rec, pull.headSha, action.by)
    case 'merged':
      // Merged by hand, or by a run that ended before recording it: the PR's findings are merged all the same.
      if (!dry) {
        const now = deps.now()
        deps.seen.savePr({ ...rec, state: 'merged', merging: undefined, mergedSha: pull.mergeSha, mergedAt: now.toISOString() })
        deps.seen.mark(deps.seen.openKeysOf(site.repo, rec.number), 'merged', now, { pr: rec.number })
      }
      report.merged.push(mergedLine(tag, pull))
      return false
    case 'closed':
      // Closed by hand: the PR's findings are handed off for 30 days.
      if (!dry) {
        deps.seen.mark(deps.seen.openKeysOf(site.repo, rec.number), 'handed-off', deps.now(), { pr: rec.number })
        deps.seen.savePr({ ...rec, state: 'closed' })
      }
      deps.log(`${tag} was closed by hand; its advisories are handed off`)
      report.handedOff.push(tag)
      return false
    case 'fix-round':
      return fixRound(ctx, site, rec, pull.headSha, action, reviews, comments)
  }
}

async function flag(ctx: Ctx, site: Site, rec: Rec, reason: string): Promise<void> {
  const tag = `${site.repo}#${rec.number}`, url = urlOf(site, rec.number)
  if (ctx.dry) {
    ctx.report.flagged.push(`${tag} (would flag): ${reason} ${url}`)
    return
  }
  const fj = ctx.deps.forgejo, repo = repoOf(site)
  // Saved first: a run that dies after the comment must not flag (and comment) again.
  ctx.deps.seen.savePr({ ...rec, state: 'flagged' })
  ctx.report.flagged.push(`${tag}: ${reason} ${url}`)
  await fj.requestReview(repo, rec.number, OLLI)
  await fj.comment(repo, rec.number, `@${OLLI} ${reason}`)
}

async function merge(ctx: Ctx, site: Site, rec: Rec, headSha: string, by: 'olli' | 'agy'): Promise<boolean> {
  const { deps, report } = ctx
  const tag = `${site.repo}#${rec.number}`, repo = repoOf(site)
  // A package that moved repository merges only on Olli's approval. Checked here, on the head that would merge, so no
  // path to agy's approval (a fix round, a run that died before flagging) gets past it.
  if (by === 'agy') {
    const [before, after] = await Promise.all([deps.forgejo.raw(repo, 'composer.lock', 'main'), deps.forgejo.raw(repo, 'composer.lock', headSha)])
    const items = reviewItemsOf(JSON.parse(before), JSON.parse(after))
    if (items.length) {
      await flag(ctx, site, rec, needsOlli(items))
      return false
    }
  }
  // An image change is rolling out there, or failed to: two changes in one rollout couldn't be told apart.
  const block = blockedBy(ctx, [site.namespace], 'composer')
  if (block) {
    ctx.waiting.push(`${tag} (approved; waits for ${block.why})`)
    return block.soon
  }
  if (ctx.dry) {
    report.merged.push(`${tag} (would merge)`)
    return false
  }
  // Marked first: if the answer is lost, no image change may merge until the PR was read again.
  deps.seen.savePr({ ...rec, merging: deps.now().toISOString() })
  let after: Awaited<ReturnType<Forge['pull']>> | null = null, said = tag
  try {
    await deps.forgejo.merge(repo, rec.number, headSha)
  } catch (e) {
    // A refusal (4xx: a conflict with main, branch protection) needs a person; a server error or no answer is an
    // error, retried next run. But Forgejo also answers 4xx for a PR that is merged already, or whose merge landed and
    // whose branch it couldn't delete, so only the PR tells. When it can't be read, the mark stays.
    const status = /HTTP (4\d\d)\b/.exec(messageOf(e))?.[1]
    after = await deps.forgejo.pull(repo, rec.number).catch(() => null)
    if (after?.state !== 'merged') {
      if (!status || !after) throw e
      deps.seen.savePr(rec) // it didn't land: the mark goes
      if (after.state === 'closed') return true // the next pass deals with that
      if (rec.mergeRefusedFor === headSha) ctx.waiting.push(`${tag} (Forgejo refused the merge again: HTTP ${status})`)
      else await flag(ctx, site, { ...rec, mergeRefusedFor: headSha }, `Approved and green, but Forgejo refused the merge (HTTP ${status}).`)
      return false
    }
    said = mergedLine(tag, after)
  }
  after ??= await deps.forgejo.pull(repo, rec.number).catch(() => null)
  const now = deps.now()
  deps.seen.savePr({ ...rec, state: 'merged', mergedSha: after?.mergeSha ?? null, mergedAt: now.toISOString() })
  deps.seen.mark(deps.seen.openKeysOf(site.repo, rec.number), 'merged', now, { pr: rec.number })
  report.merged.push(said)
  return false
}

async function fixRound(ctx: Ctx, site: Site, rec: Rec, headSha: string, action: Extract<PrAction, { kind: 'fix-round' }>, reviews: ReviewView[], comments: CommentView[]): Promise<boolean> {
  const { deps, report } = ctx
  const fj = deps.forgejo, repo = repoOf(site), tag = `${site.repo}#${rec.number}`
  const what = `${action.trigger} fix round`
  if (ctx.dry) {
    ctx.waiting.push(`${tag} (would run a ${what})`)
    return false
  }
  if (report.usageLimit) {
    ctx.waiting.push(`${tag} (${what} after the usage limit)`)
    return false
  }
  if (ctx.stuck.has(tag)) {
    ctx.waiting.push(`${tag} (${what} failed earlier in this run)`)
    return false
  }
  try {
    const since = (c: CommentView) => Date.parse(c.createdAt) > Date.parse(rec.pushedAt)
    const bodies = (user: string) => comments.filter(c => c.user === user && since(c)).map(c => c.body)
    // A review's findings are partly inline comments: each follows the review's body as `path:line` and its text.
    const withInline = async (r: ReviewView) => [r.body, ...(await fj.reviewComments(repo, rec.number, r.id)).map(c => `${c.path}:${c.line}\n${c.body}`)]
    const reviewTexts = async (rs: ReviewView[]) => (await Promise.all(rs.map(withInline))).flat()
    const olliReview = reviews.filter(r => r.user === OLLI && r.submittedAt === action.submittedAt)
    const text =
      action.trigger === 'ci' ? await fj.failedJobLog(repo, headSha)
      : action.trigger === 'agy' ? [...await reviewTexts(reviews.filter(r => r.user === AGY && !r.dismissed && r.commitId === headSha)), ...bodies(AGY)].filter(Boolean).join('\n\n')
      : [...(olliReview.length ? await reviewTexts(olliReview) : [action.text]), ...bodies(OLLI)].filter(Boolean).join('\n\n')
    // R4: the round's advisories are main's current ones.
    const advisories = await deps.audit(site, 'main')
    const r = await attemptFix(site, headSha, roundBrief(site, advisories, { kind: action.trigger, text }), deps)
    if (r.kind === 'usage-limit') {
      report.usageLimit = true
      return false
    }
    const olli = action.trigger === 'olli'
    if (r.kind === 'cannot-fix') {
      await flag(ctx, site, olli ? { ...rec, olliNoFix: action.submittedAt } : rec, `A ${what} found no fix: ${quoted(r.reason)}`)
      return false
    }
    const head = r.checkout.commit(prTitleOf(r.moves, advisories))
    deps.seen.setPendingPush(site.repo, { branch: rec.branch, head })
    r.checkout.push(rec.branch)
    // An Olli round leaves the PR with Olli (flagged), so it never drifts to agy's 24-hour flag.
    deps.seen.savePr({ ...rec, state: olli ? 'flagged' : rec.state, pushedHead: head, pushedAt: deps.now().toISOString(), packages: r.moves.map(m => m.package), fixRounds: rec.fixRounds + (olli ? 0 : 1) })
    await fj.requestReview(repo, rec.number, olli ? OLLI : AGY)
    deps.seen.setPendingPush(site.repo, null)
    ctx.waiting.push(olli ? `${tag} (on Olli)` : tag)
    return !olli
  } catch (e) {
    ctx.stuck.add(tag)
    throw e
  }
}

/** Rollouts of merged fixes. True while one is still pending within its 45 minutes. */
async function verify(ctx: Ctx): Promise<boolean> {
  const { deps, report, dry } = ctx
  let pending = false
  for (let rec of deps.seen.unverifiedMerges() as Rec[]) {
    const site = deps.sites.find(s => s.repo === rec.site)
    if (!site) continue
    const tag = `${site.repo}#${rec.number}`
    const save = (r: Rec) => { if (!dry) deps.seen.savePr(r) }
    try {
      if (!rec.mergedSha) {
        // The merge commit wasn't known when the merge was recorded: ask again before judging.
        const pull = await deps.forgejo.pull(repoOf(site), rec.number)
        if (pull.state !== 'merged') continue
        if (pull.mergeSha) save((rec = { ...rec, mergedSha: pull.mergeSha }))
      }
      if (!rec.mergedSha || !SHA.test(rec.mergedSha)) {
        report.rolloutFailed.push(`${tag}: no merge commit to look for`)
        save({ ...rec, rolloutChecked: true })
        continue
      }
      const now = deps.now()
      const state = deps.rollout(site, rec.mergedSha.slice(0, 7))
      if (state === 'pending') {
        const since = Date.parse(rec.mergedAt ?? '')
        if (Number.isNaN(since)) save({ ...rec, mergedAt: now.toISOString() }) // the budget starts now
        if (Number.isNaN(since) || now.getTime() - since <= ROLLOUT_BUDGET) {
          pending = true
          ctx.waiting.push(`${tag} (rollout)`)
          continue
        }
      }
      if (state !== 'done') {
        report.rolloutFailed.push(`${tag}: ${state === 'failed' ? 'drupal-init failed on the new image' : 'not rolled out 45 minutes after the merge'}`)
        save({ ...rec, rolloutChecked: true })
        continue
      }
      const left = await deps.audit(site, 'main')
      if (left.length) report.noFix.push(`${tag}: main still has ${idsOf(left)} after the merge`)
      save({ ...rec, rolloutChecked: true })
    } catch (e) {
      problem(ctx, `${tag} rollout`, e)
    }
  }
  return pending
}

async function scan(ctx: Ctx): Promise<void> {
  const { deps, report, dry } = ctx
  const now = deps.now(), today = now.toISOString().slice(0, 10)
  let complete = true
  for (const site of deps.sites) {
    try {
      const advisories = await deps.audit(site, 'main')
      ctx.audits.set(site.repo, advisories)
      advisories.forEach(a => ctx.open.add(toldKeyOf(a)))
      ctx.covers.push(key => key.startsWith(`composer|${site.repo}|`))
      if ((await resumePending(ctx, site, advisories)) !== 'none') continue
      if (!deps.seen.due(advisories, now).length) continue
      const open = deps.seen.openPr(site.repo)
      if (open?.state === 'pr-open') continue
      // A PR flagged (or otherwise acted on) earlier in this run isn't superseded in the same run.
      if (open && ctx.acted.has(`${site.repo}#${open.number}`)) {
        ctx.notes.push(`${site.repo} (its PR was acted on in this run)`)
        continue
      }
      if (deps.seen.newPrsOn(site.repo, today) >= MAX_NEW_PRS_PER_SITE) {
        ctx.notes.push(`${site.repo} (over its daily PR cap)`)
        continue
      }
      if (report.usageLimit) {
        complete = false
        continue
      }
      if (dry) {
        report.opened.push(`${site.repo} (would fix ${idsOf(advisories)})`)
        continue
      }
      if ((await openFix(ctx, site, advisories, open)) === 'usage-limit') complete = false
    } catch (e) {
      problem(ctx, site.repo, e)
      complete = false
    }
  }
  // Only a whole scan counts: otherwise the next run scans again.
  if (complete && ctx.mode === 'scan') deps.seen.markScanned(scanSlotOf(now) ?? today)
}

const needsOlli = (items: string[]) => `This fix needs your review before it merges: ${items.join('; ')}.`

/** Apart from the image lane's keys, which have as many parts. */
const toldKeyOf = (a: Advisory) => `composer|${keyOf(a)}`

function noFix(ctx: Ctx, site: Site, advisories: Advisory[], reason: string): void {
  ctx.deps.seen.mark(advisories.map(keyOf), 'no-fix', ctx.deps.now(), { reason: reason.slice(0, 1000) })
  // Named once while it lasts, whatever the model's reason: that is worded anew at every try.
  const news = advisories.map(toldKeyOf).filter(key => !ctx.deps.images.state.wasTold(key, 'no-fix'))
  if (!news.length) return ctx.deps.log(`${site.repo}: still no fix: ${quoted(reason)}`)
  ctx.told.push(...news.map(key => ({ key, what: 'no-fix' })))
  ctx.report.noFix.push(`${site.repo}: ${quoted(reason)}`)
}

async function openFix(ctx: Ctx, site: Site, advisories: Advisory[], old: Rec | undefined): Promise<'opened' | 'no-fix' | 'usage-limit'> {
  const { deps, report } = ctx
  const r = await attemptFix(site, 'main', scanBrief(site, advisories), deps)
  if (r.kind === 'usage-limit') {
    report.usageLimit = true
    return 'usage-limit'
  }
  if (r.kind === 'cannot-fix') {
    noFix(ctx, site, advisories, r.reason)
    return 'no-fix'
  }
  const title = prTitleOf(r.moves, advisories)
  const branch = `security/${site.repo}-${stampOf(deps.now())}`
  const head = r.checkout.commit(title)
  deps.seen.setPendingPush(site.repo, { branch, head })
  r.checkout.push(branch)
  const n = await deps.forgejo.createPull(repoOf(site), branch, title, prBodyOf(advisories, r.moves, r.rationale))
  const rec = await recordOpened(ctx, site, n, branch, head, advisories, old, r.moves.map(m => m.package))
  if (r.review.length) await flag(ctx, site, rec, needsOlli(r.review))
  return 'opened'
}

/** A push the last run made for a new PR but didn't record (Review Focus 5): open or adopt its PR, never a second one. */
async function resumePending(ctx: Ctx, site: Site, advisories: Advisory[]): Promise<'none' | 'opened' | 'no-fix'> {
  const { deps, report } = ctx
  const fj = deps.forgejo, repo = repoOf(site)
  const p = deps.seen.pendingPush(site.repo)
  const open = deps.seen.openPr(site.repo)
  if (!p || p.branch === open?.branch) return 'none' // none, or a fix round's push (advance adopts those)
  if (ctx.dry) {
    report.opened.push(`${site.repo} (would open the PR for ${p.branch})`)
    return 'opened'
  }
  let n = (await fj.openPulls(repo, BOT)).find(x => x.branch === p.branch)?.number
  if (n === undefined) {
    if ((await deps.branchHead(site, p.branch)) !== p.head) {
      deps.seen.setPendingPush(site.repo, null) // the push never landed: start over
      return 'none'
    }
    const [before, after] = await Promise.all([fj.raw(repo, 'composer.lock', 'main'), fj.raw(repo, 'composer.lock', p.head)])
    const moves = movesOf(JSON.parse(before), JSON.parse(after))
    if (!moves.length) {
      deps.seen.setPendingPush(site.repo, null)
      noFix(ctx, site, advisories, 'no version change')
      return 'no-fix'
    }
    n = await fj.createPull(repo, p.branch, prTitleOf(moves, advisories), prBodyOf(advisories, moves, ''))
  }
  await recordOpened(ctx, site, n, p.branch, p.head, advisories, open)
  return 'opened'
}

async function recordOpened(ctx: Ctx, site: Site, n: number, branch: string, head: string, advisories: Advisory[], old: Rec | undefined, packages?: string[]): Promise<Rec> {
  const { deps } = ctx
  const now = deps.now()
  const rec: Rec = { site: site.repo, number: n, branch, state: 'pr-open', fixRounds: 0, agyRerequestedFor: null, pushedHead: head, pushedAt: now.toISOString(), openedAt: now.toISOString(), mergedSha: null, rolloutChecked: false, packages }
  deps.seen.savePr(rec)
  deps.seen.mark(advisories.map(keyOf), 'pr-open', now, { pr: n })
  deps.seen.setPendingPush(site.repo, null)
  ctx.report.opened.push(`${site.repo}#${n}`)
  // A PR flagged to Olli doesn't block the site: the new one carries every open advisory.
  if (old?.state === 'flagged' && old.number !== n) {
    await deps.forgejo.comment(repoOf(site), old.number, `Superseded by #${n}, which carries every open advisory on the site.`)
    await deps.forgejo.close(repoOf(site), old.number)
    deps.seen.savePr({ ...old, state: 'closed' })
  }
  return rec
}

function realRollout(site: Site, shortSha: string): 'done' | 'pending' | 'failed' {
  const deploy = kubectlJson(['-n', site.namespace, 'get', 'deployment', site.deployment])
  const pods = kubectlJson(['-n', site.namespace, 'get', 'pods']).items ?? []
  return rolloutStateOf(deploy, pods, shortSha)
}

const SITE_OVERVIEW = '/api/v1/namespaces/tools/services/http:site-overview:8080/proxy/bot'

/** The CVEs NVD lists for a version. A refusal throws: it never reads as "no CVEs". */
export function parseNvd(json: string, product: string, version: string): string[] {
  const doc = JSON.parse(json)
  if (doc?.product !== product || doc.version !== version || !Array.isArray(doc.cves) || doc.cves.some((c: unknown) => typeof c !== 'string')) throw new Error(`site-overview's NVD answer for ${product} ${version} is unreadable`)
  return doc.cves
}

function realImages(state: ImageState): ImageDeps {
  const { tags, digest } = registry()
  const nvd = new Map<string, string[]>()
  return {
    state, tags, digest,
    findings: async () => kubectlRaw(`${SITE_OVERVIEW}/findings`),
    async nvd(product, version) {
      const query = new URLSearchParams({ product, version }).toString()
      const known = nvd.get(query) ?? parseNvd(kubectlRaw(`${SITE_OVERVIEW}/nvd?${query}`), product, version)
      nvd.set(query, known)
      return known
    },
    scan: ref => scanImage(ref),
    pods: namespace => kubectlJson(['-n', namespace, 'get', 'pods']).items ?? [],
    deployments: namespace => kubectlJson(['-n', namespace, 'get', 'deployments']).items ?? [],
    siteImage: site => siteImageOf(kubectlJson(['-n', site.namespace, 'get', 'deployment', site.deployment])),
  }
}

async function main(argv: string[]): Promise<number> {
  process.chdir(CWD) // sudo keeps the runner's working directory, which secbot (so its podman) can't enter
  assertUser('secbot')
  const token = secret('forgejo-token'), ntfyToken = secret('ntfy-token'), hcUrl = secret('hc-url')
  const fj = forgejo(FORGEJO, token)
  const seen = new SeenLog(STATE_DB), images = new ImageState(STATE_DB)
  try {
    const now = new Date()
    const mode = modeOf(argv, now, slot => seen.scannedOn(slot))
    const report = await run(mode, {
      sites: SITES,
      forgejo: fj,
      seen,
      now: () => new Date(),
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      lock: () => takeLock(),
      cleanup: () => cleanupOld(new Date()),
      hc: suffix => hcPing(hcUrl, suffix),
      ntfy: m => ntfy(NTFY_URL, ntfyToken, { ...m, tags: 'shield,drupal' }),
      audit: (site, ref) => auditAt(fj.raw, site, ref),
      checkout: (site, rev) => checkoutOf(site, rev, { token, now: new Date() }),
      branchHead: async (site, branch) => branchHeadOf(site, branch, token),
      rollout: realRollout,
      images: realImages(images),
      log: line => process.stderr.write(`security-run: ${line}\n`),
    })
    const s = summaryOf(report)
    process.stdout.write(`${s.title}\n${s.body}\n`)
    return report.errors.length ? 1 : 0
  } finally {
    images.close()
    seen.close()
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(c => process.exit(c), e => { process.stderr.write(`security-run: ${messageOf(e)}\n`); process.exit(1) })
}
