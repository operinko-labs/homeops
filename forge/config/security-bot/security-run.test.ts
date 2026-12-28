import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ImageState } from './image-state.ts'
import { SeenLog, type PrRecord } from './state.ts'
import { keyOf, type Advisory } from './audit.ts'
import type { Site } from './sites.ts'
import type { PipelineResult } from './pipeline.ts'
import type { CommentView, Gate, PrView, ReviewView } from './rules.ts'
import { modeOf, parseNvd, run, scanSlotOf, type RunDeps } from './security-run.ts'

const LEO: Site = { repo: 'leo_cal', namespace: 'leo-cal', deployment: 'leo-cal' }
const REPO = 'operinko-labs/leo_cal'
const T0 = Date.parse('2026-12-16T03:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const HEAD = 'b'.repeat(40), NEW = 'c'.repeat(40), MERGE = 'd'.repeat(40)
const BRANCH = 'security/leo_cal-20261215'
const adv = (over: Partial<Advisory> = {}): Advisory => ({ site: 'leo_cal', advisoryId: 'PKSA-1', package: 'a/b', installed: '1.0.0', affected: '<1.1', title: 't', cve: null, link: null, ...over })
const lock = (v: string) => ({ packages: [{ name: 'a/b', version: v }] })
const WRITES = ['push', 'createPull', 'merge', 'comment', 'requestReview', 'close']

interface FakePull { state: 'open' | 'closed' | 'merged'; headSha: string; mergeSha: string | null; mergedBy?: string; branch: string; base?: string; reviews: ReviewView[]; comments: CommentView[]; check: PrView['check'] }

function world(opts: { sites?: Site[]; results?: PipelineResult[]; advisories?: Record<string, Advisory[]>; rollout?: 'done' | 'pending' | 'failed'; branchLock?: string; inline?: Record<number, { path: string; line: number; body: string }[]>; gate?: Gate } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'secrun-'))
  const dbPath = join(dir, 'seen.db')
  const seen = new SeenLog(dbPath)
  let t = T0
  const calls: any[][] = []
  const pulls = new Map<string, FakePull>()
  const branches = new Map<string, string>()
  let nextN = 100
  const results = [...(opts.results ?? [])]
  const advisories = opts.advisories ?? { leo_cal: [adv()] }
  const at = (repo: string, n: number) => {
    const p = pulls.get(`${repo}#${n}`)
    if (!p) throw new Error(`Forgejo refused the pull request: HTTP 404`)
    return p
  }
  const forgejo: RunDeps['forgejo'] = {
    async raw(_repo, _path, ref) { return JSON.stringify(ref === 'main' ? lock('1.0.0') : lock(opts.branchLock ?? '1.1.0')) },
    async openPulls(repo) {
      return [...pulls].filter(([k, p]) => k.startsWith(`${repo}#`) && p.state === 'open').map(([k, p]) => ({ number: Number(k.split('#')[1]), headSha: p.headSha, branch: p.branch }))
    },
    async pull(repo, n) { const p = at(repo, n); return { state: p.state, headSha: p.headSha, mergeSha: p.mergeSha, mergedAt: null, mergedBy: p.mergedBy ?? null, mergeBase: 'a'.repeat(40), base: p.base ?? 'main' } },
    async reviews(repo, n) { return at(repo, n).reviews },
    async comments(repo, n) { return at(repo, n).comments },
    async reviewComments(_repo, _n, id) { calls.push(['reviewComments', id]); return opts.inline?.[id] ?? [] },
    async gate() { return opts.gate ?? { contexts: ['CI'], agy: true } },
    async check(_repo, sha, contexts) { calls.push(['check', sha, contexts]); return [...pulls.values()].find(p => p.headSha === sha)?.check ?? 'missing' },
    async failedJobLog() { return 'ci log line' },
    async createPull(repo, branch, title, body) {
      calls.push(['createPull', repo, branch, title, body])
      const n = nextN++
      pulls.set(`${repo}#${n}`, { state: 'open', headSha: branches.get(branch) ?? '', mergeSha: null, branch, reviews: [], comments: [], check: 'pending' })
      return n
    },
    async merge(repo, n, sha) { calls.push(['merge', repo, n, sha]); const p = at(repo, n); p.state = 'merged'; p.mergeSha = MERGE },
    async requestReview(repo, n, login) { calls.push(['requestReview', repo, n, login]) },
    async comment(repo, n, body) { calls.push(['comment', repo, n, body]) },
    async close(repo, n) { calls.push(['close', repo, n]); at(repo, n).state = 'closed' },
    // The image lane's calls, which nothing here should lead to.
    async file() { throw new Error('not here') },
    async branchHead() { throw new Error('not here') },
    async changedFiles() { throw new Error('not here') },
    async commitFiles() { throw new Error('not here') },
    async dispatch() { throw new Error('not here') },
    async runState() { throw new Error('not here') },
  }
  const sources = () => [...(opts.sites ?? [LEO]).map(s => s.repo), 'lab-images', 'charts'].flatMap(site => ['images', 'runtimes'].map(source => ({ site, source, last_success: iso(t), interval: 86400 })))
  const deps: RunDeps = {
    sites: opts.sites ?? [LEO],
    forgejo,
    seen,
    now: () => new Date(t),
    sleep: async ms => { t += ms },
    lock: () => () => {},
    cleanup: () => { calls.push(['cleanup']) },
    hc: async s => { calls.push(['hc', s]) },
    ntfy: async m => { calls.push(['ntfy', m.title, m.body, m.priority]) },
    audit: async (site, ref) => {
      calls.push(['audit', site.repo, ref])
      const a = advisories[site.repo]
      if (a === undefined) throw new Error(`composer audit failed on ${site.repo}`)
      return a
    },
    checkout: async (site, rev) => {
      calls.push(['checkout', site.repo, rev])
      return {
        baseSha: rev === 'main' ? 'a'.repeat(40) : rev,
        lockBefore: lock('1.0.0'),
        lockAfter: () => lock('1.1.0'),
        diff: () => 'diff',
        pipeline: async brief => { calls.push(['pipeline', site.repo, brief]); return results.shift() ?? { kind: 'fixed', rationale: 'moved a/b', rounds: 0 } },
        commit: message => { calls.push(['commit', site.repo, message]); return NEW },
        push: branch => {
          calls.push(['push', site.repo, branch])
          branches.set(branch, NEW)
          for (const p of pulls.values()) if (p.branch === branch && p.state === 'open') { p.headSha = NEW; p.check = 'pending' }
        },
      }
    },
    branchHead: async (_site, branch) => branches.get(branch) ?? null,
    rollout: () => opts.rollout ?? 'done',
    log: () => {},
    images: {
      state: new ImageState(dbPath),
      findings: async () => JSON.stringify({ findings: [], sources: sources(), unscanned: [] }),
      nvd: async () => [], tags: async () => [], digest: async () => '', pods: () => [], deployments: () => [], siteImage: () => '',
      scan: () => { throw new Error('not here') },
    },
  }
  const findings = () => (new DatabaseSync(dbPath).prepare('SELECT key, state, pr FROM findings ORDER BY key').all() as { key: string; state: string; pr: number | null }[]).map(r => ({ ...r }))
  const prs = () => (new DatabaseSync(dbPath).prepare('SELECT json FROM prs ORDER BY number').all() as { json: string }[]).map(r => JSON.parse(r.json) as PrRecord & { mergedAt?: string })
  const named = (name: string) => calls.filter(c => c[0] === name)
  const writes = () => calls.filter(c => WRITES.includes(c[0]))
  // An open bot PR #7 on leo_cal, pushed an hour before T0.
  const openPr = (pull: Partial<FakePull> = {}, rec: Partial<PrRecord> = {}): PrRecord => {
    pulls.set(`${REPO}#7`, { state: 'open', headSha: HEAD, mergeSha: null, branch: BRANCH, reviews: [], comments: [], check: 'pending', ...pull })
    const r: PrRecord = { site: 'leo_cal', number: 7, branch: BRANCH, state: 'pr-open', fixRounds: 0, agyRerequestedFor: null, pushedHead: HEAD, pushedAt: iso(T0 - 3600_000), openedAt: iso(T0 - 3600_000), mergedSha: null, rolloutChecked: false, ...rec }
    seen.savePr(r)
    return r
  }
  return { deps, seen, calls, pulls, branches, findings, prs, named, writes, openPr, setTime: (ms: number) => { t = ms }, now: () => t }
}

let reviewIds = 500
const review = (user: string, state: ReviewView['state'], body = '', commitId = HEAD, at = T0 - 1800_000): ReviewView => ({ id: reviewIds++, user, state, commitId, body, submittedAt: iso(at), dismissed: false })

// --- modeOf -------------------------------------------------------------------------------------------------------

const never = () => false, always = () => true

test('modeOf: no arguments at 03:00 UTC before a scan today → scan', () => {
  assert.equal(modeOf([], new Date('2026-12-16T03:00:00Z'), never), 'scan')
})

test('modeOf: no arguments at 10:00 UTC after a scan today → advance', () => {
  assert.equal(modeOf([], new Date('2026-12-16T10:00:00Z'), slot => slot === '2026-12-16'), 'advance')
})

test('modeOf: no arguments at 10:00 UTC when the morning scan failed → scan', () => {
  assert.equal(modeOf([], new Date('2026-12-16T10:00:00Z'), never), 'scan')
})

test('modeOf: no arguments before 03:00 UTC → advance', () => {
  assert.equal(modeOf([], new Date('2026-12-16T01:00:00Z'), never), 'advance')
})

test('modeOf: a Wednesday run from 22:00 UTC owes a second scan, after the Drupal release window', () => {
  const scannedMorning = (slot: string) => slot === '2026-12-16'
  assert.equal(scanSlotOf(new Date('2026-12-16T22:30:00Z')), '2026-12-16 late')
  assert.equal(modeOf([], new Date('2026-12-16T22:30:00Z'), scannedMorning), 'scan')
  assert.equal(modeOf([], new Date('2026-12-16T22:30:00Z'), always), 'advance')
  assert.equal(modeOf([], new Date('2026-12-16T21:59:00Z'), scannedMorning), 'advance')
  // Other days have no late scan.
  assert.equal(modeOf([], new Date('2026-12-17T22:30:00Z'), slot => slot === '2026-12-17'), 'advance')
})

test('modeOf: --scan and --dry-run', () => {
  assert.equal(modeOf(['--scan'], new Date('2026-12-16T01:00:00Z'), always), 'scan')
  assert.equal(modeOf(['--dry-run'], new Date('2026-12-16T03:00:00Z'), never), 'dry-run')
})

test('modeOf: anything else throws', () => {
  for (const argv of [['--evil'], ['--scan', '--dry-run'], ['scan'], ['--scan', 'x'], ['']]) {
    assert.throws(() => modeOf(argv, new Date(T0), () => false), /usage/)
  }
})

// --- scan ---------------------------------------------------------------------------------------------------------

test('scan, one new advisory: pipeline fixed, push, PR opened, saved pr-open and findings pr-open', async () => {
  const w = world()
  const report = await run('scan', w.deps)
  assert.equal(w.named('pipeline').length, 1)
  assert.match(w.named('pipeline')[0][2], /# Security advisories on leo_cal/)
  assert.deepEqual(w.named('push'), [['push', 'leo_cal', 'security/leo_cal-20261216T030000Z']])
  const [create] = w.named('createPull')
  assert.equal(create[1], REPO)
  assert.equal(create[2], 'security/leo_cal-20261216T030000Z')
  assert.equal(create[3], 'fix(deps): a/b 1.0.0 → 1.1.0 for PKSA-1')
  assert.match(create[4], /moved a\/b/)
  assert.deepEqual(w.named('commit'), [['commit', 'leo_cal', 'fix(deps): a/b 1.0.0 → 1.1.0 for PKSA-1']])
  const rec = w.seen.openPr('leo_cal')!
  assert.equal(rec.number, 100)
  assert.equal(rec.state, 'pr-open')
  assert.equal(rec.pushedHead, NEW)
  assert.equal(rec.openedAt, iso(T0))
  assert.equal(rec.pushedAt, iso(T0))
  assert.deepEqual(w.findings(), [{ key: keyOf(adv()), state: 'pr-open', pr: 100 }])
  assert.equal(w.seen.pendingPush('leo_cal'), undefined)
  assert.deepEqual(report.opened, ['leo_cal#100'])
  assert.equal(w.seen.scannedOn('2026-12-16'), true)
})

test('a late Wednesday scan marks its own slot, not the day', async () => {
  const w = world()
  w.setTime(Date.parse('2026-12-16T22:30:00Z'))
  await run('scan', w.deps)
  assert.equal(w.seen.scannedOn('2026-12-16 late'), true)
  assert.equal(w.seen.scannedOn('2026-12-16'), false)
})

test('scan, the same advisory the next day: no pipeline call', async () => {
  const w = world()
  await run('scan', w.deps)
  w.setTime(T0 + 86400_000)
  await run('scan', w.deps)
  assert.equal(w.named('pipeline').length, 1)
})

test('scan with a pending push whose branch is on Forgejo: opens the PR for it, no new pipeline run', async () => {
  const w = world()
  w.seen.setPendingPush('leo_cal', { branch: BRANCH, head: NEW })
  w.branches.set(BRANCH, NEW)
  const report = await run('scan', w.deps)
  assert.equal(w.named('checkout').length, 0)
  assert.equal(w.named('pipeline').length, 0)
  assert.equal(w.named('push').length, 0)
  const [create] = w.named('createPull')
  assert.equal(create[2], BRANCH)
  assert.equal(create[3], 'fix(deps): a/b 1.0.0 → 1.1.0 for PKSA-1')
  assert.equal(w.seen.openPr('leo_cal')!.pushedHead, NEW)
  assert.deepEqual(w.findings(), [{ key: keyOf(adv()), state: 'pr-open', pr: 100 }])
  assert.equal(w.seen.pendingPush('leo_cal'), undefined)
  assert.deepEqual(report.opened, ['leo_cal#100'])
})

test('scan with a pending push whose PR is already open: records it without a second PR', async () => {
  const w = world()
  w.seen.setPendingPush('leo_cal', { branch: BRANCH, head: NEW })
  w.branches.set(BRANCH, NEW)
  w.pulls.set(`${REPO}#42`, { state: 'open', headSha: NEW, mergeSha: null, branch: BRANCH, reviews: [], comments: [], check: 'pending' })
  await run('scan', w.deps)
  assert.equal(w.named('createPull').length, 0)
  assert.equal(w.named('pipeline').length, 0)
  assert.equal(w.seen.openPr('leo_cal')!.number, 42)
  assert.equal(w.seen.pendingPush('leo_cal'), undefined)
})

test('scan with a pending push that never reached Forgejo: starts over', async () => {
  const w = world()
  w.seen.setPendingPush('leo_cal', { branch: BRANCH, head: NEW })
  await run('scan', w.deps)
  assert.equal(w.named('pipeline').length, 1)
  assert.equal(w.named('createPull').length, 1)
  assert.equal(w.named('createPull')[0][2], 'security/leo_cal-20261216T030000Z')
})

test('cap: every site due gets its attempt, however many there are', async () => {
  const sites = Array.from({ length: 13 }, (_, i) => ({ repo: `s${i}`, namespace: `s${i}`, deployment: `s${i}` }))
  const advisories = Object.fromEntries(sites.map(s => [s.repo, [adv({ site: s.repo })]]))
  const w = world({ sites, advisories })
  const report = await run('scan', w.deps)
  assert.equal(w.named('pipeline').length, 13)
  assert.equal(w.named('createPull').length, 13)
  assert.equal(report.opened.length, 13)
})

test("cap: three PRs opened today on a site stop a fourth there, not on the other sites", async () => {
  const sites = [LEO, { repo: 's2', namespace: 's2', deployment: 's2' }]
  const w = world({ sites, advisories: { leo_cal: [adv()], s2: [adv({ site: 's2' })] } })
  for (const n of [1, 2, 3]) w.seen.savePr({ site: 'leo_cal', number: n, branch: 'x', state: 'merged', fixRounds: 0, agyRerequestedFor: null, pushedHead: HEAD, pushedAt: iso(T0 - 60_000), openedAt: iso(T0 - 60_000), mergedSha: MERGE, rolloutChecked: true })
  const report = await run('scan', w.deps)
  assert.deepEqual(w.named('pipeline').map(c => c[1]), ['s2'])
  assert.ok(report.waiting.includes('leo_cal (over its daily PR cap)'))
})

test('an open pr-open PR on the site blocks a new attempt', async () => {
  const w = world({ advisories: { leo_cal: [adv({ advisoryId: 'PKSA-2' })] } })
  w.openPr()
  await run('scan', w.deps)
  assert.equal(w.named('pipeline').length, 0)
})

test('an open flagged PR on the site: the new attempt closes it with a comment linking the new PR', async () => {
  const w = world({ advisories: { leo_cal: [adv(), adv({ advisoryId: 'PKSA-2' })] } })
  w.openPr({}, { state: 'flagged' })
  w.seen.mark([keyOf(adv())], 'pr-open', new Date(T0 - 3600_000), { pr: 7 })
  await run('scan', w.deps)
  assert.equal(w.named('createPull').length, 1)
  const comments = w.named('comment').filter(c => c[2] === 7)
  assert.equal(comments.length, 1)
  assert.match(comments[0][3], /#100\b/)
  assert.deepEqual(w.named('close'), [['close', REPO, 7]])
  assert.equal(w.seen.openPr('leo_cal')!.number, 100)
  assert.deepEqual(w.findings().map(f => [f.state, f.pr]), [['pr-open', 100], ['pr-open', 100]])
})

test('scan bookkeeping: a scan that throws leaves the day unscanned, a finished one marks it', async () => {
  const sites = [LEO, { repo: 'ruoka-admin', namespace: 'ruoka', deployment: 'ruoka-admin' }]
  const bad = world({ sites, advisories: { leo_cal: [] } })
  const report = await run('scan', bad.deps)
  assert.equal(bad.seen.scannedOn('2026-12-16'), false)
  assert.equal(report.errors.length, 1)
  assert.deepEqual(bad.named('hc').at(-1), ['hc', '/fail'])

  const good = world({ sites, advisories: { leo_cal: [], 'ruoka-admin': [] } })
  await run('scan', good.deps)
  assert.equal(good.seen.scannedOn('2026-12-16'), true)
  assert.deepEqual(good.named('hc'), [['hc', '/start'], ['hc', '']])
})

test('pipeline usage-limit: no seen-log change, no flag, the report says usageLimit', async () => {
  const w = world({ results: [{ kind: 'usage-limit' }] })
  const report = await run('scan', w.deps)
  assert.equal(report.usageLimit, true)
  assert.deepEqual(w.findings(), [])
  assert.equal(w.seen.openPr('leo_cal'), undefined)
  assert.equal(w.seen.pendingPush('leo_cal'), undefined)
  assert.equal(w.seen.scannedOn('2026-12-16'), false)
  assert.deepEqual(w.writes(), [])
})

test('pipeline cannot-fix on a new attempt: findings no-fix, no PR', async () => {
  const w = world({ results: [{ kind: 'cannot-fix', reason: 'no patched release' }] })
  const report = await run('scan', w.deps)
  assert.deepEqual(w.findings().map(f => f.state), ['no-fix'])
  assert.equal(w.named('createPull').length, 0)
  assert.equal(w.named('push').length, 0)
  assert.equal(report.noFix.length, 1)
  assert.match(report.noFix[0], /leo_cal: .*no patched release/)
})

test('a fixed pipeline with no version change opens no PR', async () => {
  const w = world()
  const base = w.deps.checkout
  w.deps.checkout = async (site, rev) => {
    const co = await base(site, rev)
    return 'cannotFix' in co ? co : { ...co, lockAfter: () => lock('1.0.0') }
  }
  const report = await run('scan', w.deps)
  assert.equal(w.named('createPull').length, 0)
  assert.equal(w.named('push').length, 0)
  assert.deepEqual(w.findings().map(f => f.state), ['no-fix'])
  assert.match(report.noFix[0], /no version change/)
})

test('a no-fix finding is tried again at the next day\'s scan, and named in the first summary only', async () => {
  const noFix = (reason: string): PipelineResult => ({ kind: 'cannot-fix', reason })
  const advisories = { leo_cal: [adv()] }
  const w = world({ advisories, results: [noFix('no patched release'), noFix('still no patched release'), noFix('none'), noFix('none again')] })
  const first = await run('scan', w.deps)
  assert.match(first.noFix[0], /no patched release/)
  w.setTime(T0 + 86400_000)
  const second = await run('scan', w.deps)
  assert.equal(w.named('pipeline').length, 2)
  assert.deepEqual(second.noFix, []) // the model words its reason anew each time: that is no news
  // A second advisory is.
  advisories.leo_cal = [adv(), adv({ advisoryId: 'PKSA-2' })]
  w.setTime(T0 + 2 * 86400_000)
  assert.equal((await run('scan', w.deps)).noFix.length, 1)
  // One that went away and came back is named again; a run without a scan forgets nothing.
  advisories.leo_cal = []
  w.setTime(T0 + 3 * 86400_000)
  await run('scan', w.deps)
  advisories.leo_cal = [adv()]
  w.setTime(T0 + 4 * 86400_000)
  assert.equal((await run('scan', w.deps)).noFix.length, 1)
})

test('a no-fix finding is named again when its summary was not sent', async () => {
  const w = world({ results: [{ kind: 'cannot-fix', reason: 'none' }, { kind: 'cannot-fix', reason: 'none' }] })
  const ntfy = w.deps.ntfy
  w.deps.ntfy = async () => { throw new Error('ntfy refused: HTTP 500') }
  await run('scan', w.deps)
  w.deps.ntfy = ntfy
  w.setTime(T0 + 86400_000)
  assert.equal((await run('scan', w.deps)).noFix.length, 1)
})

test('a fix that moves a package to another repository opens its PR and hands it to Olli', async () => {
  const items = ['"a/b" moved its source repository from https://github.com/a/b.git to https://github.com/new/b.git']
  const w = world({ results: [{ kind: 'fixed', rationale: 'moved a/b', rounds: 0, review: items }] })
  const report = await run('scan', w.deps)
  assert.equal(w.named('createPull').length, 1)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.deepEqual(w.named('requestReview'), [['requestReview', REPO, 100, 'ollie-admin']])
  const [c] = w.named('comment')
  assert.equal(c[2], 100)
  assert.match(c[3], /^@ollie-admin This fix needs your review before it merges: "a\/b" moved its source repository/)
  assert.deepEqual(report.opened, ['leo_cal#100'])
  assert.equal(report.flagged.length, 1)
})

// --- advance ------------------------------------------------------------------------------------------------------

test('agy\'s approval never merges a head that moves a package to another repository: it goes to Olli', async () => {
  const w = world()
  const moved = (url: string, v: string) => JSON.stringify({ packages: [{ name: 'a/b', version: v, source: { type: 'git', url } }] })
  w.deps.forgejo.raw = async (_repo, _path, ref) => (ref === 'main' ? moved('https://github.com/a/b.git', '1.0.0') : moved('https://github.com/new/b.git', '1.1.0'))
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [])
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.match(w.named('comment')[0][3], /needs your review before it merges: "a\/b" moved its source repository from https:\/\/github.com\/a\/b.git to https:\/\/github.com\/new\/b.git/)
  assert.equal(report.flagged.length, 1)

  // Olli's approval of the same head merges it.
  w.pulls.get(`${REPO}#7`)!.reviews.push(review('ollie-admin', 'APPROVED'))
  await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [['merge', REPO, 7, HEAD]])
})

test('advance, merge: merged, saved merged with mergedSha, findings merged', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
  w.seen.mark([keyOf(adv())], 'pr-open', new Date(T0 - 3600_000), { pr: 7 })
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [['merge', REPO, 7, HEAD]])
  assert.equal(w.seen.openPr('leo_cal'), undefined)
  assert.deepEqual(w.findings(), [{ key: keyOf(adv()), state: 'merged', pr: 7 }])
  assert.deepEqual(report.merged, ['leo_cal#7'])
})

test("advance: the check covers the contexts of the site's own gate", async () => {
  const w = world({ gate: { contexts: ['CI / Lint', '*tests'], agy: true } })
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
  await run('advance', w.deps)
  assert.deepEqual(w.named('check'), [['check', HEAD, ['CI / Lint', '*tests']]])
  assert.equal(w.named('merge').length, 1)
})

test("advance: without required checks or an agy workflow, agy's approval goes to Olli instead of merging", async () => {
  for (const gate of [{ contexts: [], agy: true }, { contexts: ['CI'], agy: false }]) {
    const w = world({ gate })
    w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
    const report = await run('advance', w.deps)
    assert.deepEqual(w.named('merge'), [])
    assert.deepEqual(w.named('requestReview'), [['requestReview', REPO, 7, 'ollie-admin']])
    assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
    assert.equal(report.flagged.length, 1)
  }
})

test('advance: a gate that cannot be read is an error, not a merge or a flag', async () => {
  const w = world()
  w.deps.forgejo.gate = async () => { throw new Error('Forgejo refused the branch main: HTTP 500') }
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
  const report = await run('advance', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.equal(w.seen.openPr('leo_cal')!.state, 'pr-open')
  assert.match(report.errors[0], /leo_cal#7: .*HTTP 500/)
})

test('advance, merge: the merged record carries the merge commit and time', async () => {
  const w = world({ rollout: 'pending' })
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
  await run('advance', w.deps)
  const [rec] = w.prs()
  assert.equal(rec.state, 'merged')
  assert.equal(rec.mergedSha, MERGE)
  assert.equal(rec.mergedAt, iso(T0))
})

test('advance, flag: Olli requested, a comment with @ollie-admin and the reason, saved flagged, in the report', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'COMMENT', 'look closer')] })
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('requestReview'), [['requestReview', REPO, 7, 'ollie-admin']])
  const [c] = w.named('comment')
  assert.match(c[3], /@ollie-admin/)
  assert.match(c[3], /agy says it needs a closer look/)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.equal(report.flagged.length, 1)
  assert.match(report.flagged[0], /leo_cal#7/)
  assert.match(report.flagged[0], /https:\/\/forgejo\.vaderrp\.com\/operinko-labs\/leo_cal\/pulls\/7\b/)
})

test('advance, a review by someone else is foreign activity: flag', async () => {
  const w = world()
  w.openPr({ reviews: [review('mallory', 'APPROVED', 'lgtm')] })
  await run('advance', w.deps)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.match(w.named('comment')[0][3], /Someone else/)
})

test("advance, konflate: its comment doesn't hold agy's approval back, its review does", async () => {
  const approved = review('agy-reviewer', 'APPROVED')
  const commented = world()
  commented.openPr({ check: 'success', reviews: [approved], comments: [{ user: 'konflate', body: 'rendered', createdAt: iso(T0 - 1800_000) }] })
  await run('advance', commented.deps)
  assert.equal(commented.named('merge').length, 1)

  const reviewed = world()
  reviewed.openPr({ check: 'success', reviews: [approved, review('konflate', 'REQUEST_CHANGES', 'no')] })
  await run('advance', reviewed.deps)
  assert.deepEqual(reviewed.named('merge'), [])
  assert.equal(reviewed.seen.openPr('leo_cal')!.state, 'flagged')
})

test("advance: a PR whose base isn't main goes to Olli, not to a merge", async () => {
  const w = world()
  w.openPr({ base: 'production', check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
  await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [])
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.match(w.named('comment')[0][3], /isn't main/)
})

test('advance, fix-round agy: pipeline on the PR head with the round brief, push, agy re-requested, one more round', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'REQUEST_CHANGES', 'move c/d too')] })
  await run('advance', w.deps)
  assert.deepEqual(w.named('checkout'), [['checkout', 'leo_cal', HEAD]])
  const [p] = w.named('pipeline')
  assert.match(p[2], /# Another round on leo_cal/)
  assert.match(p[2], /<<<AGY-REVIEW\n[^]*move c\/d too[^]*\nAGY-REVIEW>>>/)
  assert.deepEqual(w.named('push'), [['push', 'leo_cal', BRANCH]])
  assert.deepEqual(w.named('requestReview'), [['requestReview', REPO, 7, 'agy-reviewer']])
  const rec = w.seen.openPr('leo_cal')!
  assert.equal(rec.fixRounds, 1)
  assert.equal(rec.pushedHead, NEW)
  assert.equal(rec.pushedAt, iso(T0))
  assert.equal(rec.state, 'pr-open')
  assert.equal(w.seen.pendingPush('leo_cal'), undefined)
})

test('advance, fix-round agy: the review\'s inline comments follow its body, inside the fence', async () => {
  const r = review('agy-reviewer', 'REQUEST_CHANGES', 'two problems')
  const w = world({ inline: { [r.id]: [{ path: 'composer.json', line: 12, body: 'pin c/d to ^2.1' }, { path: 'composer.lock', line: 40, body: 'e/f moved too far' }] } })
  w.openPr({ check: 'success', reviews: [r] })
  await run('advance', w.deps)
  assert.match(w.named('pipeline')[0][2], /<<<AGY-REVIEW\ntwo problems\n\ncomposer\.json:12\npin c\/d to \^2\.1\n\ncomposer\.lock:40\ne\/f moved too far\nAGY-REVIEW>>>/)
})

test('advance, fix-round olli: the triggering review\'s inline comments go into the brief', async () => {
  const r = review('ollie-admin', 'REQUEST_CHANGES', 'see inline')
  const w = world({ inline: { [r.id]: [{ path: 'composer.json', line: 7, body: 'keep drupal/core at 11.2' }] } })
  w.openPr({ check: 'success', reviews: [r] }, { state: 'flagged' })
  await run('advance', w.deps)
  assert.match(w.named('pipeline')[0][2], /see inline\n\ncomposer\.json:7\nkeep drupal\/core at 11\.2/)
  assert.deepEqual(w.named('reviewComments'), [['reviewComments', r.id]])
})

test('a review request that failed after the push is made on the next run, once, and the pending push cleared', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'REQUEST_CHANGES', 'move c/d too')] })
  const real = w.deps.forgejo.requestReview
  let fail = true
  w.deps.forgejo.requestReview = async (repo, n, login) => {
    if (fail) { fail = false; throw new Error('Forgejo refused the review request: HTTP 502') }
    return real(repo, n, login)
  }
  const first = await run('advance', w.deps)
  assert.match(first.errors.join('\n'), /HTTP 502/)
  assert.equal(w.seen.openPr('leo_cal')!.pushedHead, NEW)
  assert.deepEqual(w.seen.pendingPush('leo_cal'), { branch: BRANCH, head: NEW })
  w.setTime(T0 + 7 * 3600_000)
  await run('advance', w.deps)
  assert.deepEqual(w.named('requestReview'), [['requestReview', REPO, 7, 'agy-reviewer']])
  assert.equal(w.seen.pendingPush('leo_cal'), undefined)
  assert.equal(w.seen.openPr('leo_cal')!.fixRounds, 1)
})

test('advance, fix-round ci: the failed job log goes into the brief', async () => {
  const w = world()
  w.openPr({ check: 'failure' })
  await run('advance', w.deps)
  assert.match(w.named('pipeline')[0][2], /<<<CI-LOG\nci log line\nCI-LOG>>>/)
  assert.equal(w.seen.openPr('leo_cal')!.fixRounds, 1)
})

test('advance, fix-round olli: Olli re-requested, fixRounds unchanged', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('ollie-admin', 'REQUEST_CHANGES', 'pin it lower')] }, { state: 'flagged', fixRounds: 3 })
  await run('advance', w.deps)
  assert.match(w.named('pipeline')[0][2], /pin it lower/)
  assert.deepEqual(w.named('requestReview'), [['requestReview', REPO, 7, 'ollie-admin']])
  const rec = w.seen.openPr('leo_cal')!
  assert.equal(rec.fixRounds, 3)
  assert.equal(rec.pushedHead, NEW)
  assert.equal(rec.pushedAt, iso(T0))
})

test('an Olli changes request whose round found no fix is not run again: one pipeline run, one comment', async () => {
  const w = world({ results: [{ kind: 'cannot-fix', reason: 'no patched release' }, { kind: 'cannot-fix', reason: 'again' }] })
  w.openPr({ check: 'success', reviews: [review('ollie-admin', 'REQUEST_CHANGES', 'pin it lower')] }, { state: 'flagged' })
  await run('advance', w.deps)
  w.setTime(T0 + 7 * 3600_000)
  const second = await run('advance', w.deps)
  assert.equal(w.named('pipeline').length, 1)
  assert.equal(w.named('comment').length, 1)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.deepEqual(second.waiting, ['leo_cal#7 (on Olli)'])
})

test('a new Olli changes request after a round that found no fix runs again', async () => {
  const w = world({ results: [{ kind: 'cannot-fix', reason: 'no patched release' }] })
  w.openPr({ check: 'success', reviews: [review('ollie-admin', 'REQUEST_CHANGES', 'pin it lower')] }, { state: 'flagged' })
  await run('advance', w.deps)
  w.pulls.get(`${REPO}#7`)!.reviews.push(review('ollie-admin', 'REQUEST_CHANGES', 'try 1.0.5', HEAD, T0 + 3600_000))
  w.setTime(T0 + 7 * 3600_000)
  await run('advance', w.deps)
  assert.equal(w.named('pipeline').length, 2)
  assert.match(w.named('pipeline')[1][2], /try 1\.0\.5/)
})

test('an Olli round on an unflagged PR leaves it flagged, on Olli', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('ollie-admin', 'REQUEST_CHANGES', 'pin it lower')] })
  await run('advance', w.deps)
  const rec = w.seen.openPr('leo_cal')!
  assert.equal(rec.state, 'flagged')
  assert.equal(rec.pushedHead, NEW)
  assert.deepEqual(w.named('requestReview'), [['requestReview', REPO, 7, 'ollie-admin']])
})

test('a merge Forgejo refuses on an approved, green PR flags Olli once per head', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('ollie-admin', 'APPROVED')] })
  w.deps.forgejo.merge = async (repo, n, sha) => { w.calls.push(['merge', repo, n, sha]); throw new Error('Forgejo refused the merge: HTTP 409') }
  const report = await run('advance', w.deps)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.deepEqual(report.errors, [])
  assert.equal(report.flagged.length, 1)
  const [c] = w.named('comment')
  assert.match(c[3], /^@ollie-admin Approved and green, but Forgejo refused the merge \(HTTP 409\)\.$/)
  assert.deepEqual(w.named('requestReview'), [['requestReview', REPO, 7, 'ollie-admin']])
  w.setTime(T0 + 7 * 3600_000)
  const second = await run('advance', w.deps)
  assert.equal(w.named('merge').length, 2)
  assert.equal(w.named('comment').length, 1)
  assert.deepEqual(second.flagged, [])
  assert.deepEqual(second.errors, [])
})

test('a merge that fails with a server error or no HTTP status is an error, not a flag', async () => {
  for (const msg of ['fetch failed', 'Forgejo refused the merge: HTTP 500', 'Forgejo refused the merge: HTTP 503']) {
    const w = world()
    w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
    w.deps.forgejo.merge = async () => { throw new Error(msg) }
    const report = await run('advance', w.deps)
    assert.equal(w.seen.openPr('leo_cal')!.state, 'pr-open', msg)
    assert.equal(w.named('comment').length, 0, msg)
    assert.ok(report.errors.includes(`leo_cal#7: ${msg}`), msg)
  }
})

test('a merge refused with any 4xx flags Olli', async () => {
  for (const status of [403, 405, 422]) {
    const w = world()
    w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
    w.deps.forgejo.merge = async () => { throw new Error(`Forgejo refused the merge: HTTP ${status}`) }
    const report = await run('advance', w.deps)
    assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged', String(status))
    assert.match(w.named('comment')[0][3], new RegExp(`\\(HTTP ${status}\\)`))
    assert.deepEqual(report.errors, [])
  }
})

test('flag saves the record before it comments: a failed comment still leaves the PR flagged', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'COMMENT', 'look closer')] })
  w.deps.forgejo.comment = async () => { throw new Error('Forgejo refused the comment: HTTP 500') }
  const report = await run('advance', w.deps)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.match(report.errors.join('\n'), /HTTP 500/)
})

test('advance, a fix round that ends cannot-fix flags Olli', async () => {
  const w = world({ results: [{ kind: 'cannot-fix', reason: 'still failing' }] })
  w.openPr({ check: 'failure' })
  await run('advance', w.deps)
  assert.equal(w.named('push').length, 0)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.match(w.named('comment')[0][3], /@ollie-admin[^]*still failing/)
})

test('advance, rerequest-agy: agy requested again, agyRerequestedFor is the head', async () => {
  const w = world()
  w.openPr({ comments: [{ user: 'agy-reviewer', body: 'agy-review failed', createdAt: iso(T0 - 1800_000) }] })
  await run('advance', w.deps)
  assert.deepEqual(w.named('requestReview')[0], ['requestReview', REPO, 7, 'agy-reviewer'])
  assert.equal(w.seen.openPr('leo_cal')!.agyRerequestedFor, HEAD)
})

test('poll after rerequest-agy with no new agy activity: no flag, no further action', async () => {
  const w = world()
  w.openPr({ comments: [{ user: 'agy-reviewer', body: 'agy-review failed', createdAt: iso(T0 - 1800_000) }] })
  await run('advance', w.deps)
  assert.equal(w.named('requestReview').length, 1)
  assert.equal(w.named('comment').length, 0)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'pr-open')
  assert.ok(w.now() > T0, 'the run polled')
  assert.ok(w.now() <= T0 + 90 * 60_000)
})

test('a second agy notice after the re-request flags Olli', async () => {
  const w = world()
  w.openPr({ comments: [{ user: 'agy-reviewer', body: 'failed', createdAt: iso(T0 - 1800_000) }, { user: 'agy-reviewer', body: 'failed again', createdAt: iso(T0 - 600_000) }] }, { agyRerequestedFor: HEAD })
  await run('advance', w.deps)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.match(w.named('comment')[0][3], /second request/)
})

test('a fix-round push left without bookkeeping is adopted, not flagged as a foreign commit', async () => {
  const w = world()
  w.openPr({ headSha: NEW })
  w.seen.setPendingPush('leo_cal', { branch: BRANCH, head: NEW })
  await run('advance', w.deps)
  const rec = w.seen.openPr('leo_cal')!
  assert.equal(rec.state, 'pr-open')
  assert.equal(rec.pushedHead, NEW)
  assert.equal(rec.fixRounds, 1)
  assert.deepEqual(w.named('requestReview')[0], ['requestReview', REPO, 7, 'agy-reviewer'])
  assert.equal(w.seen.pendingPush('leo_cal'), undefined)
})

test('a PR Olli closed: only its pr-open findings are handed off, record closed', async () => {
  const other = adv({ advisoryId: 'PKSA-2' })
  const w = world({ advisories: { leo_cal: [adv(), other] } })
  w.openPr({ state: 'closed' }, { state: 'flagged' })
  w.seen.mark([keyOf(adv())], 'pr-open', new Date(T0 - 3600_000), { pr: 7 })
  await run('advance', w.deps)
  assert.equal(w.seen.openPr('leo_cal'), undefined)
  assert.deepEqual(w.findings().map(f => [f.key, f.state]), [[keyOf(adv()), 'handed-off']])
  assert.deepEqual(w.writes(), [])
})

test('a PR closed by hand shows up in the summary as handed off', async () => {
  const w = world({ advisories: { leo_cal: [] } })
  w.openPr({ state: 'closed' })
  const report = await run('advance', w.deps)
  assert.deepEqual(report.handedOff, ['leo_cal#7'])
  assert.match(w.named('ntfy')[0][2], /^Handed off: leo_cal#7$/m)
})

test('a PR merged by hand: its pr-open findings become merged', async () => {
  const w = world({ advisories: { leo_cal: [adv({ installed: '1.1.0' })] }, rollout: 'pending' })
  w.openPr({ state: 'merged', mergeSha: MERGE, mergedBy: 'ollie-admin' })
  w.seen.mark([keyOf(adv())], 'pr-open', new Date(T0 - 3600_000), { pr: 7 })
  const report = await run('advance', w.deps)
  assert.deepEqual(w.findings(), [{ key: keyOf(adv()), state: 'merged', pr: 7 }])
  assert.equal(w.prs()[0].mergedSha, MERGE)
  assert.match(report.merged[0], /leo_cal#7/)
})

test('a fix round that throws is not run again in the same run', async () => {
  const ruoka = { repo: 'ruoka-admin', namespace: 'ruoka', deployment: 'ruoka-admin' }
  const w = world({ sites: [LEO, ruoka], advisories: { leo_cal: [adv()], 'ruoka-admin': [] } })
  w.openPr({ check: 'failure' })
  // Another PR still waiting on agy keeps the run polling.
  w.pulls.set('operinko-labs/ruoka-admin#3', { state: 'open', headSha: 'e'.repeat(40), mergeSha: null, branch: 'security/ruoka-admin-1', reviews: [], comments: [], check: 'pending' })
  w.seen.savePr({ site: 'ruoka-admin', number: 3, branch: 'security/ruoka-admin-1', state: 'pr-open', fixRounds: 0, agyRerequestedFor: null, pushedHead: 'e'.repeat(40), pushedAt: iso(T0 - 3600_000), openedAt: iso(T0 - 3600_000), mergedSha: null, rolloutChecked: false })
  w.deps.checkout = async (site, rev) => { w.calls.push(['checkout', site.repo, rev]); throw new Error('clone failed') }
  const report = await run('advance', w.deps)
  assert.equal(w.named('checkout').length, 1)
  assert.ok(w.now() > T0 + 60 * 60_000, 'the run kept polling')
  assert.match(report.errors.join('\n'), /leo_cal#7: clone failed/)
})

test('a flagged PR acted on earlier in the same run is not superseded by the scan', async () => {
  const w = world({ advisories: { leo_cal: [adv(), adv({ advisoryId: 'PKSA-2' })] } })
  w.openPr({ reviews: [review('agy-reviewer', 'COMMENT', 'look')] })
  w.seen.mark([keyOf(adv())], 'pr-open', new Date(T0 - 3600_000), { pr: 7 })
  await run('scan', w.deps)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.equal(w.named('pipeline').length, 0)
  assert.equal(w.named('createPull').length, 0)
  assert.equal(w.named('close').length, 0)
})

test('scan with a pending push whose branch moves no version: no PR, findings no-fix', async () => {
  const w = world({ branchLock: '1.0.0' })
  w.seen.setPendingPush('leo_cal', { branch: BRANCH, head: NEW })
  w.branches.set(BRANCH, NEW)
  const report = await run('scan', w.deps)
  assert.equal(w.named('createPull').length, 0)
  assert.equal(w.named('pipeline').length, 0)
  assert.equal(w.seen.pendingPush('leo_cal'), undefined)
  assert.deepEqual(w.findings().map(f => f.state), ['no-fix'])
  assert.match(report.noFix[0], /no version change/)
})

// --- rollout ------------------------------------------------------------------------------------------------------

const merged = (w: ReturnType<typeof world>, mergedAt: number) =>
  w.seen.savePr({ site: 'leo_cal', number: 7, branch: BRANCH, state: 'merged', fixRounds: 0, agyRerequestedFor: null, pushedHead: HEAD, pushedAt: iso(mergedAt), openedAt: iso(mergedAt), mergedSha: MERGE, rolloutChecked: false, mergedAt: iso(mergedAt) } as PrRecord)

test('rollout pending past 45 minutes after the merge counts as failed, reported once', async () => {
  const w = world({ rollout: 'pending', advisories: { leo_cal: [] } })
  merged(w, T0 - 50 * 60_000)
  const first = await run('advance', w.deps)
  assert.equal(first.rolloutFailed.length, 1)
  assert.match(first.rolloutFailed[0], /leo_cal#7/)
  assert.deepEqual(w.seen.unverifiedMerges(), [])
  const second = await run('advance', w.deps)
  assert.deepEqual(second.rolloutFailed, [])
})

test('rollout pending within the budget: polled until the budget ends, then failed', async () => {
  const w = world({ rollout: 'pending', advisories: { leo_cal: [] } })
  merged(w, T0 - 10 * 60_000)
  const report = await run('advance', w.deps)
  assert.equal(report.rolloutFailed.length, 1)
  assert.ok(w.now() >= T0 + 35 * 60_000 && w.now() <= T0 + 40 * 60_000, `stopped polling at ${iso(w.now())}`)
})

test('rollout failed: reported, and marked checked', async () => {
  const w = world({ rollout: 'failed', advisories: { leo_cal: [] } })
  merged(w, T0 - 5 * 60_000)
  const report = await run('advance', w.deps)
  assert.equal(report.rolloutFailed.length, 1)
  assert.deepEqual(w.seen.unverifiedMerges(), [])
})

test('a merged record without its merge commit looks it up again before judging the rollout', async () => {
  const w = world({ rollout: 'done', advisories: { leo_cal: [] } })
  merged(w, T0 - 5 * 60_000)
  w.seen.savePr({ ...w.prs()[0], mergedSha: null })
  w.pulls.set(`${REPO}#7`, { state: 'merged', headSha: HEAD, mergeSha: MERGE, branch: BRANCH, reviews: [], comments: [], check: 'success' })
  const report = await run('advance', w.deps)
  assert.deepEqual(report.rolloutFailed, [])
  assert.equal(w.prs()[0].mergedSha, MERGE)
  assert.equal(w.prs()[0].rolloutChecked, true)
})

test('a merged PR whose merge commit stays unknown is reported once', async () => {
  const w = world({ rollout: 'done', advisories: { leo_cal: [] } })
  merged(w, T0 - 5 * 60_000)
  w.seen.savePr({ ...w.prs()[0], mergedSha: null })
  w.pulls.set(`${REPO}#7`, { state: 'merged', headSha: HEAD, mergeSha: null, branch: BRANCH, reviews: [], comments: [], check: 'success' })
  const report = await run('advance', w.deps)
  assert.equal(report.rolloutFailed.length, 1)
  assert.equal(w.prs()[0].rolloutChecked, true)
})

test('rollout done: main is audited again; advisories left over are reported', async () => {
  const w = world({ rollout: 'done' })
  merged(w, T0 - 5 * 60_000)
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('audit'), [['audit', 'leo_cal', 'main']])
  assert.deepEqual(w.seen.unverifiedMerges(), [])
  assert.deepEqual(report.rolloutFailed, [])
  assert.match(report.noFix[0], /leo_cal#7.*PKSA-1/)
})

// --- dry-run, lock, summary ---------------------------------------------------------------------------------------

test('dry-run: no push, createPull, merge, comment, requestReview or close, and no seen-log change', async () => {
  const sites = [LEO, { repo: 'ruoka-admin', namespace: 'ruoka', deployment: 'ruoka-admin' }]
  const w = world({ sites, advisories: { leo_cal: [adv()], 'ruoka-admin': [adv({ site: 'ruoka-admin' })] } })
  w.pulls.set(`operinko-labs/ruoka-admin#3`, { state: 'open', headSha: HEAD, mergeSha: null, branch: 'security/ruoka-admin-1', reviews: [review('agy-reviewer', 'APPROVED')], comments: [], check: 'success' })
  w.seen.savePr({ site: 'ruoka-admin', number: 3, branch: 'security/ruoka-admin-1', state: 'pr-open', fixRounds: 0, agyRerequestedFor: null, pushedHead: HEAD, pushedAt: iso(T0 - 3600_000), openedAt: iso(T0 - 3600_000), mergedSha: null, rolloutChecked: false })
  const report = await run('dry-run', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.equal(w.named('pipeline').length, 0)
  assert.deepEqual(w.findings(), [])
  assert.equal(w.seen.scannedOn('2026-12-16'), false)
  assert.equal(w.seen.openPr('ruoka-admin')!.state, 'pr-open')
  assert.equal(report.mode, 'dry-run')
  assert.equal(report.merged.length, 1)
  assert.equal(report.opened.length, 1)
  assert.match(w.named('ntfy')[0][1], /^\[dry-run\]/)
  assert.equal(w.named('cleanup').length, 0)
})

test('a second run while the lock is held exits quietly: no Forgejo calls, no ntfy, no Healthchecks ping', async () => {
  const w = world()
  w.openPr({ check: 'success', reviews: [review('agy-reviewer', 'APPROVED')] })
  w.deps.lock = () => null
  await run('scan', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.equal(w.named('audit').length, 0)
  assert.equal(w.named('ntfy').length, 0)
  assert.equal(w.named('hc').length, 0)
  assert.equal(w.named('cleanup').length, 0)
})

test('the lock is held until the summary is sent and the state is written, and a failure there still releases it', async () => {
  for (const fails of ['nothing', 'ntfy', 'markTold', 'hc']) {
    const w = world(), { state } = w.deps.images, order: string[] = []
    const step = (name: string) => { order.push(name); if (name === fails) throw new Error('broken') }
    w.deps.lock = () => () => { order.push('release') }
    w.deps.ntfy = async () => step('ntfy')
    w.deps.hc = async s => { if (s !== '/start') step('hc') }
    state.markTold = () => step('markTold')
    state.forgetGone = () => step('forgetGone')
    await run('advance', w.deps).catch(e => assert.equal(fails, 'hc', e))
    assert.equal(order.at(-1), 'release', fails)
    assert.equal(order.filter(s => s === 'release').length, 1, fails)
    if (fails === 'nothing') assert.deepEqual(order, ['ntfy', 'markTold', 'forgetGone', 'hc', 'release'])
  }
})

test('every run sends one summary and pings Healthchecks start and success', async () => {
  const w = world({ advisories: { leo_cal: [] } })
  await run('advance', w.deps)
  assert.equal(w.named('ntfy').length, 1)
  assert.equal(w.named('ntfy')[0][1], 'security-bot: nothing to do')
  assert.deepEqual(w.named('hc'), [['hc', '/start'], ['hc', '']])
})

test("parseNvd: only an answer about the very version asked for counts", () => {
  const answer = (over = {}) => JSON.stringify({ product: 'php', version: '8.5.14', cves: ['CVE-1'], ...over })
  assert.deepEqual(parseNvd(answer(), 'php', '8.5.14'), ['CVE-1'])
  for (const bad of ['{}', 'null', answer({ version: '8.5.13' }), answer({ product: 'nginx' }), answer({ cves: null }), answer({ cves: [1] })]) {
    assert.throws(() => parseNvd(bad, 'php', '8.5.14'), /unreadable/)
  }
})

test('the reason of a flag is in the summary even when the review request fails', async () => {
  const w = world({ gate: { contexts: ['CI'], agy: false } })
  w.openPr()
  w.deps.forgejo.requestReview = async () => { throw new Error('Forgejo refused the review request: HTTP 500') }
  const report = await run('advance', w.deps)
  assert.match(report.flagged.join('\n'), /leo_cal#7: The repository has no agy review workflow/)
})

// --- site-overview's Composer findings ------------------------------------------------------------------------------

/** A world whose site-overview reports these advisories on leo_cal, as `package id`. */
function overview(reported: string[], opts: Parameters<typeof world>[0] = {}) {
  const w = world({ advisories: { leo_cal: [] }, ...opts })
  const o = { reported, stale: false }
  w.deps.images.findings = async () => JSON.stringify({
    findings: o.reported.map(r => r.split(' ')).map(([component, id]) => ({ site: 'leo_cal', source: 'composer-advisory', component, id, image: null, fixed: null })),
    sources: [...['leo_cal', 'lab-images', 'charts'].flatMap(site => ['images', 'runtimes'].map(source => ({ site, source, last_success: iso(w.now()), interval: 86400 }))),
      { site: 'leo_cal', source: 'dependencies', last_success: iso(w.now() - (o.stale ? 86400_000 : 0)), interval: 3600 }],
    unscanned: [],
  })
  // The site runs the commit that main has, unless a test says otherwise.
  const locks: Record<string, string> = { main: '{}', abc1234: '{}' }
  w.deps.images.siteImage = () => 'harbor.vaderrp.com/operinko-labs/leo_cal:main-1798470571-sha-abc1234'
  w.deps.forgejo.file = async (_repo, path, ref) => {
    if (path !== 'composer.lock' || !(ref in locks)) throw new Error(`Forgejo refused the file ${path}: HTTP 404`)
    return locks[ref]
  }
  return Object.assign(w, o, { o, locks })
}
const nextDay = (w: { now(): number; setTime(ms: number): void }) => w.setTime(w.now() + 86400_000)

test("an advisory only site-overview reports is told once, as a likely false positive there", async () => {
  const w = overview(['a/b PKSA-9', 'a/b unparsed:PKSA-8'])
  const report = await run('scan', w.deps)
  assert.equal(report.flagged.length, 2)
  assert.match(report.flagged[0], /leo_cal: site-overview reports PKSA-9 in a\/b, but composer audit doesn't: probably a false positive in site-overview/)
  nextDay(w)
  assert.deepEqual((await run('scan', w.deps)).flagged, [])
  // Gone and back is news again.
  w.o.reported = []
  nextDay(w)
  await run('scan', w.deps)
  w.o.reported = ['a/b PKSA-9']
  nextDay(w)
  assert.equal((await run('scan', w.deps)).flagged.length, 1)
})

test('nothing is said about an advisory the audit confirms, or may know by another id', async () => {
  const noFix: PipelineResult = { kind: 'cannot-fix', reason: 'none' }
  // The feeds number the same advisory differently, so another one in the same package proves nothing.
  const w = overview(['a/b PKSA-1', 'a/b unparsed:PKSA-1', 'a/b SA-CONTRIB-1'], { advisories: { leo_cal: [adv()] }, results: [noFix] })
  assert.deepEqual((await run('scan', w.deps)).flagged, [])
})

test("without this run's audit, or with stale data, nothing is said and nothing forgotten", async () => {
  const advisories: Record<string, Advisory[]> = { leo_cal: [] }
  const w = overview(['a/b PKSA-9'], { advisories })
  assert.deepEqual((await run('advance', w.deps)).flagged, [])
  w.o.stale = true
  assert.deepEqual((await run('scan', w.deps)).flagged, [])
  w.o.stale = false
  nextDay(w)
  assert.equal((await run('scan', w.deps)).flagged.length, 1)
  w.o.stale = true
  w.o.reported = []
  nextDay(w)
  await run('scan', w.deps)
  delete advisories.leo_cal
  w.o.stale = false
  nextDay(w)
  await run('scan', w.deps)
  advisories.leo_cal = []
  w.o.reported = ['a/b PKSA-9']
  nextDay(w)
  assert.deepEqual((await run('scan', w.deps)).flagged, [])
})

test("site-overview's data may be older than the bot's own change: that package is left out", async () => {
  const packages = ['a/b']
  const cases: [string, Partial<PrRecord>, number][] = [
    ['open', { packages }, 0],
    ['merged an hour ago', { packages, state: 'merged', rolloutChecked: true, mergedAt: iso(T0 - 3600_000) }, 0],
    ['merged two days ago', { packages, state: 'merged', rolloutChecked: true, mergedAt: iso(T0 - 2 * 86400_000) }, 1],
    ['merged two days ago, not rolled out yet', { packages, state: 'merged', mergedAt: iso(T0 - 2 * 86400_000), mergedSha: MERGE }, 0],
    ['another package', { packages: ['c/d'], state: 'merged', rolloutChecked: true, mergedAt: iso(T0 - 3600_000) }, 1],
  ]
  for (const [name, rec, told] of cases) {
    const w = overview(['a/b PKSA-9'], { rollout: 'pending' })
    w.openPr({ state: rec.state === 'merged' ? 'merged' : 'open' }, rec)
    assert.equal((await run('dry-run', w.deps)).flagged.length, told, name)
  }
})

test('a record without its packages falls back to those of the advisories it was opened for', async () => {
  const w = overview(['a/b PKSA-9'])
  w.openPr()
  w.seen.mark([keyOf(adv())], 'pr-open', new Date(T0), { pr: 7 })
  assert.deepEqual((await run('dry-run', w.deps)).flagged, [])
})

test('a pull request the bot opens records every package it moves', async () => {
  const w = world()
  await run('scan', w.deps)
  assert.deepEqual(w.prs()[0].packages, ['a/b'])
})

test('an advisory is called a false positive only when the site runs the lock file that was audited', async () => {
  const cases: [string, (w: ReturnType<typeof overview>) => void, number][] = [
    ['the same lock file', () => {}, 1],
    ['another lock file', w => { w.locks.abc1234 = '{"packages":[]}' }, 0],
    ['an unreadable one', w => { delete w.locks.abc1234 }, 0],
    ['a tag without a commit', w => { w.deps.images.siteImage = () => 'harbor.vaderrp.com/operinko-labs/leo_cal:latest' }, 0],
    ['no answer from the cluster', w => { w.deps.images.siteImage = () => { throw new Error('kubectl failed') } }, 0],
  ]
  for (const [name, change, told] of cases) {
    const w = overview(['a/b PKSA-9'])
    const lines: string[] = []
    w.deps.log = line => { lines.push(line) }
    change(w)
    const report = await run('scan', w.deps)
    assert.equal(report.flagged.length, told, name)
    assert.deepEqual(report.errors, [], name)
    assert.match(lines.join('\n'), /site-overview reports PKSA-9 in a\/b/, name)
  }
})
