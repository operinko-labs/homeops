// The image lane's pull requests and rebuilds: open, merge, follow the rollout. Which of them are due is image-scan.ts's
// business. Everything the lane does is saved before or right after it happens, so a run may die anywhere: the next one
// picks up what it finds in the state, never by the look of a branch or a pull request.
import type { Advisory } from './audit.ts'
import type { forgejo } from './forgejo.ts'
import type { Hold, ImagePr, ImageState, PendingImagePush, Rebuild } from './image-state.ts'
import type { RunReport } from './notify.ts'
import { HARBOR, PINS, pathsOf, pinDiffProblem, refIn, type Pin } from './pins.ts'
import { healthyOn, imageRolloutOf, runsImage, tagOf } from './rollout.ts'
import { prActionOf, viewOf, type CommentView } from './rules.ts'
import type { Scan } from './scan.ts'
import { AGY, BOT, OLLI, OWNER, type Site } from './sites.ts'
import type { SeenLog } from './state.ts'
import { FORGEJO } from './workspace.ts'

const MIN = 60_000
export const DAY = 24 * 60 * MIN
export const HANDED_OFF_QUIET = 30 * DAY
const SITE_BUDGET = { ms: 45 * MIN, text: '45 minutes' }
// The chart is polled hourly, and a lab-images build waits for a runner and Harbor's scan.
const LONG_BUDGET = { ms: 120 * MIN, text: '2 hours' }
type Budget = typeof SITE_BUDGET
// drupal-init restarts twice before it succeeds on two of the sites, which looks like a failure for a few minutes. And a
// rollout can end between two runs: the next one may find a pod unready for a moment, long after its time was up.
const FAILING_FOR = 10 * MIN
const SHA = /^[0-9a-f]{40}$/

export interface ImageDeps {
  state: ImageState
  findings(): Promise<string> // site-overview's answer
  nvd(product: string, version: string): Promise<string[]>
  tags(image: string): Promise<string[]>
  digest(image: string, tag: string): Promise<string>
  scan(ref: string): Scan
  pods(namespace: string): any[]
  deployments(namespace: string): any[]
  siteImage(site: Site): string // the image a site's Deployment names now
}
export type ImageForge = Pick<ReturnType<typeof forgejo>, 'file' | 'branchHead' | 'openPulls' | 'pull' | 'changedFiles' | 'reviews' | 'comments' | 'gate' | 'check' | 'commitFiles' | 'createPull' | 'merge' | 'requestReview' | 'comment' | 'close' | 'dispatch' | 'runState'>

export interface Outcome { kind: 'acted' | 'wait' | 'ask-olli' | 'no-fix' | 'handed-off' | 'error'; why: string }

/** What this lane shares with the run around it. */
export interface ImageCtx {
  dry: boolean; report: RunReport
  waiting: string[] // rebuilt on every pass
  notes: string[] // kept for the whole run
  problem(what: string, e: unknown): void
  told: { key: string; what: string }[] // to be marked once the summary is out
  open: Set<string> // the keys of everything still open, and which keys that speaks for
  covers: ((key: string) => boolean)[]
  notMerged: Set<string> // in a dry run: pull requests marked as merging that were read again and aren't merged
  firstSites: Map<string, string> // in a dry run: the site that would get a base image first, by its ref
  audits: Map<string, Advisory[]> // by site, the Composer audits of main that this run's scan made
  outcomes: { label: string; id: string; keys: string[]; sites: string[]; outcome: Outcome }[]
  deps: { sites: Site[]; forgejo: ImageForge; seen: SeenLog; images: ImageDeps; now(): Date; log(line: string): void; rollout(site: Site, shortSha: string): 'done' | 'pending' | 'failed' }
}

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))
const refusalOf = (e: unknown) => /HTTP (4\d\d)\b/.exec(messageOf(e))?.[1]
export const nameOf = (r: { repo: string; number: number }) => `${r.repo.split('/')[1]}#${r.number}`
const urlOf = (r: { repo: string; number: number }) => `${FORGEJO}/${r.repo}/pulls/${r.number}`

export const isLab = (pin: Pin) => pin.workflow !== undefined
export const siteOf = (ctx: ImageCtx, pin: Pin): Site | undefined => (pin.path === 'Dockerfile' ? ctx.deps.sites.find(s => s.repo === pin.serves[0].site) : undefined)
export const siteRepository = (site: Site) => `${HARBOR}/${site.repo}`
export const labRepository = (pin: Pin) => `${HARBOR}/${pin.path.split('/')[0]}`
/** A lab-images variant's directory, which is also its floating tag and the start of its dated ones. */
export const variantOf = (pin: Pin) => pin.path.split('/')[1]
/** Every namespace a change of the pin rolls through: a chart release restarts all sites, whichever image moved. */
export const reachOf = (ctx: ImageCtx, pin: Pin) => ctx.deps.sites.filter(s => pin.serves.some(v => v.site === s.repo)).map(s => s.namespace)

function pinOf(rec: { pin: string }): Pin {
  const pin = PINS.find(p => p.id === rec.pin)
  if (!pin) throw new Error(`the bot's map has no ${rec.pin} any more`)
  return pin
}

/** The pin's files on main and the ref in them. */
export async function readPin(ctx: ImageCtx, pin: Pin, at = 'main'): Promise<{ files: Record<string, string>; ref: string }> {
  const files = Object.fromEntries(await Promise.all(pathsOf(pin).map(async path => [path, await ctx.deps.forgejo.file(pin.repo, path, at)] as const)))
  return { files, ref: refIn(pin, files[pin.path]) }
}

/**
 * Why nothing may merge into these namespaces now: a hold, or a change that hasn't rolled out yet. `soon` when it can end
 * within this run. The Composer lane asks about the image lane only: its own merges never held each other back.
 */
export function blockedBy(ctx: ImageCtx, namespaces: string[], asking: 'image' | 'composer' = 'image'): { why: string; soon: boolean } | null {
  const { state } = ctx.deps.images
  const [hold] = state.held(namespaces)
  if (hold) return { why: `${hold.namespace}, which is on hold`, soon: false }
  const marked = <T>(recs: T[], name: (rec: T) => string) => recs.filter(r => !ctx.notMerged.has(name(r)))
  for (const rec of asking === 'image' ? [...marked(ctx.deps.seen.merging(), r => `${r.site}#${r.number}`), ...ctx.deps.seen.unverifiedMerges()] : []) {
    const site = ctx.deps.sites.find(s => s.repo === rec.site)
    if (site && namespaces.includes(site.namespace)) return { why: `the rollout of ${rec.site}#${rec.number}`, soon: true }
  }
  for (const rec of [...marked(state.merging(), nameOf), ...state.unverified()]) {
    if (reachOf(ctx, pinOf(rec)).some(n => namespaces.includes(n))) return { why: `the rollout of ${nameOf(rec)}`, soon: true }
  }
  for (const r of state.rebuilds()) {
    if ((r.state === 'started' || r.state === 'built') && reachOf(ctx, pinOf(r)).some(n => namespaces.includes(n))) return { why: `the rebuild of ${r.pin}`, soon: true }
  }
  return null
}

/**
 * A dry run can't clear the mark of a merge that didn't land, so it finds those first: otherwise it would name blockers,
 * a pull request itself among them, that a real run doesn't have.
 */
export async function rereadMarks(ctx: ImageCtx): Promise<void> {
  const { seen, images: { state }, forgejo } = ctx.deps
  for (const rec of [...state.merging(), ...seen.merging().map(r => ({ repo: `${OWNER}/${r.site}`, number: r.number }))]) {
    try {
      if ((await forgejo.pull(rec.repo, rec.number)).state !== 'merged') ctx.notMerged.add(nameOf(rec))
    } catch (e) { ctx.problem(nameOf(rec), e) }
  }
}

/** Moves every open image pull request and rebuild on, and checks rollouts. True when another round is worth it. */
export async function imagePass(ctx: ImageCtx): Promise<boolean> {
  const { state } = ctx.deps.images
  let more = false
  const each = async <T>(items: T[], what: (item: T) => string, act: (item: T) => Promise<boolean>) => {
    for (const item of items) {
      try { if (await act(item)) more = true } catch (e) { ctx.problem(what(item), e) }
    }
  }
  await each(state.holds(), h => `the hold on ${h.namespace}`, h => checkHold(ctx, h))
  await each(state.rebuilds(), r => `the rebuild of ${r.pin}`, r => followRebuild(ctx, r))
  await each([...new Set(PINS.map(p => p.repo))].flatMap(repo => state.openPr(repo) ?? []), nameOf, rec => advance(ctx, rec))
  await each(state.unverified(), r => `${nameOf(r)} rollout`, r => followMerge(ctx, r))
  return more
}

// --- pull requests ------------------------------------------------------------------------------------------------

async function advance(ctx: ImageCtx, rec: ImagePr): Promise<boolean> {
  const { deps, dry, report } = ctx
  const fj = deps.forgejo, { state } = deps.images, { repo } = rec, name = nameOf(rec)
  const pull = await fj.pull(repo, rec.number)
  const isOpen = pull.state === 'open'
  const own = rec.merging !== undefined
  if (own && isOpen) { // the merge asked for earlier didn't land
    rec = { ...rec, merging: undefined }
    if (!dry) state.savePr(rec)
  }
  const gate = isOpen ? await fj.gate(repo) : { contexts: [], agy: false }
  const [reviews, comments, check] = isOpen
    ? await Promise.all([fj.reviews(repo, rec.number), fj.comments(repo, rec.number), fj.check(repo, pull.headSha, gate.contexts)])
    : [[], [], 'missing' as const]
  const action = prActionOf(viewOf({ ...rec, fixRounds: 0 }, pull, reviews, comments, gate, check, deps.now()))
  // Not when Olli asked for changes: his pull request stays his.
  if (isOpen && !(action.kind === 'fix-round' && action.trigger === 'olli') && (await closeOutdated(ctx, rec, pull))) return false
  switch (action.kind) {
    case 'wait':
      ctx.waiting.push(rec.state === 'flagged' ? `${name} (on Olli)` : `${name} (agy's review and the checks)`)
      return rec.state !== 'flagged'
    case 'rerequest-agy':
      ctx.waiting.push(dry ? `${name} (would re-request agy)` : name)
      if (dry) return false
      await fj.requestReview(repo, rec.number, AGY)
      state.savePr({ ...rec, agyRerequestedFor: pull.headSha })
      return true
    case 'flag':
      await flag(ctx, rec, action.reason)
      return false
    case 'fix-round':
      // Only Olli's own changes request gets here on a pull request that is already his.
      if (rec.state === 'flagged') ctx.waiting.push(`${name} (on Olli: the bot can't change an image pull request)`)
      else await flag(ctx, rec, `${{ agy: 'agy asked for changes', ci: 'A required check failed', olli: 'You asked for changes' }[action.trigger]}, and the bot has no fix round for image pull requests.`)
      return false
    case 'merge':
      // When Olli last approved this head; before any time if he didn't.
      return merge(ctx, rec, pull, action.by, Math.max(...reviews.filter(r => r.user === OLLI && r.state === 'APPROVED' && !r.dismissed && r.commitId === pull.headSha).map(r => Date.parse(r.submittedAt))), comments)
    case 'merged':
      // The bot's own merge noted where the image ran; one by hand is found later, when the image is still there.
      if (!dry) state.savePr({ ...rec, ...(!own && { namespaces: whereItRuns(ctx, pinOf(rec)) }), state: 'merged', merging: undefined, mergedSha: pull.mergeSha, mergedAt: pull.mergedAt ?? deps.now().toISOString() })
      report.merged.push(mergedLine(name, pull))
      return false
    case 'closed':
      return closed(ctx, rec)
  }
}

/** Why main has overtaken the pull request; null while it is current. */
async function outdatedWhy(ctx: ImageCtx, rec: ImagePr): Promise<string | null> {
  const pin = pinOf(rec), { files, ref } = await readPin(ctx, pin)
  if (ref !== rec.from) return 'main now pins another image than the one this replaces'
  return pin.chart && files[pin.chart] !== rec.chart ? 'another change took the chart version this one wants' : null
}

/** Closes a pull request that main has overtaken. The scan opens a new one from the current main if it still helps. */
async function closeOutdated(ctx: ImageCtx, rec: ImagePr, pull: Pull): Promise<boolean> {
  if (pull.base !== 'main' || pull.headSha !== rec.pushedHead) return false // someone else's work is on it
  const { forgejo: fj, images: { state } } = ctx.deps
  const why = await outdatedWhy(ctx, rec)
  if (!why) return false
  if (ctx.dry) {
    ctx.notes.push(`${nameOf(rec)} (would close it: ${why})`)
    return true
  }
  if (!rec.outdated) {
    await fj.comment(rec.repo, rec.number, `Closing this: ${why}. If a new image still helps, the bot opens a new pull request from the current main.`)
    state.savePr((rec = { ...rec, outdated: why }))
  }
  await fj.close(rec.repo, rec.number)
  state.savePr({ ...rec, state: 'closed' })
  ctx.notes.push(`${nameOf(rec)} (closed by the bot: ${why})`)
  return true
}

/** Closed, and not by this run: declined by a person, unless main had overtaken it. */
async function closed(ctx: ImageCtx, rec: ImagePr): Promise<boolean> {
  const why = rec.outdated ?? (await outdatedWhy(ctx, rec))
  const now = ctx.deps.now().toISOString()
  if (why) ctx.notes.push(`${nameOf(rec)} (closed, and not counted as declined: ${why})`)
  else if (ctx.dry) ctx.report.handedOff.push(declinedLine({ ...rec, closedAt: now }))
  if (!ctx.dry) ctx.deps.images.state.savePr({ ...rec, state: 'closed', merging: undefined, ...(why ? { outdated: why } : { closedAt: now }) })
  return false
}

export function declinedLine(rec: ImagePr): string {
  const until = new Date(Date.parse(rec.closedAt!) + HANDED_OFF_QUIET)
  const ids = [...new Set(rec.keys.map(k => k.slice(k.lastIndexOf('|') + 1)))].sort()
  return `${nameOf(rec)}: closed by hand, so the bot leaves ${ids.join(', ')} alone until ${until.getUTCDate()}.${until.getUTCMonth() + 1}.${until.getUTCFullYear()}`
}

async function flag(ctx: ImageCtx, rec: ImagePr, reason: string): Promise<void> {
  const { deps, report, dry } = ctx
  if (!dry) {
    // Saved first: a run that dies after the comment must not flag (and comment) again.
    deps.images.state.savePr({ ...rec, state: 'flagged' })
  }
  report.flagged.push(`${nameOf(rec)}${dry ? ' (would flag)' : ''}: ${reason} ${urlOf(rec)}`)
  if (!dry) {
    await deps.forgejo.requestReview(rec.repo, rec.number, OLLI)
    await deps.forgejo.comment(rec.repo, rec.number, `@${OLLI} ${reason}`)
  }
}

/**
 * Asks without taking the pull request out of the bot's hands: the reason may go away by itself. The comment is the
 * record of the question, so it comes last, and a run that dies before it asks again.
 */
async function askOlli(ctx: ImageCtx, rec: ImagePr, question: string): Promise<void> {
  const { deps: { forgejo: fj }, report, dry } = ctx, line = `${nameOf(rec)}${dry ? ' (would ask)' : ''}: ${question} ${urlOf(rec)}`
  if (!report.flagged.includes(line)) report.flagged.push(line)
  if (dry) return
  await fj.requestReview(rec.repo, rec.number, OLLI)
  await fj.comment(rec.repo, rec.number, `@${OLLI} ${question}`)
}

type Pull = Awaited<ReturnType<ImageForge['pull']>>

/** Why the pull request isn't exactly the change the bot scanned and pushed; null when it is. */
async function contentProblem(ctx: ImageCtx, rec: ImagePr, pull: Pull): Promise<string | null> {
  const pin = pinOf(rec), fj = ctx.deps.forgejo
  if (pull.base !== 'main') return "The pull request's base isn't main."
  if (pull.headSha !== rec.pushedHead) return "The branch has a commit the bot didn't push."
  if (!SHA.test(pull.mergeBase)) throw new Error('Forgejo gave no merge base')
  const changed = [...new Set(await fj.changedFiles(rec.repo, rec.number))]
  // Told apart from the content first: a file the head doesn't have can't be read there.
  if (changed.length !== pathsOf(pin).length || pathsOf(pin).some(p => !changed.includes(p))) return `${pinDiffProblem(pin, {}, {}, changed)}.`
  const read = async (ref: string) => Object.fromEntries(await Promise.all(pathsOf(pin).map(async p => [p, await fj.file(rec.repo, p, ref)] as const)))
  const [before, after] = await Promise.all([read(pull.mergeBase), read(pull.headSha)])
  const why = pinDiffProblem(pin, before, after, changed)
  if (why) return `${why}.`
  if (refIn(pin, after[pin.path]) !== rec.ref) return `${pin.id}: the pull request pins another image than the one the bot scanned.`
  // Two changes that both raise the version to the same number merge without a conflict, and the second never ships.
  if (pin.chart && (await fj.file(rec.repo, pin.chart, 'main')) !== before[pin.chart]) return `${pin.id}: the chart version moved on main since the pull request was opened.`
  return null
}

async function merge(ctx: ImageCtx, rec: ImagePr, pull: Pull, by: 'olli' | 'agy', olliAt: number, comments: CommentView[]): Promise<boolean> {
  const { deps, dry, report } = ctx
  const pin = pinOf(rec), name = nameOf(rec), { state } = deps.images
  const why = await contentProblem(ctx, rec, pull)
  if (why) {
    if (rec.mergeRefusedFor === pull.headSha) ctx.waiting.push(`${name} (on Olli: ${why})`)
    else await flag(ctx, { ...rec, mergeRefusedFor: pull.headSha }, `${why} The bot won't merge it: please merge it by hand, or close it.`)
    return false
  }
  const block = blockedBy(ctx, reachOf(ctx, pin))
  if (block) {
    ctx.waiting.push(`${name} (approved; waits for ${block.why})`)
    return block.soon
  }
  const site = siteOf(ctx, pin), first = site && (await firstSite(ctx, rec, pin, olliAt, comments))
  if (first && 'waits' in first) {
    ctx.waiting.push(`${name} (approved; waits for the same base image to roll out on ${first.waits})`)
    return true
  }
  if (first) {
    if (first.asked) ctx.waiting.push(`${name} (on Olli: ${first.ask})`)
    else await askOlli(ctx, rec, `${first.ask} Approve this now if it should merge here all the same: an earlier approval doesn't count.`)
    return false
  }
  if (dry) {
    if (site) ctx.firstSites.set(rec.ref, site.repo)
    report.merged.push(`${name} (would merge: ${by} approved it, the checks passed and only the pin changed)`)
    return false
  }
  // Read again now: once it's merged, nothing tells any more where the old image ran.
  const ready = { ...rec, namespaces: whereItRuns(ctx, pin) }
  // The mark goes first: if the answer is lost, nothing else may merge until the pull request was read again.
  state.savePr({ ...ready, merging: deps.now().toISOString() })
  let after: Pull | null = null, said = name
  try {
    await deps.forgejo.merge(rec.repo, rec.number, pull.headSha)
  } catch (e) {
    // Only the pull request tells: Forgejo refuses (4xx) one that is merged already too, and one whose merge landed but
    // whose branch it couldn't delete. When it can't be read, the mark stays.
    const status = refusalOf(e)
    after = await deps.forgejo.pull(rec.repo, rec.number).catch(() => null)
    if (after?.state !== 'merged') {
      if (!status || !after) throw e
      state.savePr(ready) // it didn't land: the mark goes
      if (after.state === 'closed') return true // the next pass deals with that
      if (rec.mergeRefusedFor === pull.headSha) ctx.waiting.push(`${name} (on Olli: Forgejo refused the merge again, HTTP ${status})`)
      else await flag(ctx, { ...ready, mergeRefusedFor: pull.headSha }, `Approved and green, but Forgejo refused the merge (HTTP ${status}).`)
      return false
    }
    said = mergedLine(name, after)
  }
  after ??= await deps.forgejo.pull(rec.repo, rec.number).catch(() => null)
  state.savePr({ ...ready, state: 'merged', mergedSha: after?.mergeSha ?? null, mergedAt: after?.mergedAt ?? deps.now().toISOString() })
  report.merged.push(said)
  return true
}

/** How a base image does on one site. A failure's reason has to read the same from run to run: it finds the question about it. */
type OnSite = { site: string } & ({ is: 'healthy' | 'landing' } | { is: 'failed'; why: string })

/** Null when the site neither has the pull request's new base image nor is about to get it. */
async function onSite(ctx: ImageCtx, pin: Pin, rec: ImagePr): Promise<OnSite | null> {
  const { deps, dry } = ctx, { forgejo: fj, images: { state } } = deps
  const { repo: site } = siteOf(ctx, pin)!, onMain = (await readPin(ctx, pin)).ref === rec.ref
  const key = `base|${site}|${rec.ref}`, why = 'on main, not healthy yet'
  // Before anything on record: a rollout that was only late is as good as one in time.
  const healthy = onMain && (await runsWell(ctx, pin, rec.ref))
  if (!dry && (healthy || !onMain)) state.clearWait(key)
  if (healthy) return { site, is: 'healthy' }

  const its = state.prs().filter(r => r.pin === pin.id && r.ref === rec.ref && r.state !== 'closed').sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt))[0]
  if (its?.state === 'merged') {
    if (!its.verifiedAt) return { site, is: 'landing' }
    return Object.keys(its.failures ?? {}).length ? { site, is: 'failed', why: `This base image failed to roll out on ${site} (${nameOf(its)}).` } : { site, is: 'healthy' }
  }
  if (its) {
    if (its.merging && !ctx.notMerged.has(nameOf(its))) return { site, is: 'landing' }
    // Merged by hand, and not come to yet? One that can't be read may be.
    const pull = await fj.pull(its.repo, its.number).catch(() => null)
    if (!pull || pull.state === 'merged') return { site, is: 'landing' }
  }
  if (ctx.firstSites.get(rec.ref) === site) return { site, is: 'landing' }
  if (!onMain) return null
  // Moved there by someone else. Nothing judges that rollout, so the wait for it needs an end of its own.
  const now = deps.now(), since = Date.parse(state.waitedSince(key, why) ?? now.toISOString())
  if (!dry) state.saveWait(key, why, now)
  return now.getTime() - since > DAY ? { site, is: 'failed', why: `${site} has had this base image on main for more than a day, but isn't healthy on it.` } : { site, is: 'landing' }
}

/** Is the site healthy on a build of a commit that has this base image? */
async function runsWell(ctx: ImageCtx, pin: Pin, ref: string): Promise<boolean> {
  const site = siteOf(ctx, pin)!, tag = tagOf(ctx.deps.images.siteImage(site)), sha = commitOf(tag)
  return sha !== undefined && siteState(ctx, site, tag) === 'done' && refIn(pin, await ctx.deps.forgejo.file(pin.repo, pin.path, sha)) === ref
}

/**
 * A new base image goes to one site first, and to the others once it is healthy there: a build can pass every check and
 * still break at runtime. After a failure it goes on only by approvals Olli gave after the bot told him of it on that
 * pull request, one site at a time. A fix for a critical CVE stops for a failure too, but never waits for another site.
 * Null when this site may have it now.
 */
async function firstSite(ctx: ImageCtx, rec: ImagePr, pin: Pin, olliAt: number, comments: CommentView[]): Promise<{ waits: string } | { ask: string; asked: boolean } | null> {
  const there: OnSite[] = []
  for (const p of PINS.filter(p => p !== pin && p.image === pin.image && siteOf(ctx, p))) there.push(...[await onSite(ctx, p, rec)].filter(x => x !== null))
  const failed = there.filter(x => x.is === 'failed')
  const asked = failed.map(x => comments.find(c => c.user === BOT && c.body.includes(x.why))?.createdAt)
  if (!asked.every(at => at && olliAt > Date.parse(at))) return { ask: failed.map(x => x.why).join(' '), asked: asked.every(at => at) }
  if (rec.critical) return null
  const landing = there.find(x => x.is === 'landing')
  return landing && (failed.length || !there.some(x => x.is === 'healthy')) ? { waits: landing.site } : null
}

/** For a merge the bot didn't see through itself: who did it is Forgejo's to say. */
export const mergedLine = (name: string, pull: { mergedBy: string | null }): string =>
  pull.mergedBy === BOT ? name : `${name} (${pull.mergedBy ? 'merged by hand' : "merged; Forgejo doesn't say by whom"})`

const whereItRuns = (ctx: ImageCtx, pin: Pin): string[] =>
  reachOf(ctx, pin).filter(n => siteOf(ctx, pin) !== undefined || runsImage(ctx.deps.images.pods(n), pin.image))

export async function openPull(ctx: ImageCtx, pin: Pin, files: Record<string, string>, p: Omit<PendingImagePush, 'head'>): Promise<string> {
  const { forgejo: fj, images: { state } } = ctx.deps
  // Before the commit: a branch from a run that died here is found again by its name.
  state.setPending(pin.repo, { ...p, head: '' })
  let head: string
  try {
    head = await fj.commitFiles(pin.repo, p.branch, p.title, files)
  } catch (e) {
    const status = refusalOf(e)
    if (status === '422') { // the branch exists: only its content can tell whose it is
      const adopted = await resume(ctx, pin.repo)
      if (adopted) return adopted
    } else if (status) state.setPending(pin.repo, null)
    throw e
  }
  state.setPending(pin.repo, { ...p, head })
  return nameOf(await record(ctx, { ...p, head }, pin, await fj.createPull(pin.repo, p.branch, p.title, p.body)))
}

async function record(ctx: ImageCtx, p: PendingImagePush, pin: Pin, number: number): Promise<ImagePr> {
  const { state } = ctx.deps.images, now = ctx.deps.now().toISOString()
  const rec: ImagePr = {
    pin: p.pin, repo: pin.repo, number, branch: p.branch, state: 'pr-open', pushedHead: p.head, pushedAt: now, openedAt: now, agyRerequestedFor: null,
    ref: p.ref, from: p.from, chart: p.chart, keys: p.keys, critical: p.critical, namespaces: whereItRuns(ctx, pin), mergedSha: null, mergedAt: null, verifiedAt: null,
  }
  state.savePr(rec)
  state.setPending(pin.repo, null)
  ctx.report.opened.push(nameOf(rec))
  return rec
}

/** A pull request the last run began but didn't record: open or adopt it, never a second one. Returns its name. */
export async function resume(ctx: ImageCtx, repo: string): Promise<string | null> {
  const { forgejo: fj, images: { state } } = ctx.deps
  const p = state.pending(repo)
  if (!p) return null
  const recorded = state.prs().find(r => r.repo === repo && r.branch === p.branch)
  const found = recorded ? undefined : (await fj.openPulls(repo, BOT)).find(x => x.branch === p.branch)
  const head = recorded ? null : found?.headSha ?? (await fj.branchHead(repo, p.branch))
  if (!head) { // recorded after all, or the commit never landed
    if (!ctx.dry) state.setPending(repo, null)
    return null
  }
  if (ctx.dry) {
    ctx.report.opened.push(`${p.pin}: would take up the pull request of an earlier run on ${p.branch}`)
    return p.branch
  }
  const rec = await record(ctx, { ...p, head: p.head || head }, pinOf(p), found?.number ?? (await fj.createPull(repo, p.branch, p.title, p.body)))
  const pull = await fj.pull(repo, rec.number)
  if (await closeOutdated(ctx, rec, pull)) return null
  const why = await contentProblem(ctx, rec, pull)
  if (why) await flag(ctx, rec, why)
  return nameOf(rec)
}

// --- rebuilds -----------------------------------------------------------------------------------------------------

export async function startRebuild(ctx: ImageCtx, pin: Pin, keys: string[]): Promise<void> {
  const { state } = ctx.deps.images, site = siteOf(ctx, pin)
  const r: Rebuild = { pin: pin.id, keys, at: ctx.deps.now().toISOString(), run: null, before: site ? tagOf(ctx.deps.images.siteImage(site)) : '', state: 'started' }
  state.startRebuild(r)
  try {
    state.saveRebuild({ ...r, run: await ctx.deps.forgejo.dispatch(pin.repo, workflowOf(pin)) })
  } catch (e) {
    const status = refusalOf(e)
    if (status) state.settleRebuild({ ...r, state: 'failed', why: `Forgejo refused to start ${workflowOf(pin)} (HTTP ${status})` }, keys)
    throw e
  }
}

export const workflowOf = (pin: Pin) => pin.workflow ?? 'ci.yml'

async function followRebuild(ctx: ImageCtx, r: Rebuild): Promise<boolean> {
  if (r.state !== 'started' && r.state !== 'built') return false
  const { deps, dry } = ctx, { state } = deps.images
  const pin = pinOf(r), site = siteOf(ctx, pin), now = deps.now()
  const waits = (what: string) => { ctx.waiting.push(`${r.pin} (rebuild: ${what})`); return true }
  // A rebuild that failed counts as tried, or it would be started again every day.
  const failed = (why: string, rollout?: true) => {
    if (dry) (rollout ? ctx.report.rolloutFailed : ctx.report.flagged).push(`the rebuild of ${r.pin} failed: ${why}`)
    else state.settleRebuild({ ...r, state: 'failed', why, ...(rollout && { rollout }) }, r.keys)
    return false
  }
  if (r.state === 'started') {
    const late = now.getTime() - Date.parse(r.at) > LONG_BUDGET.ms
    if (r.run === null) return late ? failed(`Forgejo never confirmed that ${workflowOf(pin)} started`) : waits('Forgejo has not confirmed the start')
    const run = await deps.forgejo.runState(pin.repo, r.run)
    if (run === 'failure') return failed(`${workflowOf(pin)} failed in ${pin.repo}`)
    if (run === 'running') return late ? failed(`${workflowOf(pin)} still ran after ${LONG_BUDGET.text}`) : waits(`${workflowOf(pin)} runs`)
    r = site ? { ...r, state: 'built', builtAt: now.toISOString() } : { ...r, state: 'done' }
    if (!dry) state.saveRebuild(r)
    if (!site) return false
  }
  const tag = tagOf(deps.images.siteImage(site!)), v = judge(tag === r.before ? 'pending' : siteState(ctx, site!, tag), r.builtAt!, r.failedSince, SITE_BUDGET, now)
  if (v.verdict === 'failed') {
    // The same tag as before: the rebuild never got there, so it broke nothing that a hold could protect.
    if (tag === r.before) return failed(`${v.why}; the site still runs its old image`, true)
    if (!dry) state.hold([site!.namespace], siteRepository(site!), tag, `the rebuild of ${r.pin} ${v.why}`)
    return failed(v.why!, true)
  }
  if (!dry) state.saveRebuild({ ...r, state: v.verdict === 'done' ? 'done' : 'built', failedSince: v.failedSince })
  return v.verdict === 'pending' && waits(v.failedSince ? 'its rollout looks failed; looking again' : 'rollout')
}

// --- rollouts -----------------------------------------------------------------------------------------------------

type State = 'done' | 'pending' | 'failed'

/** Failing pods, or a rollout whose time is up, count once that has lasted. */
function judge(state: State, since: string, failedSince: string | undefined, budget: Budget, now: Date): { verdict: State; why?: string; failedSince?: string } {
  if (state === 'done') return { verdict: 'done' }
  if (state === 'pending' && now.getTime() - Date.parse(since) <= budget.ms) return { verdict: 'pending' }
  const first = failedSince ?? now.toISOString()
  if (now.getTime() - Date.parse(first) < FAILING_FOR) return { verdict: 'pending', failedSince: first }
  return { verdict: 'failed', why: state === 'failed' ? 'has pods that keep failing on the new image' : `is not rolled out after ${budget.text}` }
}

/** The short commit a site image's tag names, if it does. */
export const commitOf = (tag: string): string | undefined => /(?:^|-)sha-([0-9a-f]{7})(?:-\d+)?$/.exec(tag)?.[1]

/** How a site's rollout of the image it names now is going. */
function siteState(ctx: ImageCtx, site: Site, tag: string): State {
  const sha = commitOf(tag)
  return sha ? ctx.deps.rollout(site, sha) : 'pending'
}

/** A later change of the pin, by anyone, takes the ref's place; a return to the old one doesn't. */
async function chartState(ctx: ImageCtx, pin: Pin, namespace: string, ref: string, before: string): Promise<State> {
  const pods = ctx.deps.images.pods(namespace)
  const state = imageRolloutOf(pods, pin.image, ref)
  if (state === 'done') return state
  const { ref: now } = await readPin(ctx, pin)
  return now === ref || now === before ? state : imageRolloutOf(pods, pin.image, now)
}

async function followMerge(ctx: ImageCtx, rec: ImagePr): Promise<boolean> {
  const { deps, dry, report } = ctx, { state } = deps.images
  const pin = pinOf(rec), name = nameOf(rec), site = siteOf(ctx, pin), now = deps.now(), since = rec.mergedAt!
  const save = (r: ImagePr) => { rec = r; if (!dry) state.savePr(r) }
  if (isLab(pin)) {
    // The tags are in UTC, Forgejo's times aren't.
    const stamp = new Date(since).toISOString().replace(/\D/g, '').slice(0, 12), prefix = `${variantOf(pin)}-`
    const built = (await deps.images.tags(labRepository(pin))).some(t => t.startsWith(prefix) && /^\d{12}$/.test(t.slice(prefix.length)) && t.slice(prefix.length) >= stamp)
    if (built) save({ ...rec, verifiedAt: now.toISOString() })
    else if (now.getTime() - Date.parse(since) > LONG_BUDGET.ms) {
      const why = `its build pushed no new image within ${LONG_BUDGET.text} of the merge`
      if (dry) report.flagged.push(`${name}: ${why}`)
      save({ ...rec, failures: { '': why }, verifiedAt: now.toISOString() })
    } else {
      ctx.waiting.push(`${name} (merged; its build)`)
      return true
    }
    return false
  }
  if (site && !rec.mergedSha) {
    const { mergeSha } = await deps.forgejo.pull(rec.repo, rec.number)
    if (mergeSha) save({ ...rec, mergedSha: mergeSha })
  }
  const pending: string[] = []
  for (const namespace of rec.namespaces.filter(n => !rec.settled?.includes(n))) {
    const now1 = site ? (rec.mergedSha && SHA.test(rec.mergedSha) ? deps.rollout(site, rec.mergedSha.slice(0, 7)) : 'pending') : await chartState(ctx, pin, namespace, rec.ref, rec.from)
    const v = judge(now1, since, rec.failedSince?.[namespace], site ? SITE_BUDGET : LONG_BUDGET, now)
    const { [namespace]: _, ...others } = rec.failedSince ?? {}
    if (v.verdict === 'pending') {
      pending.push(namespace)
      save({ ...rec, failedSince: v.failedSince ? { ...others, [namespace]: v.failedSince } : others })
      continue
    }
    if (v.verdict === 'failed') {
      const image = site ? siteRepository(site) : pin.image
      const well = healthy(ctx, namespace, image)
      if (well) v.why += '; the site is healthy on the image it runs'
      if (dry) report.rolloutFailed.push(`${name} in ${namespace}: ${v.why}${well ? '' : ' (would hold every change that reaches it)'}`)
      // The hold comes first: a run that dies here judges the namespace again, but nothing merges in between.
      else if (!well) state.hold([namespace], image, site ? `sha-${rec.mergedSha?.slice(0, 7)}` : rec.ref, `${name} ${v.why}`)
    }
    save({ ...rec, failedSince: others, settled: [...(rec.settled ?? []), namespace], ...(v.why && { failures: { ...rec.failures, [namespace]: v.why } }) })
  }
  if (!pending.length) {
    save({ ...rec, verifiedAt: now.toISOString() })
    return false
  }
  ctx.waiting.push(`${name} (merged; rollout in ${pending.join(', ')})`)
  return true
}

/** Ends a hold once the namespace is healthy again, on whichever image, or has been without the image for a while. */
async function checkHold(ctx: ImageCtx, h: Hold): Promise<boolean> {
  const { deps: { images: { state }, now }, dry } = ctx
  const key = `hold|${h.namespace}|${h.image}`, why = 'the image is gone'
  if (goneFrom(ctx, h.namespace, h.image)) {
    // Looked at twice: a workload may be missing for a moment while it is being replaced.
    const since = state.waitedSince(key, why)
    if (!since || now().getTime() - Date.parse(since) < FAILING_FOR) {
      if (!dry) state.saveWait(key, why, now())
      ctx.waiting.push(`${h.namespace} (on hold: ${h.why}; nothing there has that image any more; looking again)`)
      return true
    }
    if (dry) ctx.waiting.push(`${h.namespace} (no longer has the image; would end its hold)`)
    else {
      state.release(h.namespace, h.image)
      state.clearWait(key)
      ctx.deps.log(`${h.namespace} no longer has ${h.image}; its hold ended`)
    }
    return false
  }
  if (!dry) state.clearWait(key)
  if (!healthy(ctx, h.namespace, h.image)) ctx.waiting.push(`${h.namespace} (on hold: ${h.why}; nothing that reaches it merges until it is healthy)`)
  else if (dry) ctx.waiting.push(`${h.namespace} (healthy again; would end its hold)`)
  else {
    state.release(h.namespace, h.image)
    ctx.deps.log(`${h.namespace} is healthy again; its hold ended`)
  }
  return false
}

/**
 * Has the image left the namespace? Pods alone don't tell: a workload at 0 pods is down, not gone. So no Deployment may
 * name it either, and the site's own must be there, or the whole release may be missing. Dragonfly runs in a StatefulSet,
 * which the bot may not read, so a hold for it ends only when it is healthy, or by hand.
 */
function goneFrom(ctx: ImageCtx, namespace: string, image: string): boolean {
  if (image === PINS.find(p => p.id === 'charts/dragonfly')!.image) return false
  const { pods, deployments } = ctx.deps.images, there = deployments(namespace)
  return there.some(d => ctx.deps.sites.some(s => s.namespace === namespace && s.deployment === d.metadata?.name))
    && !runsImage([...pods(namespace), ...there.map(d => ({ spec: d.spec?.template?.spec }))], image)
}

/** Is the namespace well on whatever it runs of this image now? */
function healthy(ctx: ImageCtx, namespace: string, image: string): boolean {
  const site = ctx.deps.sites.find(s => s.namespace === namespace && siteRepository(s) === image)
  return site ? siteState(ctx, site, tagOf(ctx.deps.images.siteImage(site))) === 'done' : healthyOn(ctx.deps.images.pods(namespace), image)
}
