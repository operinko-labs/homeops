// The image lane's eyes: reads site-overview's findings, finds out what would clear each one, and gives every finding an
// outcome. Acting on one is image-run.ts's business.
import { checkComposer } from './composer-check.ts'
import { decide, type Facts } from './decide.ts'
import { imageKeyOf, parseFindings, type ImageFinding } from './findings.ts'
import { DAY, HANDED_OFF_QUIET, blockedBy, declinedLine, isLab, labRepository, nameOf, openPull, reachOf, readPin, resume, siteOf, siteRepository, startRebuild, variantOf, workflowOf, type ImageCtx, type Outcome } from './image-run.ts'
import type { Rebuild } from './image-state.ts'
import { PINS, applyPin, pinFor, type Pin } from './pins.ts'
import { candidateTag, newerBranch } from './registry.ts'
import { imageRolloutOf, repositoryOf, runsImage } from './rollout.ts'
import { stampOf } from './workspace.ts'

// site-overview's names for the two repos whose images the sites run.
const IMAGE_REPOS = ['lab-images', 'charts']
const MAX_NEW_PRS_PER_REPO = 3
// Trivy doesn't see these, as the images compile them from source; NVD knows them by the version in the environment.
const RUNTIMES: Record<string, string> = { php: 'PHP_VERSION', nginx: 'NGINX_VERSION' }

/** One CVE on one pin, on however many sites. */
interface Group { pin: Pin; id: string; findings: ImageFinding[] }

/** Prefixed, since the Composer lane's keys have the same number of parts. */
const keyOf = (f: ImageFinding) => `image|${imageKeyOf(f)}`
const keysOf = (g: Group) => g.findings.map(keyOf)
const isCritical = (g: Group) => g.findings.some(f => f.critical)
const sitesOf = (fs: ImageFinding[]) => [...new Set(fs.map(f => f.site))]
const idsIn = (members: Iterable<string>) => new Set([...members].map(m => m.slice(m.lastIndexOf('|') + 1)))
const oneLine = (s: string) => s.replace(/\s+/g, ' ').slice(0, 200)

function settle(ctx: ImageCtx, label: string, id: string, findings: ImageFinding[], outcome: Outcome, clocked = false): void {
  const sites = sitesOf(findings)
  // A wait that ended starts from anew when it comes back.
  if (!ctx.dry && !clocked && outcome.kind !== 'error') findings.forEach(f => ctx.deps.images.state.clearWait(keyOf(f)))
  ctx.outcomes.push({ label, id, keys: findings.map(keyOf), sites, outcome })
  ctx.deps.log(`${label}: ${id} on ${sites.join(', ')}: ${outcome.kind}: ${outcome.why}`)
}
const end = (ctx: ImageCtx, g: Group, kind: Outcome['kind'], why: string) => settle(ctx, g.pin.id, g.id, g.findings, { kind, why })

/** Finds what to do about every open image finding, and does it. */
export async function imageScan(ctx: ImageCtx): Promise<void> {
  const { deps } = ctx
  for (const repo of new Set(PINS.map(p => p.repo))) {
    try { await resume(ctx, repo) } catch (e) { ctx.problem(`${repo}: the pull request of an earlier run`, e) }
  }
  const sites = [...deps.sites.map(s => s.repo), ...IMAGE_REPOS]
  let read: ReturnType<typeof parseFindings>
  try {
    const json = await deps.images.findings()
    try { await checkComposer(ctx, json) } catch (e) { ctx.problem("site-overview's Composer findings", e) }
    read = parseFindings(json, sites, deps.now())
  } catch (e) {
    ctx.problem("site-overview's findings", e)
    return
  }
  const stale = new Set(read.stale)
  if (stale.size) ctx.problem('site-overview', new Error(`no fresh data for ${oneLine([...stale].join(', '))}; what it says there was skipped`))
  const skipped = (f: { site: string; container: string; source: string }) => stale.has(`${f.site}/images:${f.container}`) || stale.has(`${f.site}/${f.source === 'nvd' ? 'runtimes' : 'images'}`)
  for (const f of read.findings) ctx.open.add(keyOf(f))
  ctx.covers.push(key => {
    const [lane, site, container] = key.split('|')
    return lane === 'image' && sites.includes(site) && !['trivy', 'nvd'].some(source => skipped({ site, container, source }))
  })

  const groups = new Map<string, Group>()
  for (const f of read.findings) {
    if (skipped(f)) {
      deps.log(`${f.site}/${oneLine(f.container)}: ${f.id}: skipped, site-overview's data is stale`)
      continue
    }
    const pin = pinFor(f)
    if (!pin) {
      settle(ctx, `${f.site}/${oneLine(f.container)}`, f.id, [f], { kind: 'ask-olli', why: "the bot doesn't know which file sets this image" })
      continue
    }
    const site = siteOf(ctx, pin)
    const expected = site ? siteRepository(site) : isLab(pin) ? labRepository(pin) : pin.image
    if (repositoryOf(f.image) !== repositoryOf(expected)) {
      settle(ctx, `${pin.id} on ${f.site}`, f.id, [f], { kind: 'ask-olli', why: `it runs ${repositoryOf(f.image)}, which isn't the image the bot changes there` })
      continue
    }
    const g = groups.get(`${pin.id}|${f.id}`) ?? { pin, id: f.id, findings: [] }
    g.findings.push(f)
    groups.set(`${pin.id}|${f.id}`, g)
  }

  // lab-images first: what becomes of a finding there decides about the images built from it.
  const labStale = (container: string) => ['trivy', 'nvd'].some(source => skipped({ site: 'lab-images', container, source }))
  const claimed = new Map<string, string>()
  for (const pin of [...PINS].sort((a, b) => Number(isLab(b)) - Number(isLab(a)))) {
    const own = [...groups.values()].filter(g => g.pin === pin)
    if (!own.length) {
      // Otherwise a CVE that comes back much later would count this rebuild as one that failed to clear it.
      if (!ctx.dry && !stale.size && deps.images.state.rebuild(pin.id)?.state === 'done') deps.images.state.settleRebuild(null, [], pin.id)
      continue
    }
    try {
      await handle(ctx, pin, own, claimed, labStale)
    } catch (e) {
      ctx.problem(pin.id, e)
      const done = new Set(ctx.outcomes.filter(o => o.label === pin.id).map(o => o.id))
      for (const g of own) if (!done.has(g.id)) end(ctx, g, 'error', "it couldn't be judged in this run")
    }
  }
}

interface Image { members: Set<string>; runtimes: Record<string, string> }

/** Everything alerting in an image, from both sources. */
async function imageOf(ctx: ImageCtx, ref: string, expected: string[] = []): Promise<Image> {
  const { os, lang, env } = ctx.deps.images.scan(ref)
  const runtimes = Object.fromEntries(Object.entries(RUNTIMES).flatMap(([product, name]) => (env[name] ? [[product, env[name].replace(/^v/, '')]] : [])))
  // Without its version NVD can't be asked, and the image would look free of the runtime's CVEs.
  for (const product of expected) if (!runtimes[product]) throw new Error(`${ref} doesn't tell its ${product} version`)
  const members = new Set([...os, ...lang])
  for (const [product, version] of Object.entries(runtimes)) for (const id of await ctx.deps.images.nvd(product, version)) members.add(`${product}|${id}`)
  return { members, runtimes }
}

async function handle(ctx: ImageCtx, pin: Pin, groups: Group[], claimed: Map<string, string>, labStale: (container: string) => boolean): Promise<void> {
  const { deps, dry } = ctx, { images } = deps, { state } = images
  const all = (kind: Outcome['kind'], why: string) => groups.forEach(g => end(ctx, g, kind, why))
  const merged = state.unverified().find(r => r.pin === pin.id)
  if (merged) return all('wait', `${nameOf(merged)} is merged and has yet to roll out`)
  const open = state.openPr(pin.repo)
  if (open?.pin === pin.id) {
    // A CVE may be rated critical only after the pull request was opened.
    if (!dry && !open.critical && groups.some(g => isCritical(g) && keysOf(g).some(k => open.keys.includes(k)))) state.savePr({ ...open, critical: true })
    for (const g of groups) end(ctx, g, keysOf(g).every(k => open.keys.includes(k)) ? 'acted' : 'wait', `${nameOf(open)} is open for this image${open.state === 'flagged' ? ' and with Olli' : ''}`)
    return
  }
  const rebuild = state.rebuild(pin.id)
  if (rebuild?.state === 'started' || rebuild?.state === 'built') return all('wait', 'the rebuild the bot started is under way')

  // What is there, and what the pin could move to.
  const { files, ref } = await readPin(ctx, pin)
  const tag = ref.split('@')[0], tags = await images.tags(pin.image)
  const nextTag = candidateTag(tag, tags), next = `${nextTag}@${await images.digest(pin.image, nextTag)}`
  const pinned = await imageOf(ctx, `${pin.image}:${ref}`, sourcesOf(groups))
  const runtimes = Object.keys(pinned.runtimes)
  const candidate = next === ref ? null : await imageOf(ctx, `${pin.image}:${next}`, runtimes)
  const pinnedIds = idsIn(pinned.members), nextIds = candidate && idsIn(candidate.members)

  const site = siteOf(ctx, pin)
  // The image a rebuild replaces, built from the pinned one: only a site and lab-images have such an image. For lab-images
  // it goes by the variant's floating tag, which every build moves, and not by what site-overview saw at its last poll.
  const running = () => images.scan(site ? images.siteImage(site) : `${labRepository(pin)}:${variantOf(pin)}`)
  const shows = (g: Group) => { const s = running(); return idsIn([...s.os, ...s.lang]).has(g.id) }

  // A finished rebuild is counted for what it left behind, by a scan of the image that runs now.
  const tries = new Map<string, number>(groups.flatMap(keysOf).map(k => [k, state.rebuildsTried(k)]))
  if (rebuild?.state === 'done') {
    const left = groups.filter(g => keysOf(g).some(k => rebuild.keys.includes(k)) && shows(g)).flatMap(keysOf).filter(k => rebuild.keys.includes(k))
    for (const k of left) tries.set(k, tries.get(k)! + 1)
    if (!dry) state.settleRebuild(null, left, pin.id)
  }

  const step = (gs: Group[], over: Partial<Facts> = {}) => {
    const findings = gs.flatMap(g => g.findings)
    return decide({
      deployed: new Set(gs.map(g => g.id)), pinned: pinned.members, candidate: candidate?.members ?? null, next, rebuildable: false,
      lastRebuild: state.rebuiltAt(pin.id) ?? null, rebuildsTried: Math.max(...gs.flatMap(keysOf).map(k => tries.get(k)!)),
      builtElsewhere: pin.builtBy !== undefined, fixedUpstream: findings.some(f => f.fixed !== null), newerBranch: null, langOnly: false, ...over,
    }, deps.now())
  }

  // What a new image clears is one step for all of it. The rest is decided CVE by CVE, so that none holds up another.
  const clearable = groups.filter(g => pinnedIds.has(g.id) && nextIds && !nextIds.has(g.id))
  const rebuilds: Group[] = []
  let bumped = false
  if (clearable.length) {
    const s = step(groups)
    if (s.do !== 'bump') clearable.forEach(g => end(ctx, g, 'ask-olli', 'why' in s ? s.why : s.do))
    else bumped = await bump(ctx, { pin, files, ref, next, clear: clearable, stay: groups.filter(g => s.stays.includes(g.id)), open: open && `${nameOf(open)}${open.state === 'flagged' ? ', which is with Olli,' : ''}`, claimed })
  }
  for (const g of groups.filter(x => !clearable.includes(x))) {
    const inPin = pinnedIds.has(g.id), trivy = g.findings.some(f => f.source === 'trivy')
    // A rebuild takes in new OS packages, but not another version of the runtime in a base pinned by digest.
    const rebuildable = trivy && (isLab(pin) || (site !== undefined && !inPin))
    let langOnly = false, composerOnly = false
    if (site && trivy && !inPin) {
      const s = running()
      langOnly = idsIn(s.lang).has(g.id) && !idsIn(s.os).has(g.id)
      composerOnly = langOnly && !idsIn([...s.lang].filter(m => !s.composer.has(m))).has(g.id)
    }
    let s = step([g], { rebuildable, langOnly, composerOnly })
    // Another scan, so only when nothing else helps; and a failed one must not take the other CVEs' steps with it.
    if (inPin && !pin.builtBy && (s.do === 'no-fix' || s.do === 'ask-olli')) {
      try {
        s = step([g], { rebuildable, langOnly, newerBranch: await clearingBranch(ctx, pin, tag, tags, g.id, runtimes) })
      } catch (e) {
        ctx.problem(pin.id, e)
        end(ctx, g, 'error', "whether a newer branch fixes it couldn't be told")
        continue
      }
    }
    if (s.do === 'rebuild') {
      if (shows(g)) rebuilds.push(g)
      else clock(ctx, g, "the running image no longer has it by the bot's own scan, but site-overview still reports it")
    } else if (s.do === 'wait') {
      if (!inPin && !rebuildable) alreadyFixed(ctx, g, ref)
      else if (inPin && pin.builtBy) baseImage(ctx, g, labStale)
      else end(ctx, g, 'wait', s.why)
    } else if (s.do === 'ask-olli') end(ctx, g, 'ask-olli', s.why)
    else end(ctx, g, 'no-fix', 'no released image or package fixes it')
  }

  if (!rebuilds.length) return
  const block = bumped ? { why: 'the pull request for the same image' } : blockedBy(ctx, reachOf(ctx, pin))
  if (block) return rebuilds.forEach(g => end(ctx, g, 'wait', `a rebuild would clear it, after ${block.why}`))
  // The new one would take the old one's place in the state, and with it a failure whose summary never got out.
  if (rebuild?.state === 'failed' && !state.wasTold(rebuildKey(rebuild), rebuild.why!)) return rebuilds.forEach(g => end(ctx, g, 'wait', 'a rebuild would clear it, once the summary has told that the last rebuild failed'))
  const what = `${workflowOf(pin)} in ${pin.repo.split('/')[1]}, because a rebuild takes in the fix for ${rebuilds.map(g => g.id).join(', ')}`
  if (!dry) await startRebuild(ctx, pin, rebuilds.flatMap(keysOf))
  ctx.report.rebuilt.push(`${pin.id}: ${dry ? 'would start' : 'started'} ${what}`)
  rebuilds.forEach(g => end(ctx, g, 'acted', `${dry ? 'would start' : 'started'} a rebuild`))
}

/** The runtimes NVD was asked about for these findings: each has to have a version in the pinned image. */
function sourcesOf(groups: Group[]): string[] {
  const products = new Set(groups.flatMap(g => g.findings).filter(f => f.source === 'nvd').map(f => f.product))
  for (const p of products) if (!Object.hasOwn(RUNTIMES, p)) throw new Error('an NVD finding is about a runtime the bot has no version for')
  return [...products]
}

/** A later minor or major that doesn't have the CVE. */
async function clearingBranch(ctx: ImageCtx, pin: Pin, tag: string, tags: string[], id: string, runtimes: string[]): Promise<string | null> {
  const newer = newerBranch(tag, tags)
  if (!newer) return null
  const image = await imageOf(ctx, `${pin.image}:${newer}@${await ctx.deps.images.digest(pin.image, newer)}`, runtimes)
  return idsIn(image.members).has(id) ? null : newer
}

interface Bump { pin: Pin; files: Record<string, string>; ref: string; next: string; clear: Group[]; stay: Group[]; open: string | undefined; claimed: Map<string, string> }

/** Opens the pull request unless something speaks against it now. True when it did, or would in a real run. */
async function bump(ctx: ImageCtx, b: Bump): Promise<boolean> {
  const { deps, dry } = ctx, { state } = deps.images, { pin } = b, now = deps.now()
  const all = (gs: Group[], kind: Outcome['kind'], why: string) => { gs.forEach(g => end(ctx, g, kind, why)); return false }
  const past = state.prs().filter(r => r.pin === pin.id)
  const failed = past.find(r => r.ref === b.next && r.namespaces.some(n => r.failures?.[n]))
  if (failed) return all(b.clear, 'ask-olli', `the image that fixes it already failed to roll out (${nameOf(failed)})`)
  const closed = (key: string) => past.find(r => r.state === 'closed' && r.keys.includes(key) && now.getTime() - Date.parse(r.closedAt ?? '') < HANDED_OFF_QUIET)
  // One site is enough: the pull request would be the one Olli closed.
  const declined = b.clear.filter(g => keysOf(g).some(closed))
  for (const g of declined) end(ctx, g, 'handed-off', `${nameOf(closed(keysOf(g).find(closed)!)!)} was closed by hand`)
  const clear = b.clear.filter(g => !declined.includes(g))
  if (!clear.length) return false

  const other = b.open ?? b.claimed.get(pin.repo) ?? (state.pending(pin.repo) && "an earlier run's pull request, which isn't recorded yet,")
  if (other) return all(clear, 'wait', `a new image clears it, but ${other} comes first: one image pull request per repository at a time`)
  const today = now.toISOString().slice(0, 10)
  if (state.prs().filter(r => r.repo === pin.repo && r.openedAt.startsWith(today)).length >= MAX_NEW_PRS_PER_REPO) return all(clear, 'wait', 'a new image clears it, but the repository is over its daily limit of pull requests')

  const ids = clear.map(g => g.id).sort(), name = pin.image.split('/').at(-1)!
  const [from, to] = [b.ref, b.next].map(r => r.split('@')[0]), move = `${name} ${from} → ${to}${from === to ? ' (new build)' : ''}`
  b.claimed.set(pin.repo, `the pull request for ${pin.id}`)
  if (dry) {
    ctx.report.opened.push(`${pin.id}: would open a pull request moving ${move}, which clears ${ids.join(', ')} on ${sitesOf(clear.flatMap(g => g.findings)).join(', ')} and adds nothing`)
    clear.forEach(g => end(ctx, g, 'acted', 'would open a pull request'))
    return true
  }
  const title = `fix(deps): ${move} for ${ids[0]}${ids.length > 1 ? ` and ${ids.length - 1} more` : ''}`
  const opened = await openPull(ctx, pin, applyPin(pin, b.files, b.next), {
    branch: `security/image-${pin.id.replaceAll('/', '-')}-${stampOf(now)}`, pin: pin.id, ref: b.next, from: b.ref, chart: pin.chart && b.files[pin.chart], keys: clear.flatMap(keysOf), critical: clear.some(isCritical), title, body: bodyOf(b, clear),
  })
  b.claimed.set(pin.repo, opened)
  clear.forEach(g => end(ctx, g, 'acted', `opened ${opened}`))
  return true
}

function bodyOf(b: Bump, clear: Group[]): string {
  const code = (s: string) => `\`${oneLine(s).replace(/`/g, "'")}\``
  const list = (gs: Group[]) => [...gs].sort((x, y) => (x.id < y.id ? -1 : 1)).map(g => `- ${code(g.id)} in ${[...new Set(g.findings.map(f => code(f.product)))].join(', ')}, on ${sitesOf(g.findings).join(', ')}`)
  return [
    `Moves ${code(b.pin.image)} to a newer build of the same variant and branch, in ${code(b.pin.path)} (${code(b.pin.id)}).`,
    '',
    `- from ${code(b.ref)}`,
    `- to ${code(b.next)}`,
    ...(b.pin.chart ? ['', `${code(b.pin.chart)} goes up by one patch version, which is what makes the sites take the change.`] : []),
    '', '## CVEs cleared', '', ...list(clear),
    '', '## CVEs that stay', '', ...(b.stay.length ? list(b.stay) : ['None of those reported.']),
    '', 'Both images were scanned with Trivy and their runtimes looked up in NVD: the new one has no fixable High or Critical CVE, and no runtime CVE, that the old one lacks.', '',
  ].join('\n')
}

/** A wait that ends with Olli after a day. `from` is when it really began, if that is known better. */
function clock(ctx: ImageCtx, g: Group, why: string, from?: string | null): void {
  const { state } = ctx.deps.images, now = ctx.deps.now()
  const since = [from, ...keysOf(g).map(k => state.waitedSince(k, why))].filter(s => typeof s === 'string').map(s => Date.parse(s))
  if (!ctx.dry) for (const k of keysOf(g)) state.saveWait(k, why, now)
  const over = since.length > 0 && now.getTime() - Math.min(...since) > DAY
  settle(ctx, g.pin.id, g.id, g.findings, over ? { kind: 'ask-olli', why: `${why}, for more than a day` } : { kind: 'wait', why }, true)
}

/** The pin has the fix. Either the pods don't, or site-overview hasn't noticed: neither may go on unseen. */
function alreadyFixed(ctx: ImageCtx, g: Group, ref: string): void {
  const { sites, images } = ctx.deps, { pin } = g
  const last = images.state.prs().filter(r => r.pin === pin.id && r.ref === ref && r.mergedAt).sort((a, b) => Date.parse(b.mergedAt!) - Date.parse(a.mergedAt!))[0]
  if (siteOf(ctx, pin) || isLab(pin)) return clock(ctx, g, "the base image on main is already fixed, but the image built on it isn't out, or site-overview hasn't seen it", last?.mergedAt)
  const namespaces = sites.filter(s => g.findings.some(f => f.site === s.repo)).map(s => s.namespace)
  const runs = namespaces.every(n => { const pods = images.pods(n); return !runsImage(pods, pin.image) || imageRolloutOf(pods, pin.image, ref) === 'done' })
  if (runs) clock(ctx, g, 'every pod runs the fixed image, but site-overview still reports it', last?.verifiedAt)
  else clock(ctx, g, 'main pins an image that fixes it, but that is not running everywhere', last?.mergedAt)
}

/** The CVE is in an image of our own, so its lab-images finding brings the fix, or says that there is none. */
function baseImage(ctx: ImageCtx, g: Group, labStale: (container: string) => boolean): void {
  const { state } = ctx.deps.images, base = g.pin.builtBy!, lab = PINS.find(p => p.id === base)!
  const there = ctx.outcomes.find(o => o.label === base && o.id === g.id)?.outcome
  if (there && ['no-fix', 'ask-olli', 'handed-off'].includes(there.kind)) return end(ctx, g, there.kind, `it comes with ${base}: ${there.why}`)
  if (there) return end(ctx, g, 'wait', `the fix comes with ${base} (${there.why})`)
  if (labStale(lab.serves[0].container)) return end(ctx, g, 'wait', `the fix comes with ${base}, whose findings are stale`)
  const rebuiltAt = state.rebuiltAt(base)
  const busy = state.openPr(lab.repo)?.pin === base || state.unverified().some(r => r.pin === base) || (rebuiltAt && ctx.deps.now().getTime() - Date.parse(rebuiltAt) < DAY)
  if (busy) return end(ctx, g, 'wait', `the fix comes with ${base}, which the bot is already updating`)
  end(ctx, g, 'ask-olli', `it is in ${base}, but site-overview reports nothing there and the bot has no fix under way`)
}

/** By its start too: the next rebuild may fail for the same reason, and that is news again. */
const rebuildKey = (r: Rebuild) => `rebuild|${r.pin}|${r.at}`

/** Puts what the lane found into the summary: a wait every time, everything else until it has been told once. */
export function imageReport(ctx: ImageCtx): void {
  const { report, dry, told } = ctx, { state } = ctx.deps.images
  const news = (key: string, what: string) => {
    if (state.wasTold(key, what)) return false
    told.push({ key, what })
    return true
  }
  for (const rec of state.prs()) {
    if (rec.state === 'closed' && rec.closedAt && news(`declined|${nameOf(rec)}`, 'declined')) report.handedOff.push(declinedLine(rec))
    for (const [namespace, why] of Object.entries(rec.failures ?? {})) {
      if (news(`pr|${nameOf(rec)}|${namespace}`, why)) (namespace ? report.rolloutFailed : report.flagged).push(`${nameOf(rec)}${namespace && ` in ${namespace}`}: ${why}`)
    }
  }
  ctx.covers.push(key => key.startsWith('rebuild|'))
  for (const r of state.rebuilds().filter(x => x.state === 'failed')) {
    ctx.open.add(rebuildKey(r))
    if (news(rebuildKey(r), r.why!)) (r.rollout ? report.rolloutFailed : report.flagged).push(`the rebuild of ${r.pin} failed: ${r.why}`)
  }
  const lines = new Map<string, { label: string; outcome: Outcome; ids: Set<string>; sites: Set<string>; known: boolean }>()
  for (const { label, id, keys, sites, outcome } of ctx.outcomes) {
    if (outcome.kind === 'acted' || outcome.kind === 'error') continue // the action or the error has its own line
    const what = `${outcome.kind}: ${outcome.why}`
    const isNews = outcome.kind === 'wait' || keys.map(k => news(k, what)).some(Boolean)
    // A dry run shows it all: it is read to judge the bot, not to be alerted.
    if (!isNews && !dry) continue
    if (outcome.kind === 'handed-off' && !dry) continue // Olli closed it himself
    const line = lines.get(`${label}|${what}|${isNews}`) ?? { label, outcome, ids: new Set(), sites: new Set(), known: !isNews }
    line.ids.add(id)
    sites.forEach(s => line.sites.add(s))
    lines.set(`${label}|${what}|${isNews}`, line)
  }
  for (const { label, outcome, ids, sites, known } of lines.values()) {
    const text = `${label}: ${[...ids].join(', ')} (on ${[...sites].join(', ')}): ${outcome.why}${known ? ' (already told)' : ''}`
    if (outcome.kind === 'ask-olli') report.flagged.push(text)
    else if (outcome.kind === 'no-fix') report.noFix.push(text)
    else ctx.notes.push(text)
  }
}
