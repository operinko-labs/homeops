import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Advisory } from './audit.ts'
import type { CommentView, Gate, PrView, ReviewView } from './rules.ts'
import type { Scan } from './scan.ts'
import { ImageState, type ImagePr } from './image-state.ts'
import { PINS, applyPin, refIn } from './pins.ts'
import { SITES } from './sites.ts'
import { SeenLog } from './state.ts'
import { run, type RunDeps } from './security-run.ts'

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const T0 = Date.parse('2026-12-29T10:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const HARBOR = 'harbor.vaderrp.com/operinko-labs'
const CHARTS = 'operinko-labs/charts', LAB = 'operinko-labs/lab-images', HOMEOPS = 'operinko-labs/homeops', LEO = 'operinko-labs/leo_cal'
const VALUES = 'drupal/values.yaml'
const digest = (c: string) => `sha256:${c.repeat(64)}`
const pin = (id: string) => PINS.find(p => p.id === id)!
const NGINX = pin('charts/nginx')
const fixture = (repo: string, path: string) => readFileSync(join(import.meta.dirname, 'fixtures', `${repo.split('/')[1]}__${path.replaceAll('/', '__')}.txt`), 'utf8')
const OLD = refIn(NGINX, fixture(CHARTS, VALUES))
const OLD_TAG = 'alpine-202612280300', NEW_TAG = 'alpine-202612290300', NEW = `${NEW_TAG}@${digest('a')}`
const SITE_BASE = refIn(pin('leo_cal/php-fpm'), fixture(LEO, 'Dockerfile'))
const WRITES = ['commitFiles', 'createPull', 'merge', 'comment', 'requestReview', 'close', 'dispatch']

const scanOf = (os: string[] = [], over: Partial<Scan> = {}): Scan => ({ os: new Set(os), lang: new Set(), composer: new Set(), env: {}, ...over })
const nginx = (os: string[] = [], version = '1.31.10') => scanOf(os, { env: { NGINX_VERSION: version } })
const php = (os: string[] = [], version = '8.5.13') => scanOf(os, { env: { PHP_VERSION: version } })

interface Pod { image: string; ready?: boolean; crash?: boolean }
const podOf = (p: Pod) => ({
  metadata: {}, spec: { containers: [{ name: 'c', image: p.image }] },
  status: { phase: 'Running', conditions: [{ type: 'Ready', status: p.ready === false || p.crash ? 'False' : 'True' }], containerStatuses: [{ state: p.crash ? { waiting: { reason: 'CrashLoopBackOff' } } : { running: {} } }] },
})
interface FakePull { state: 'open' | 'closed' | 'merged'; headSha: string; mergeSha: string | null; mergedAt: string | null; mergedBy?: string; branch: string; base: string; reviews: ReviewView[]; check: PrView['check']; extra: string[] }

const finding = (site: string, container: string, id: string, over: any = {}) => {
  const p = PINS.find(q => q.serves.some(s => s.site === site && s.container === container))
  const image = site === 'lab-images' ? `${HARBOR}/${container}:${p?.path.split('/')[1]}` : container === 'php-fpm' ? `${HARBOR}/${site}:sha-0000000` : `${p?.image ?? 'other/image'}:${OLD_TAG}`
  return { site, source: 'trivy', id, component: `${container}:busybox`, image, fixed: '1.2', ...over }
}
const nvdFinding = (site: string, container: string, product: string, id: string) => finding(site, container, id, { source: 'nvd', component: `${container}:${product}`, fixed: null })

function world(opts: { findings?: any[]; gate?: Record<string, Gate>; advisories?: Record<string, Advisory[]> } = {}) {
  const path = join(mkdtempSync(join(tmpdir(), 'imagerun-')), 'state.db')
  const seen = new SeenLog(path), state = new ImageState(path)
  let t = T0, shas = 0, nextN = 70, runs = 900
  const calls: any[][] = []
  const sha = () => (++shas).toString(16).padStart(40, '0')
  const trees = new Map<string, Record<string, string>>() // by commit, and `<repo>@main`
  const mains = new Map<string, string>()
  for (const p of PINS) {
    const tree = trees.get(`${p.repo}@main`) ?? {}
    for (const f of [p.path, ...(p.chart ? [p.chart] : [])]) tree[f] = fixture(p.repo, f)
    trees.set(`${p.repo}@main`, tree)
    if (!mains.has(p.repo)) mains.set(p.repo, sha())
    trees.set(mains.get(p.repo)!, tree)
  }
  const setMain = (repo: string, files: Record<string, string>) => {
    const tree = { ...trees.get(`${repo}@main`), ...files }, commit = sha()
    trees.set(`${repo}@main`, tree)
    trees.set(commit, tree)
    mains.set(repo, commit)
  }
  const pulls = new Map<string, FakePull>()
  const branches = new Map<string, string>()
  const comments = new Map<string, CommentView[]>()
  const at = (repo: string, n: number) => pulls.get(`${repo}#${n}`)!
  const w = {
    findings: opts.findings ?? [] as any[],
    sources: [...SITES.map(s => s.repo), 'lab-images', 'charts'].flatMap(site => ['images', 'runtimes'].map(source => ({ site, source, last_success: 'now', interval: 86400 }))) as any[],
    unscanned: [] as any[],
    scans: new Map<string, Scan | Error>(),
    tags: new Map<string, string[]>([[NGINX.image, [OLD_TAG, NEW_TAG]]]),
    digests: new Map<string, string>([[`${NGINX.image}:${NEW_TAG}`, digest('a')]]),
    nvd: new Map<string, string[]>(),
    pods: new Map<string, Pod[]>(SITES.map(s => [s.namespace, [{ image: `${NGINX.image}:${OLD}` }]])),
    siteTags: new Map<string, string>(SITES.map(s => [s.repo, 'sha-0000000'])),
    rollout: 'done' as 'done' | 'pending' | 'failed',
    rollouts: new Map<string, 'done' | 'pending' | 'failed'>(), // by commit, before `rollout`
    runs: new Map<number, 'running' | 'success' | 'failure'>(),
    templates: new Map<string, string[]>(SITES.map(s => [s.namespace, [`${NGINX.image}:${OLD}`]])), // in the site's Deployment, beside its own image; none without an entry
    sitePods: true, // each namespace also runs its site's own image
    ntfyFails: false,
    fail: new Map<string, Error>(), // a Forgejo call that throws after it took effect
  }
  const after = <T>(name: string, value: T): T => {
    const e = w.fail.get(name)
    if (e) throw e
    return value
  }
  const deps: RunDeps = {
    sites: SITES,
    seen,
    now: () => new Date(t),
    sleep: async ms => { t += ms },
    lock: () => () => {},
    cleanup: () => {},
    hc: async s => { calls.push(['hc', s]) },
    ntfy: async m => { calls.push(['ntfy', m.title, m.body, m.priority]); if (w.ntfyFails) throw new Error('ntfy refused: HTTP 500') },
    audit: async site => opts.advisories?.[site.repo] ?? [],
    checkout: async () => ({ cannotFix: 'no patched release' }),
    branchHead: async () => null,
    rollout: (site, short) => { calls.push(['rollout', site.repo, short]); return w.rollouts.get(short) ?? w.rollout },
    log: line => { calls.push(['log', line]) },
    images: {
      state,
      findings: async () => JSON.stringify({ findings: w.findings, unscanned: w.unscanned, sources: w.sources.map(s => ({ ...s, last_success: s.last_success === 'now' ? iso(t) : s.last_success })) }),
      tags: async image => w.tags.get(image) ?? [],
      digest: async (image, tag) => w.digests.get(`${image}:${tag}`) ?? PINS.filter(p => p.image === image).map(p => refIn(p, trees.get(`${p.repo}@main`)![p.path])).find(r => r.startsWith(`${tag}@`))?.split('@')[1] ?? digest('9'),
      scan: ref => {
        calls.push(['scan', ref])
        const s = w.scans.get(ref) ?? (/nginx/.test(ref) ? nginx() : /php/.test(ref) ? php() : scanOf())
        if (s instanceof Error) throw s
        return s
      },
      nvd: async (product, version) => { calls.push(['nvd', product, version]); return w.nvd.get(`${product} ${version}`) ?? [] },
      pods: ns => {
        const site = SITES.find(s => s.namespace === ns)
        return [...(w.pods.get(ns) ?? []), ...(site && w.sitePods ? [{ image: `${HARBOR}/${site.repo}:${w.siteTags.get(site.repo)}` }] : [])].map(podOf)
      },
      deployments: ns => {
        const site = SITES.find(s => s.namespace === ns)!, images = w.templates.get(ns)
        return images ? [{ metadata: { name: site.deployment }, spec: { template: { spec: { containers: [`${HARBOR}/${site.repo}:x`, ...images].map(image => ({ image })) } } } }] : []
      },
      siteImage: site => `${HARBOR}/${site.repo}:${w.siteTags.get(site.repo)}`,
    },
    forgejo: {
      async raw(repo, p, ref) { return p === 'composer.lock' ? '{"packages":[]}' : trees.get(ref === 'main' ? `${repo}@main` : ref)![p] },
      async file(repo, p, ref) {
        const text = trees.get(ref === 'main' ? `${repo}@main` : ref)?.[p]
        if (text === undefined) throw new Error(`Forgejo refused the file ${p}: HTTP 404`)
        return text
      },
      async branchHead(repo, branch) { return branches.get(`${repo}:${branch}`) ?? null },
      async openPulls(repo) { return [...pulls].filter(([k, p]) => k.startsWith(`${repo}#`) && p.state === 'open').map(([k, p]) => ({ number: Number(k.split('#')[1]), headSha: p.headSha, branch: p.branch })) },
      async pull(repo, n) { const p = at(repo, n); return { state: p.state, headSha: p.headSha, mergeSha: p.mergeSha, mergedAt: p.mergedAt, mergedBy: p.mergedBy ?? null, mergeBase: mains.get(`${repo}#${n}`)!, base: p.base } },
      async changedFiles(repo, n) {
        const p = at(repo, n), before = trees.get(mains.get(`${repo}#${n}`)!)!, now = trees.get(p.headSha)!
        return [...Object.keys(now).filter(f => now[f] !== before[f]), ...p.extra]
      },
      async reviews(repo, n) { return at(repo, n).reviews },
      async comments(repo, n) { return comments.get(`${repo}#${n}`) ?? [] },
      async reviewComments() { return [] },
      async gate(repo) { return opts.gate?.[repo] ?? { contexts: ['CI'], agy: true } },
      async check(_repo, s) { return [...pulls.values()].find(p => p.headSha === s)?.check ?? 'missing' },
      async failedJobLog() { return '' },
      async commitFiles(repo, branch, message, files) {
        calls.push(['commitFiles', repo, branch, message, files])
        if (branches.has(`${repo}:${branch}`)) throw new Error('Forgejo refused the commit: HTTP 422')
        const commit = sha()
        trees.set(commit, { ...trees.get(`${repo}@main`), ...files })
        branches.set(`${repo}:${branch}`, commit)
        return after('commitFiles', commit)
      },
      async createPull(repo, branch, title, body) {
        calls.push(['createPull', repo, branch, title, body])
        const n = nextN++
        pulls.set(`${repo}#${n}`, { state: 'open', headSha: branches.get(`${repo}:${branch}`)!, mergeSha: null, mergedAt: null, branch, base: 'main', reviews: [], check: 'pending', extra: [] })
        mains.set(`${repo}#${n}`, mains.get(repo)!)
        return after('createPull', n)
      },
      async merge(repo, n, head) {
        calls.push(['merge', repo, n, head])
        const p = at(repo, n)
        setMain(repo, trees.get(p.headSha)!)
        Object.assign(p, { state: 'merged', mergeSha: mains.get(repo), mergedAt: iso(t), mergedBy: 'security-bot' })
        after('merge', null)
      },
      async requestReview(repo, n, login) { calls.push(['requestReview', repo, n, login]) },
      async comment(repo, n, body) {
        calls.push(['comment', repo, n, body])
        comments.set(`${repo}#${n}`, [...(comments.get(`${repo}#${n}`) ?? []), { user: 'security-bot', body, createdAt: iso(t) }])
        after('comment', null)
      },
      async close(repo, n) { calls.push(['close', repo, n]); at(repo, n).state = 'closed'; after('close', null) },
      async dispatch(repo, workflow) { calls.push(['dispatch', repo, workflow]); const id = runs++; if (!w.runs.has(id)) w.runs.set(id, 'success'); return after('dispatch', id) },
      async runState(_repo, id) { return w.runs.get(id)! },
    },
  }
  const named = (name: string) => calls.filter(c => c[0] === name)
  const approve = (repo: string, n: number, state: ReviewView['state'] = 'APPROVED', user = 'agy-reviewer') => {
    const p = at(repo, n)
    p.check = 'success'
    p.reviews.push({ id: 1, user, state, commitId: p.headSha, body: '', submittedAt: iso(t), dismissed: false })
  }
  const roll = (image: string, ref: string, over: Partial<Pod> = {}, namespaces = SITES.map(s => s.namespace)) => {
    for (const ns of namespaces) w.pods.set(ns, [{ image: `${image}:${ref}`, ...over }])
  }
  // The usual start: a CVE in the pinned nginx, gone from the new build.
  const vulnerable = () => {
    w.scans.set(`${NGINX.image}:${OLD}`, nginx(['busybox|CVE-1', 'zlib|CVE-2']))
    w.scans.set(`${NGINX.image}:${NEW}`, nginx())
  }
  const later = (ms: number) => { t += ms; calls.length = 0 }
  return Object.assign(w, { deps, state, seen, calls, named, pulls, branches, trees, setMain, approve, roll, vulnerable, later, at, writes: () => calls.filter(c => WRITES.includes(c[0])), now: () => t })
}
type World = ReturnType<typeof world>
const onAllSites = (id: string) => [...SITES.map(s => s.repo), 'charts'].map(site => finding(site, 'nginx', id))
/** A world whose nginx pull request, charts#70, is open. */
async function opened(findings = onAllSites('CVE-1'), opts: Parameters<typeof world>[0] = {}): Promise<World> {
  const w = world({ ...opts, findings })
  w.vulnerable()
  await run('advance', w.deps)
  w.later(6 * HOUR)
  return w
}
/** The same after its merge, with the new image running nowhere yet. */
async function merged(): Promise<World> {
  const w = await opened()
  w.approve(CHARTS, 70)
  w.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', w.deps)
  w.deps.sleep = async ms => clock(w, ms)
  assert.equal(w.state.unverified().length, 1)
  w.calls.length = 0
  return w
}
const clock = (w: World, ms: number) => { const calls = [...w.calls]; w.later(ms); w.calls.push(...calls) }
const hcEnd = (w: World) => w.named('hc').at(-1)![1]

// --- opening ------------------------------------------------------------------------------------------------------

test('one chart finding on five sites opens one pull request that names what it clears, what stays and both digests', async () => {
  const w = world({ findings: [...onAllSites('CVE-1'), ...onAllSites('CVE-2'), ...onAllSites('CVE-3')] })
  w.scans.set(`${NGINX.image}:${OLD}`, nginx(['busybox|CVE-1', 'zlib|CVE-2', 'curl|CVE-3']))
  w.scans.set(`${NGINX.image}:${NEW}`, nginx(['curl|CVE-3']))
  const report = await run('advance', w.deps)
  assert.equal(w.named('commitFiles').length, 1)
  const [, repo, branch, message, files] = w.named('commitFiles')[0]
  assert.equal(repo, CHARTS)
  assert.equal(branch, 'security/image-charts-nginx-20261229T100000Z')
  assert.equal(message, `fix(deps): nginx-brotli ${OLD_TAG} → ${NEW_TAG} for CVE-1 and 1 more`)
  assert.deepEqual(Object.keys(files).sort(), ['drupal/Chart.yaml', VALUES])
  assert.equal(refIn(NGINX, files[VALUES]), NEW)
  const [create] = w.named('createPull')
  assert.equal(create[3], message)
  assert.match(create[4], /charts\/nginx/)
  assert.ok(create[4].includes(OLD) && create[4].includes(NEW))
  assert.match(create[4], /## CVEs cleared\n\n- `CVE-1`[^\n]*\n- `CVE-2`[^\n]*\n\n## CVEs that stay\n\n- `CVE-3`/)
  assert.doesNotMatch(create[4], /claude|anthropic/i)
  const rec = w.state.openPr(CHARTS)!
  assert.equal(rec.ref, NEW)
  assert.equal(rec.from, OLD)
  assert.equal(rec.keys.length, 12)
  assert.deepEqual(rec.namespaces, SITES.map(s => s.namespace))
  assert.equal(w.state.pending(CHARTS), undefined)
  assert.deepEqual(report.opened, ['charts#70'])
})

test('a second image of the same repository waits for the first pull request, by name', async () => {
  const DRAGONFLY = pin('charts/dragonfly'), df = refIn(DRAGONFLY, fixture(CHARTS, VALUES))
  const w = world({ findings: [...onAllSites('CVE-1'), finding('leo_cal', 'dragonfly', 'CVE-9')] })
  w.vulnerable()
  w.tags.set(DRAGONFLY.image, ['ubuntu-202612290300'])
  w.scans.set(`${DRAGONFLY.image}:${df}`, scanOf(['openssl|CVE-9']))
  const report = await run('advance', w.deps)
  assert.equal(w.named('createPull').length, 1)
  assert.match(report.waiting.join('\n'), /charts\/dragonfly.*CVE-9.*charts#70/)
  // The next run finds it still open.
  w.later(6 * HOUR)
  assert.match((await run('advance', w.deps)).waiting.join('\n'), /charts\/dragonfly.*charts#70/)
  assert.equal(w.named('createPull').length, 0)
})

test('a new image that brings another CVE opens nothing, and Olli hears why once', async () => {
  const w = world({ findings: onAllSites('CVE-1') })
  w.vulnerable()
  w.scans.set(`${NGINX.image}:${NEW}`, nginx(['curl|CVE-7']))
  const report = await run('advance', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.match(report.flagged.join('\n'), /charts\/nginx: CVE-1 \(.*leo_cal.*\): a newer image clears CVE-1 but adds CVE-7 in curl/)
  assert.match(w.named('ntfy')[0][2], /adds CVE-7/)
  w.later(DAY)
  assert.deepEqual((await run('advance', w.deps)).flagged, [])
})

test('a new image whose runtime brings an NVD CVE is not taken either: both sources judge both images', async () => {
  const w = world({ findings: onAllSites('CVE-1') })
  w.vulnerable()
  w.scans.set(`${NGINX.image}:${NEW}`, nginx([], '1.31.11'))
  w.nvd.set('nginx 1.31.11', ['CVE-8'])
  const report = await run('advance', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.match(report.flagged[0], /adds CVE-8 in nginx/)
})

test("an NVD finding is decided on NVD's answer for the candidate's own version", async () => {
  const w = world({ findings: [nvdFinding('leo_cal', 'nginx', 'nginx', 'CVE-5')] })
  w.scans.set(`${NGINX.image}:${NEW}`, nginx([], '1.31.11'))
  w.nvd.set('nginx 1.31.10', ['CVE-5'])
  await run('advance', w.deps)
  assert.deepEqual(w.named('nvd'), [['nvd', 'nginx', '1.31.10'], ['nvd', 'nginx', '1.31.11']])
  assert.equal(w.named('createPull').length, 1)
})

test('a runtime whose version the image does not tell is an error, never a clean image', async () => {
  const w = world({ findings: onAllSites('CVE-1') })
  w.vulnerable()
  w.scans.set(`${NGINX.image}:${NEW}`, scanOf())
  const report = await run('advance', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.match(report.errors[0], /charts\/nginx: .*version/)
  assert.equal(hcEnd(w), '/fail')
})

test('three pull requests a day per repository, then the rest wait', async () => {
  const w = world({ findings: onAllSites('CVE-1') })
  w.vulnerable()
  for (const n of [1, 2, 3]) w.state.savePr(record({ number: n, state: 'merged', openedAt: iso(T0), mergedAt: iso(T0), verifiedAt: iso(T0), ref: `x${n}` }))
  const report = await run('advance', w.deps)
  assert.equal(w.named('createPull').length, 0)
  assert.match(report.waiting.join('\n'), /charts\/nginx.*daily/)
})

const record = (over: Partial<ImagePr> = {}): ImagePr => ({
  pin: 'charts/nginx', repo: CHARTS, number: 1, branch: 'b', state: 'pr-open', pushedHead: 'a'.repeat(40), pushedAt: iso(T0), openedAt: iso(T0), agyRerequestedFor: null,
  ref: NEW, from: OLD, namespaces: ['leo-cal'], keys: [], mergedSha: null, mergedAt: null, verifiedAt: null, ...over,
})

// --- a run that dies ----------------------------------------------------------------------------------------------

test('a run that dies after the commit or after opening the pull request: the next one adopts it', async () => {
  for (const at of ['commitFiles', 'createPull']) {
    const w = world({ findings: onAllSites('CVE-1') })
    w.vulnerable()
    w.fail.set(at, new Error('fetch failed'))
    const first = await run('advance', w.deps)
    assert.match(first.errors.join('\n'), /fetch failed/, at)
    w.fail.clear()
    w.later(6 * HOUR)
    const second = await run('advance', w.deps)
    assert.equal(w.named('commitFiles').length, 0, at)
    assert.equal(w.pulls.size, 1, at)
    assert.equal(w.state.openPr(CHARTS)!.number, 70, at)
    assert.equal(w.state.openPr(CHARTS)!.state, 'pr-open', at)
    assert.equal(w.state.pending(CHARTS), undefined, at)
    assert.deepEqual(second.opened, ['charts#70'], at)
    assert.equal(w.at(CHARTS, 70).headSha, w.state.openPr(CHARTS)!.pushedHead, at)
  }
})

test('a push that never landed is forgotten, and the fix starts over', async () => {
  const w = world({ findings: onAllSites('CVE-1') })
  w.vulnerable()
  w.state.setPending(CHARTS, { branch: 'security/image-charts-nginx-x', head: '', pin: 'charts/nginx', ref: NEW, keys: [], from: OLD, title: 't', body: 'b' })
  await run('advance', w.deps)
  assert.equal(w.named('createPull').length, 1)
  assert.equal(w.named('createPull')[0][2], 'security/image-charts-nginx-20261229T100000Z')
})

test("an adopted branch whose content isn't the bot's own goes to Olli", async () => {
  const w = world({ findings: onAllSites('CVE-1') })
  w.vulnerable()
  w.fail.set('commitFiles', new Error('fetch failed'))
  await run('advance', w.deps)
  w.fail.clear()
  const [key, head] = [...w.branches][0]
  w.trees.set('e'.repeat(40), { ...w.trees.get(head)!, [VALUES]: `${w.trees.get(head)![VALUES]}extra: true\n` })
  w.branches.set(key, 'e'.repeat(40))
  w.later(6 * HOUR)
  const report = await run('advance', w.deps)
  assert.equal(w.state.openPr(CHARTS)!.state, 'flagged')
  assert.match(report.flagged[0], /charts#70: .*changes beyond the pin/)
  assert.deepEqual(w.named('merge'), [])
})

test('a merge the last run made but did not record is picked up, with the time it really happened', async () => {
  const w = await opened()
  w.approve(CHARTS, 70)
  const { pull } = w.deps.forgejo
  w.fail.set('merge', new Error('fetch failed'))
  w.deps.forgejo.pull = async (repo, n) => { if (w.named('merge').length) throw new Error('fetch failed'); return pull(repo, n) }
  await run('advance', w.deps)
  assert.equal(w.state.openPr(CHARTS)!.state, 'pr-open')
  w.fail.clear()
  w.deps.forgejo.pull = pull
  const mergedAt = w.at(CHARTS, 70).mergedAt
  w.later(6 * HOUR)
  w.roll(NGINX.image, NEW)
  w.findings = []
  await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [])
  const [rec] = w.state.prs()
  assert.equal(rec.mergedAt, mergedAt)
  assert.notEqual(rec.verifiedAt, null)
})

// --- merging ------------------------------------------------------------------------------------------------------

test('approved and green merges, and the rollout is followed until it is done', async () => {
  const w = await opened()
  w.approve(CHARTS, 70)
  const sleep = w.deps.sleep
  w.deps.sleep = async ms => { await sleep(ms); w.roll(NGINX.image, NEW) }
  const report = await run('advance', w.deps)
  assert.equal(w.named('merge').length, 1)
  assert.deepEqual(report.merged, ['charts#70'])
  assert.deepEqual(w.state.unverified(), [])
  assert.deepEqual(report.rolloutFailed, [])
  assert.equal(hcEnd(w), '')
})

test('without required checks or an agy workflow Olli is asked and nothing merges', async () => {
  for (const gate of [{ contexts: [], agy: true }, { contexts: ['CI'], agy: false }]) {
    const w = await opened(onAllSites('CVE-1'), { gate: { [CHARTS]: gate } })
    w.approve(CHARTS, 70)
    await run('advance', w.deps)
    assert.deepEqual(w.named('merge'), [])
    assert.equal(w.state.openPr(CHARTS)!.state, 'flagged')
  }
})

test('before a merge the diff is checked again: anything but the pin goes to Olli, once, even with his approval', async () => {
  const cases: [string, RegExp, (w: World) => void][] = [
    ['another line', /changes beyond the pin/, w => { const t = w.trees.get(w.at(CHARTS, 70).headSha)!; t[VALUES] += 'x: 1\n' }],
    ['another file', /changes other files/, w => { w.at(CHARTS, 70).extra.push('README.md') }],
    ['another image than the scanned one', /another image than the one/, w => {
      const p = w.at(CHARTS, 70), base = w.trees.get(`${CHARTS}@main`)!
      Object.assign(w.trees.get(p.headSha)!, applyPin(NGINX, base, `${NEW_TAG}@${digest('b')}`))
    }],
  ]
  for (const [name, reason, tamper] of cases) {
    const w = await opened()
    tamper(w)
    w.approve(CHARTS, 70)
    const report = await run('advance', w.deps)
    assert.deepEqual(w.named('merge'), [], name)
    assert.match(report.flagged.join('\n'), reason, name)
    w.approve(CHARTS, 70, 'APPROVED', 'ollie-admin')
    w.later(6 * HOUR)
    const second = await run('advance', w.deps)
    assert.deepEqual(w.named('merge'), [], name)
    assert.deepEqual(w.named('comment'), [], name)
    assert.match(second.waiting.join('\n'), /charts#70 \(on Olli/, name)
  }
})

test("a head the bot didn't push never merges, not even on Olli's approval", async () => {
  const w = await opened()
  const p = w.at(CHARTS, 70)
  w.trees.set('f'.repeat(40), w.trees.get(p.headSha)!)
  p.headSha = 'f'.repeat(40)
  w.approve(CHARTS, 70, 'APPROVED', 'ollie-admin')
  await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [])
  assert.match(w.named('comment')[0][3], /didn't push/)
})

test('a changes request or a failed check goes to Olli, with no fix round', async () => {
  for (const spoil of [(w: World) => w.approve(CHARTS, 70, 'REQUEST_CHANGES'), (w: World) => { w.at(CHARTS, 70).check = 'failure' }]) {
    const w = await opened()
    spoil(w)
    const report = await run('advance', w.deps)
    assert.equal(w.state.openPr(CHARTS)!.state, 'flagged')
    assert.equal(report.flagged.length, 1)
    assert.deepEqual(w.writes().map(c => c[0]), ['requestReview', 'comment'])
  }
})

test("Olli's own changes request leaves the pull request with him, without a comment each run", async () => {
  const w = await opened()
  w.approve(CHARTS, 70, 'REQUEST_CHANGES', 'ollie-admin')
  await run('advance', w.deps)
  w.later(6 * HOUR)
  const second = await run('advance', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.match(second.waiting.join('\n'), /charts#70 \(on Olli/)
})

test('a merge Forgejo refuses flags Olli once', async () => {
  const w = await opened()
  w.approve(CHARTS, 70)
  w.deps.forgejo.merge = async () => { throw new Error('Forgejo refused the merge: HTTP 409') }
  const report = await run('advance', w.deps)
  assert.match(report.flagged[0], /HTTP 409/)
  assert.equal(w.state.openPr(CHARTS)!.state, 'flagged')
})

test('a pull request closed by hand is not opened again for 30 days', async () => {
  const w = await opened()
  w.at(CHARTS, 70).state = 'closed'
  const report = await run('advance', w.deps)
  // Named with its CVEs and the day the bot looks again: 30 days from 29.12.
  assert.deepEqual(report.handedOff, ["charts#70: closed by hand, so the bot leaves CVE-1 alone until 28.1.2027"])
  assert.match(w.named('ntfy')[0][2], /CVE-1 alone until 28\.1\.2027/)
  w.later(6 * HOUR)
  assert.deepEqual((await run('advance', w.deps)).handedOff, [])
  assert.equal(w.named('createPull').length, 0)
  w.later(29 * DAY - 6 * HOUR)
  await run('advance', w.deps)
  assert.equal(w.named('createPull').length, 0)
  w.later(2 * DAY)
  await run('advance', w.deps)
  assert.equal(w.named('createPull').length, 1)
})

test('a merge whose answer got lost counts as merged at once, so nothing else merges into its rollout', async () => {
  const w = await opened()
  w.approve(CHARTS, 70)
  w.fail.set('merge', new Error('fetch failed'))
  w.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', w.deps)
  assert.equal(w.state.unverified().length, 1)
})

/** An approved Composer pull request, leo_cal#7. */
function composerReady(w: World) {
  w.seen.savePr({ ...composerPr({ number: 7, state: 'pr-open', mergedSha: null }) } as any)
  w.pulls.set(`${LEO}#7`, { state: 'open', headSha: 'c'.repeat(40), mergeSha: null, mergedAt: null, branch: 'x', base: 'main', check: 'success', extra: [], reviews: [{ id: 1, user: 'agy-reviewer', state: 'APPROVED', commitId: 'c'.repeat(40), body: '', submittedAt: iso(T0), dismissed: false }] })
  w.trees.set('c'.repeat(40), {})
}
/** From now on a merge lands, but neither its answer nor a look at the pull request gets through. */
function loseMerges(w: World) {
  const { merge, pull } = w.deps.forgejo
  let lost = false
  w.deps.forgejo.merge = async (repo, n, head) => { await merge(repo, n, head); lost = true; throw new Error('fetch failed') }
  w.deps.forgejo.pull = async (repo, n) => { if (lost) throw new Error('fetch failed'); return pull(repo, n) }
  return () => Object.assign(w.deps.forgejo, { merge, pull })
}

test('an image merge nobody could record holds a Composer merge back until its pull request is read again', async () => {
  const w = await opened()
  w.approve(CHARTS, 70)
  const found = loseMerges(w)
  w.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', w.deps)
  assert.equal(w.at(CHARTS, 70).state, 'merged')
  assert.equal(w.state.openPr(CHARTS)!.state, 'pr-open')
  found()
  composerReady(w)
  w.later(6 * HOUR)
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [])
  assert.match(report.waiting.join('\n'), /leo_cal#7 \(approved; waits for/)
  assert.deepEqual(report.merged, ['charts#70']) // the bot's own merge, not one by hand
})

test('a Composer merge nobody could record holds an image merge back until its pull request is read again', async () => {
  const w = await opened()
  composerReady(w)
  const found = loseMerges(w)
  w.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', w.deps)
  assert.equal(w.at(LEO, 7).state, 'merged')
  assert.equal(w.seen.openPr('leo_cal')!.state, 'pr-open')
  // The Composer pull request still can't be read, and the image one is ready.
  found()
  const { pull } = w.deps.forgejo
  w.deps.forgejo.pull = async (repo, n) => { if (repo === LEO) throw new Error('fetch failed'); return pull(repo, n) }
  w.approve(CHARTS, 70)
  w.later(6 * HOUR)
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [])
  assert.match(report.waiting.join('\n'), /charts#70 \(approved; waits for/)
})

/** Forgejo refuses every merge in this repository, for a conflict say. */
function refuseMerges(w: World, repo: string) {
  const { merge } = w.deps.forgejo, refused = { times: 0 }
  w.deps.forgejo.merge = async (r, n, head) => {
    if (r !== repo) return merge(r, n, head)
    refused.times++
    throw new Error('Forgejo refused the merge: HTTP 409')
  }
  return refused
}

test('an image merge Forgejo keeps refusing does not hold the Composer lane back', async () => {
  const w = await opened()
  w.approve(CHARTS, 70, 'APPROVED', 'ollie-admin')
  refuseMerges(w, CHARTS)
  await run('advance', w.deps)
  w.later(DAY)
  assert.match((await run('advance', w.deps)).waiting.join('\n'), /charts#70 \(on Olli: Forgejo refused the merge again/)
  assert.deepEqual(w.state.merging(), [])
  composerReady(w)
  w.later(DAY)
  await run('advance', w.deps)
  assert.equal(w.at(LEO, 7).state, 'merged')
})

test('a Composer merge Forgejo keeps refusing does not hold the image lane back', async () => {
  const w = await opened()
  composerReady(w)
  w.approve(LEO, 7, 'APPROVED', 'ollie-admin')
  const refused = refuseMerges(w, LEO)
  await run('advance', w.deps)
  assert.equal(w.seen.openPr('leo_cal')!.state, 'flagged')
  assert.ok(refused.times > 1, `refused ${refused.times} times`) // the polls ask again, as Olli's approval stands
  w.approve(CHARTS, 70)
  w.later(DAY)
  await run('advance', w.deps)
  assert.deepEqual(w.seen.merging(), [])
  assert.equal(w.at(CHARTS, 70).state, 'merged')
})

/** Merges in this repository land, by the bot's call or just before it by Olli's hand, but Forgejo answers with a 4xx. */
function landRefused(w: World, repo: string, status: number, by = 'security-bot', readable = true) {
  const { merge, pull } = w.deps.forgejo
  let landed = false
  w.deps.forgejo.merge = async (r, n, head) => {
    await merge(r, n, head)
    if (r !== repo) return
    w.at(r, n).mergedBy = by
    landed = true
    throw new Error(`Forgejo refused the merge: HTTP ${status}`)
  }
  w.deps.forgejo.pull = async (r, n) => { if (landed && r === repo && !readable) throw new Error('fetch failed'); return pull(r, n) }
  return () => Object.assign(w.deps.forgejo, { merge, pull })
}
// Answer, who merged, and what the summary says: 403 is a landed merge whose branch couldn't be deleted.
const LANDED: [number, string, string][] = [[403, 'security-bot', ''], [405, 'ollie-admin', ' (merged by hand)'], [409, 'security-bot', '']]

test('an image merge that landed is followed as one, though Forgejo answered with a refusal', async () => {
  for (const [status, by, said] of LANDED) for (const again of [false, true]) {
    const w = await opened(), what = `${status} ${again}`
    w.approve(CHARTS, 70)
    if (again) w.state.savePr({ ...w.state.openPr(CHARTS)!, mergeRefusedFor: w.at(CHARTS, 70).headSha })
    const restore = landRefused(w, CHARTS, status, by)
    w.deps.sleep = async () => { throw new Error('the run was killed') }
    const report = await run('advance', w.deps)
    assert.deepEqual(report.merged, [`charts#70${said}`], what)
    assert.deepEqual(report.flagged, [], what)
    assert.equal(w.state.unverified()[0]?.mergedSha, w.at(CHARTS, 70).mergeSha, what)
    restore()
    composerReady(w)
    w.later(MIN)
    await run('advance', w.deps)
    assert.equal(w.at(LEO, 7).state, 'open', what)
  }
})

test('a Composer merge that landed is followed as one, though Forgejo answered with a refusal', async () => {
  for (const [status, by, said] of LANDED) for (const again of [false, true]) {
    const w = await opened(), what = `${status} ${again}`
    composerReady(w)
    if (again) w.seen.savePr({ ...w.seen.openPr('leo_cal')!, mergeRefusedFor: 'c'.repeat(40) } as any)
    w.approve(CHARTS, 70)
    w.rollout = 'pending'
    landRefused(w, LEO, status, by)
    w.deps.sleep = async () => { throw new Error('the run was killed') }
    const report = await run('advance', w.deps)
    assert.deepEqual(report.merged, [`leo_cal#7${said}`], what)
    assert.deepEqual(report.flagged, [], what)
    assert.equal(w.seen.unverifiedMerges()[0]?.mergedSha, w.at(LEO, 7).mergeSha, what)
    assert.equal(w.at(CHARTS, 70).state, 'open', what) // the other lane, in the same run
  }
})

test('a refusal whose pull request cannot be read again keeps the other lane waiting, whichever lane asked', async () => {
  for (const again of [false, true]) {
    const w = await opened()
    w.approve(CHARTS, 70)
    if (again) w.state.savePr({ ...w.state.openPr(CHARTS)!, mergeRefusedFor: w.at(CHARTS, 70).headSha })
    const restore = landRefused(w, CHARTS, 405, 'security-bot', false)
    w.deps.sleep = async () => { throw new Error('the run was killed') }
    const report = await run('advance', w.deps)
    assert.equal(w.state.merging().length, 1)
    assert.deepEqual(report.flagged, [])
    assert.match(report.errors.join('\n'), /charts#70: .*HTTP 405/)
    restore()
    composerReady(w)
    w.later(MIN)
    await run('advance', w.deps)
    assert.equal(w.at(LEO, 7).state, 'open')

    const x = await opened()
    composerReady(x)
    if (again) x.seen.savePr({ ...x.seen.openPr('leo_cal')!, mergeRefusedFor: 'c'.repeat(40) } as any)
    x.approve(CHARTS, 70)
    landRefused(x, LEO, 405, 'security-bot', false)
    x.deps.sleep = async () => { throw new Error('the run was killed') }
    const second = await run('advance', x.deps)
    assert.equal(x.seen.merging().length, 1)
    assert.deepEqual(second.flagged, [])
    assert.match(second.errors.join('\n'), /leo_cal#7: .*HTTP 405/)
    assert.equal(x.at(CHARTS, 70).state, 'open')
  }
})

test('a refusal because the pull request was just closed hands it off, whichever lane asked', async () => {
  for (const repo of [CHARTS, LEO]) {
    const w = await opened(), n = repo === LEO ? 7 : 70
    if (repo === LEO) composerReady(w)
    else w.approve(CHARTS, 70)
    w.deps.forgejo.merge = async (r, m) => { w.at(r, m).state = 'closed'; throw new Error('Forgejo refused the merge: HTTP 405') }
    const report = await run('advance', w.deps)
    assert.deepEqual(report.flagged, [])
    assert.match(report.handedOff.join('\n'), new RegExp(`#${n}\\b`))
    assert.equal(w.state.merging().length + w.seen.merging().length, 0)
  }
})

test('who merged is taken from Forgejo, not from what the bot was about to do', async () => {
  for (const [by, said] of [['ollie-admin', 'charts#70 (merged by hand)'], ['security-bot', 'charts#70'], [undefined, "charts#70 (merged; Forgejo doesn't say by whom)"]] as const) {
    for (const merging of [undefined, iso(T0)]) {
      const w = await opened()
      w.state.savePr({ ...w.state.openPr(CHARTS)!, merging })
      Object.assign(w.at(CHARTS, 70), { state: 'merged', mergeSha: 'd'.repeat(40), mergedAt: iso(w.now()), mergedBy: by })
      w.deps.sleep = async () => { throw new Error('the run was killed') }
      assert.deepEqual((await run('advance', w.deps)).merged, [said])
    }
  }
})

test('a dry run does not call a marked pull request that was closed a blocker', async () => {
  const w = await opened()
  composerReady(w)
  w.state.savePr({ ...w.state.openPr(CHARTS)!, merging: iso(T0) })
  w.at(CHARTS, 70).state = 'closed'
  assert.match((await run('dry-run', w.deps)).merged.join('\n'), /leo_cal#7 \(would merge/)
})

test('a dry run looks again at a merge with a lost answer before it calls it a blocker', async () => {
  const merging = iso(T0)
  // The pull request's own mark.
  const w = await opened()
  w.approve(CHARTS, 70)
  w.state.savePr({ ...w.state.openPr(CHARTS)!, merging })
  assert.match((await run('dry-run', w.deps)).merged.join('\n'), /charts#70 \(would merge/)
  assert.equal(w.state.merging().length, 1) // and writes nothing

  // The other lane's, both ways: neither merge landed.
  const x = await opened()
  composerReady(x)
  x.state.savePr({ ...x.state.openPr(CHARTS)!, merging })
  assert.match((await run('dry-run', x.deps)).merged.join('\n'), /leo_cal#7 \(would merge/)
  const y = await opened()
  composerReady(y)
  y.at(LEO, 7).reviews = []
  y.seen.savePr({ ...y.seen.openPr('leo_cal')!, merging })
  y.approve(CHARTS, 70)
  assert.match((await run('dry-run', y.deps)).merged.join('\n'), /charts#70 \(would merge/)

  // One that did land still blocks, and so does one that can't be read.
  for (const readable of [true, false]) {
    const z = await opened()
    composerReady(z)
    z.state.savePr({ ...z.state.openPr(CHARTS)!, merging })
    z.at(CHARTS, 70).state = 'merged'
    const { pull } = z.deps.forgejo
    if (!readable) z.deps.forgejo.pull = async (repo, n) => { if (repo === CHARTS) throw new Error('fetch failed'); return pull(repo, n) }
    const report = await run('dry-run', z.deps)
    assert.match(report.waiting.join('\n'), /leo_cal#7 \(approved; waits for the rollout of charts#70/)
    assert.deepEqual(z.writes(), [])
  }
})

test('a merge that did not land leaves nothing blocked once the pull request was read again', async () => {
  const w = await opened()
  w.approve(CHARTS, 70)
  const { merge } = w.deps.forgejo
  w.deps.forgejo.merge = async () => { throw new Error('fetch failed') }
  w.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', w.deps)
  w.deps.forgejo.merge = merge
  w.later(6 * HOUR)
  await run('advance', w.deps)
  assert.equal(w.named('merge').length, 1)
  assert.equal(w.state.unverified().length, 1)
})

test('the reason of a flag is in the summary even when Forgejo takes neither the review request nor the comment', async () => {
  const w = await opened()
  w.approve(CHARTS, 70, 'REQUEST_CHANGES')
  w.deps.forgejo.requestReview = async () => { throw new Error('Forgejo refused the review request: HTTP 500') }
  const report = await run('advance', w.deps)
  assert.match(report.flagged.join('\n'), /charts#70: agy asked for changes/)
  assert.match(report.errors.join('\n'), /HTTP 500/)
})

test('a CVE whose pull request Olli closed stays closed when another site reports it too', async () => {
  const w = await opened([finding('leo_cal', 'nginx', 'CVE-1')])
  w.at(CHARTS, 70).state = 'closed'
  w.findings = onAllSites('CVE-1')
  await run('advance', w.deps)
  assert.equal(w.named('createPull').length, 0)
})

const bumpChart = (w: World) => w.setMain(CHARTS, { 'drupal/Chart.yaml': fixture(CHARTS, 'drupal/Chart.yaml').replace(/^version: .*$/m, 'version: 0.99.0') })

test('an outdated pull request is closed by the bot, with the reason, and a new one opens from the current main', async () => {
  const cases: [RegExp, (w: World) => void][] = [
    [/chart version/, bumpChart],
    [/pins another image/, w => { w.setMain(CHARTS, applyPin(NGINX, w.trees.get(`${CHARTS}@main`)!, `alpine-202612281200@${digest('c')}`)); w.scans.set(`${NGINX.image}:alpine-202612281200@${digest('c')}`, nginx(['busybox|CVE-1'])) }],
  ]
  for (const [why, move] of cases) for (const flagged of [false, true]) {
    const w = await opened()
    if (flagged) {
      w.approve(CHARTS, 70, 'COMMENT') // agy wants a closer look
      await run('advance', w.deps)
      w.later(6 * HOUR)
    }
    move(w)
    const report = await run('advance', w.deps)
    assert.deepEqual(w.named('close'), [['close', CHARTS, 70]])
    assert.match(w.named('comment')[0][3], why)
    assert.equal(w.state.openPr(CHARTS)!.number, 71)
    assert.deepEqual(report.handedOff, [])
    assert.match(report.waiting.join('\n'), /charts#70 \(closed by the bot/)
    assert.equal(w.named('merge').length, 0)
  }
})

test('an outdated pull request closed by a person was not declined', async () => {
  const w = await opened()
  bumpChart(w)
  w.at(CHARTS, 70).state = 'closed'
  const report = await run('advance', w.deps)
  assert.deepEqual(report.handedOff, [])
  assert.equal(w.state.openPr(CHARTS)!.number, 71)
})

test("the bot's close whose answer got lost, or that failed, is neither a decline nor commented on twice", async () => {
  for (const landed of [true, false]) {
    const w = await opened()
    bumpChart(w)
    const { close } = w.deps.forgejo
    if (landed) w.fail.set('close', new Error('fetch failed'))
    else w.deps.forgejo.close = async () => { throw new Error('fetch failed') }
    w.deps.sleep = async () => { throw new Error('the run was killed') }
    await run('advance', w.deps)
    assert.equal(w.named('comment').length, 1)
    w.fail.clear()
    w.deps.forgejo.close = close
    w.later(6 * HOUR)
    const report = await run('advance', w.deps)
    assert.equal(w.named('comment').length, 0)
    assert.deepEqual(report.handedOff, [])
    assert.equal(w.state.openPr(CHARTS)!.number, 71)
  }
})

test("an outdated pull request with someone's commit, or with changes Olli asked for, stays open with him", async () => {
  for (const mine of [true, false]) {
    const w = await opened()
    if (mine) w.approve(CHARTS, 70, 'REQUEST_CHANGES', 'ollie-admin')
    else { w.trees.set('f'.repeat(40), w.trees.get(w.at(CHARTS, 70).headSha)!); w.at(CHARTS, 70).headSha = 'f'.repeat(40) }
    bumpChart(w)
    await run('advance', w.deps)
    assert.deepEqual(w.named('close'), [])
    assert.equal(w.state.openPr(CHARTS)!.state, 'flagged')
  }
})

test('a dry run only says that it would close an outdated pull request', async () => {
  const w = await opened()
  bumpChart(w)
  const report = await run('dry-run', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.match(report.waiting.join('\n'), /charts#70 \(would close it: .*chart version/)
})

// --- one lane at a time on a site -----------------------------------------------------------------------------------

const composerPr = (over = {}) => ({ site: 'leo_cal', number: 5, branch: 'security/leo_cal-1', state: 'merged' as const, fixRounds: 0, agyRerequestedFor: null, pushedHead: 'c'.repeat(40), pushedAt: iso(T0), openedAt: iso(T0), mergedSha: 'd'.repeat(40), rolloutChecked: false, ...over })

test("an unverified Composer merge on one site holds the chart's merge back", async () => {
  const w = await opened()
  w.approve(CHARTS, 70)
  w.rollout = 'pending'
  w.seen.savePr({ ...composerPr(), mergedAt: iso(w.now()) } as any)
  const report = await run('advance', w.deps)
  // Within the 45 minutes nothing merges; the rollout then counts as failed, and the chart goes on.
  const merge = w.calls.findIndex(c => c[0] === 'merge')
  assert.ok(merge > w.calls.findIndex(c => c[0] === 'rollout'))
  assert.ok(Date.parse(w.at(CHARTS, 70).mergedAt!) - T0 - 6 * HOUR > 45 * MIN)
  assert.equal(report.rolloutFailed.length, 1)
})

test("an unverified image merge, or a hold, holds a Composer merge on that site back", async () => {
  for (const hold of [false, true]) {
    const w = world()
    if (hold) w.state.hold(['leo-cal'], NGINX.image, 'x', 'charts#1 failed')
    else w.state.savePr(record({ state: 'merged', mergedAt: iso(T0), mergedSha: 'd'.repeat(40) }))
    w.seen.savePr({ ...composerPr({ number: 7, state: 'pr-open', mergedSha: null }) } as any)
    w.pulls.set(`${LEO}#7`, { state: 'open', headSha: 'c'.repeat(40), mergeSha: null, mergedAt: null, branch: 'x', base: 'main', check: 'success', extra: [], reviews: [{ id: 1, user: 'agy-reviewer', state: 'APPROVED', commitId: 'c'.repeat(40), body: '', submittedAt: iso(T0), dismissed: false }] })
    const report = await run('advance', w.deps)
    assert.deepEqual(w.named('merge'), [], String(hold))
    assert.match(report.waiting.join('\n'), /leo_cal#7 \(approved; waits for/, String(hold))
  }
})

test("the Composer lane's own unverified merge does not hold its next one back", async () => {
  const w = world()
  w.rollout = 'pending'
  w.seen.savePr({ ...composerPr(), mergedAt: iso(T0) } as any)
  w.seen.savePr({ ...composerPr({ number: 7, state: 'pr-open', mergedSha: null }) } as any)
  w.pulls.set(`${LEO}#7`, { state: 'open', headSha: 'c'.repeat(40), mergeSha: null, mergedAt: null, branch: 'x', base: 'main', check: 'success', extra: [], reviews: [{ id: 1, user: 'agy-reviewer', state: 'APPROVED', commitId: 'c'.repeat(40), body: '', submittedAt: iso(T0), dismissed: false }] })
  w.trees.set('c'.repeat(40), {})
  w.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', w.deps)
  assert.equal(w.named('merge').length, 1)
})

// --- a base image goes to one site first ----------------------------------------------------------------------------

const PHP = pin('leo_cal/php-fpm').image, BASE_REF = `8.5-fpm-alpine-202612290400@${digest('9')}`
const repoOf = (site: string) => `operinko-labs/${site}`
/** Open pull requests that move these sites to the same new base image, and what their rollouts say (done by default). */
async function baseWave(sites = ['kyronautopalvelu', 'leo_cal', 'ruskonkesateatteri'], severity = 'warning') {
  const w = world({ findings: sites.map(site => finding(site, 'php-fpm', 'CVE-1', { severity })) })
  w.tags.set(PHP, [BASE_REF.split('@')[0]])
  for (const site of sites) w.scans.set(`${PHP}:${refIn(pin(`${site}/php-fpm`), fixture(repoOf(site), 'Dockerfile'))}`, php(['busybox|CVE-1']))
  await run('advance', w.deps)
  w.trees.set('0000000', { Dockerfile: fixture(LEO, 'Dockerfile') }) // what every site runs at first
  const rolls = new Map<string, 'done' | 'pending' | 'failed'>()
  w.deps.rollout = site => rolls.get(site.repo) ?? 'done'
  w.later(6 * HOUR)
  const number = (site: string) => w.state.openPr(repoOf(site))!.number, numbers = new Map(sites.map(s => [s, number(s)]))
  const pr = (site: string) => w.at(repoOf(site), numbers.get(site)!)
  const name = (site: string) => `${site}#${numbers.get(site)}`
  return Object.assign(w, { rolls, pr, name, ok: (site: string, user?: string) => w.approve(repoOf(site), numbers.get(site)!, 'APPROVED', user), mergedSites: () => sites.filter(s => pr(s).state === 'merged') })
}
const killed = async () => { throw new Error('the run was killed') }

test('a new base image merges on one site, and on the others once it is healthy there', async () => {
  const w = await baseWave()
  for (const s of ['kyronautopalvelu', 'leo_cal', 'ruskonkesateatteri']) { w.ok(s); w.rolls.set(s, 'pending') }
  let polls = 0
  const seen: string[][] = []
  w.deps.sleep = async ms => { clock(w, ms); seen.push(w.mergedSites()); if (++polls === 4) w.rolls.set('kyronautopalvelu', 'done') }
  const report = await run('advance', w.deps)
  assert.deepEqual(seen.slice(0, 5), Array(5).fill(['kyronautopalvelu']))
  assert.equal(seen[5].length, 3) // the rest together
  assert.equal(report.merged.length, 3)
  assert.deepEqual(report.flagged, [])
})

test('a base image that fixes a critical CVE merges on every site at once', async () => {
  const w = await baseWave(undefined, 'critical')
  for (const s of ['kyronautopalvelu', 'leo_cal', 'ruskonkesateatteri']) { w.ok(s); w.rolls.set(s, 'pending') }
  w.deps.sleep = killed
  const report = await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal', 'ruskonkesateatteri'])
  assert.deepEqual(report.flagged, [])
})

test('a CVE that becomes critical while its pull requests are open ends their wait', async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu')
  w.ok('leo_cal')
  w.rolls.set('kyronautopalvelu', 'pending')
  w.deps.sleep = killed
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
  w.findings = w.findings.map(f => ({ ...f, severity: 'critical' }))
  w.later(8 * MIN)
  let polls = 0
  w.deps.sleep = async ms => { if (++polls === 2) await killed(); clock(w, ms) } // the scan sees the new rating, the next look acts on it
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal'])
})

test('a base image that failed on one site still asks Olli before the next, critical or not', async () => {
  const w = await baseWave(undefined, 'critical')
  w.ok('kyronautopalvelu')
  w.rolls.set('kyronautopalvelu', 'failed')
  await run('advance', w.deps)
  w.ok('leo_cal')
  w.later(8 * HOUR)
  const report = await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
  assert.match(report.flagged.join('\n'), /leo_cal#\d+: .*failed to roll out on kyronautopalvelu/)
})

test('a run that died before it recorded a critical pull request still knows that it is critical', async () => {
  const w = world({ findings: [finding('leo_cal', 'php-fpm', 'CVE-1', { severity: 'critical' })] })
  w.tags.set(PHP, [BASE_REF.split('@')[0]])
  w.scans.set(`${PHP}:${refIn(pin('leo_cal/php-fpm'), fixture(LEO, 'Dockerfile'))}`, php(['busybox|CVE-1']))
  w.fail.set('createPull', new Error('the run was killed'))
  await run('advance', w.deps)
  w.fail.clear()
  w.findings = []
  w.later(8 * MIN)
  await run('advance', w.deps)
  assert.equal(w.state.openPr(LEO)!.critical, true)
})

test('the others wait by name for the first site, also when the run ended before its check', async () => {
  const w = await baseWave()
  for (const s of ['kyronautopalvelu', 'leo_cal']) w.ok(s)
  w.rolls.set('kyronautopalvelu', 'pending')
  w.deps.sleep = killed
  const first = await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
  assert.match(first.waiting.join('\n'), /leo_cal#\d+ \(approved; waits for the same base image to roll out on kyronautopalvelu/)
  w.later(8 * MIN)
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
  w.rolls.clear()
  w.later(8 * MIN)
  w.deps.sleep = async ms => clock(w, ms)
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal'])
})

test('a base image that failed on one site merges on another only when Olli says so, who is asked once', async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu')
  w.ok('leo_cal')
  w.rolls.set('kyronautopalvelu', 'failed')
  const report = await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
  assert.match(report.flagged.join('\n'), /leo_cal#\d+: .*failed to roll out on kyronautopalvelu/)
  assert.equal(w.named('comment').length, 1)
  w.later(8 * HOUR)
  const second = await run('advance', w.deps)
  assert.deepEqual([second.flagged, w.named('comment')], [[], []])
  assert.match(second.waiting.join('\n'), /leo_cal#\d+ \(on Olli/)
  w.ok('leo_cal', 'ollie-admin')
  w.later(8 * HOUR)
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal'])
})

test('a base image that failed on a site which went back to its old one still asks Olli', async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu')
  w.ok('leo_cal')
  w.deps.rollout = (site, sha) => (site.repo === 'kyronautopalvelu' && w.pr(site.repo).mergeSha?.startsWith(sha) && w.siteTags.get(site.repo) !== `sha-${sha}` ? 'pending' : 'done')
  w.siteTags.set('kyronautopalvelu', 'sha-1234567')
  w.trees.set('1234567', w.trees.get('0000000')!)
  const report = await run('advance', w.deps)
  assert.deepEqual(w.state.holds(), [])
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
  assert.match(report.flagged.join('\n'), /leo_cal#\d+: .*failed to roll out on kyronautopalvelu/)
})

test("Olli's approval does not skip the wait for a first site that is still rolling out", async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu')
  w.ok('leo_cal', 'ollie-admin')
  w.rolls.set('kyronautopalvelu', 'pending')
  w.deps.sleep = killed
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
})

test('a site whose pull request is with Olli, or waits for agy, does not keep the others from going first', async () => {
  const w = await baseWave()
  w.approve(repoOf('kyronautopalvelu'), Number(w.name('kyronautopalvelu').split('#')[1]), 'REQUEST_CHANGES')
  w.ok('ruskonkesateatteri') // leo_cal has no review yet
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['ruskonkesateatteri'])
})

/** Someone else moves the site's main to the new base image. */
function byHand(w: Awaited<ReturnType<typeof baseWave>>, site: string) {
  w.setMain(repoOf(site), w.trees.get(w.pr(site).headSha)!)
  Object.assign(w.pr(site), { state: 'merged', mergeSha: 'd'.repeat(40), mergedAt: iso(w.now()), mergedBy: 'ollie-admin' })
}

test('a first merge by hand counts, even one the bot has not come to yet', async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu') // looked at before ruskonkesateatteri
  byHand(w, 'ruskonkesateatteri')
  w.rolls.set('ruskonkesateatteri', 'pending')
  w.deps.sleep = killed
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['ruskonkesateatteri'])
  w.rolls.clear()
  w.later(MIN)
  w.deps.sleep = async ms => clock(w, ms)
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'ruskonkesateatteri'])
})

test('a first merge without a clear answer counts as one', async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu')
  w.ok('leo_cal')
  const { merge } = w.deps.forgejo
  w.deps.forgejo.merge = async (repo, n, head) => { if (repo === repoOf('kyronautopalvelu')) throw new Error('fetch failed'); return merge(repo, n, head) }
  w.deps.sleep = killed
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), [])
})

test('a site that runs the base image without a pull request of the bot is proof enough; one that only pins it is not', async () => {
  const sites = ['leo_cal', 'ruskonkesateatteri']
  const start = async () => {
    const w = await baseWave(sites)
    for (const s of sites) w.ok(s)
    const other = pin('medikabalans/php-fpm')
    w.setMain(other.repo, applyPin(other, { Dockerfile: fixture(other.repo, 'Dockerfile') }, BASE_REF))
    w.trees.set('1234567', w.trees.get(`${other.repo}@main`)!)
    return w
  }
  const w = await start()
  w.siteTags.set('medikabalans', 'sha-1234567')
  w.rolls.set('leo_cal', 'pending')
  w.deps.sleep = killed
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), sites)

  // Its image isn't out: a wait, and Olli's once a day has gone by without it.
  const x = await start()
  x.siteTags.set('medikabalans', 'sha-7654321')
  x.trees.set('7654321', { Dockerfile: fixture(repoOf('medikabalans'), 'Dockerfile') })
  assert.match((await run('advance', x.deps)).waiting.join('\n'), /leo_cal#\d+ \(approved; waits for the same base image to roll out on medikabalans/)
  assert.deepEqual(x.mergedSites(), [])
  x.later(DAY)
  const asked = await run('advance', x.deps)
  assert.deepEqual(x.mergedSites(), [])
  assert.match(asked.flagged.join('\n'), /leo_cal#\d+: .*medikabalans/)
  x.later(HOUR)
  x.ok('leo_cal', 'ollie-admin')
  await run('advance', x.deps)
  assert.deepEqual(x.mergedSites(), ['leo_cal'])
})

/** The site runs what its main has now. */
function deployed(w: Awaited<ReturnType<typeof baseWave>>, site: string) {
  w.trees.set('1234567', w.trees.get(`${repoOf(site)}@main`)!)
  w.siteTags.set(site, 'sha-1234567')
  w.rolls.set(site, 'done')
}

test("Olli's approval from before a failure does not count after it, and after one the sites still go one at a time", async () => {
  const w = await baseWave()
  for (const s of ['kyronautopalvelu', 'leo_cal', 'ruskonkesateatteri']) w.ok(s, 'ollie-admin')
  w.rolls.set('kyronautopalvelu', 'failed')
  const report = await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
  assert.equal(report.flagged.length, 2)
  assert.equal(w.named('comment').length, 2) // once each, though the polls went on
  w.later(8 * HOUR)
  const quiet = await run('advance', w.deps)
  assert.deepEqual([quiet.flagged, w.named('comment')], [[], []])
  assert.match(quiet.waiting.join('\n'), /leo_cal#\d+ \(on Olli: .*kyronautopalvelu/)

  // Approved again, now that he knows.
  for (const s of ['leo_cal', 'ruskonkesateatteri']) { w.ok(s, 'ollie-admin'); w.rolls.set(s, 'pending') }
  w.later(HOUR)
  w.deps.sleep = killed
  const third = await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal'])
  assert.match(third.waiting.join('\n'), /ruskonkesateatteri#\d+ \(approved; waits for the same base image to roll out on leo_cal/)
  // That one fails too: news, so he is asked about the last one again.
  w.rolls.set('leo_cal', 'failed')
  w.later(HOUR)
  w.deps.sleep = async ms => clock(w, ms)
  assert.match((await run('advance', w.deps)).flagged.join('\n'), /ruskonkesateatteri#\d+: .*on leo_cal/)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal'])
})

test("Olli's approval counts only once the bot has told him of the failure there", async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu')
  w.rolls.set('kyronautopalvelu', 'failed')
  let approved = false
  w.deps.sleep = async ms => {
    clock(w, ms)
    // Judged, but the summary isn't out and nothing asks about leo_cal yet: the run still waits for agy elsewhere.
    if (!approved && w.state.prs().some(r => r.failures)) { approved = true; w.ok('leo_cal', 'ollie-admin') }
  }
  const report = await run('advance', w.deps)
  assert.ok(approved)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'])
  assert.match(report.flagged.join('\n'), /leo_cal#\d+: .*failed to roll out on kyronautopalvelu/)
  assert.equal(w.named('comment').length, 1)
  w.later(8 * HOUR)
  await run('advance', w.deps)
  assert.deepEqual([w.named('comment'), w.mergedSites()], [[], ['kyronautopalvelu']])
  w.ok('leo_cal', 'ollie-admin')
  w.later(HOUR)
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal'])
})

test('an approval from between the end of the one-day wait and the question does not count', async () => {
  const w = await baseWave(['leo_cal'])
  const other = pin('medikabalans/php-fpm')
  w.setMain(other.repo, applyPin(other, { Dockerfile: fixture(other.repo, 'Dockerfile') }, BASE_REF))
  w.ok('leo_cal')
  await run('advance', w.deps)
  w.later(DAY + HOUR)
  w.ok('leo_cal', 'ollie-admin')
  w.later(HOUR)
  const report = await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), [])
  assert.match(report.flagged.join('\n'), /leo_cal#\d+: medikabalans/)
  w.later(HOUR)
  assert.deepEqual((await run('advance', w.deps)).flagged, [])
  w.ok('leo_cal', 'ollie-admin')
  w.later(HOUR)
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['leo_cal'])
})

test('a run that dies around the question neither loses it nor merges', async () => {
  for (const landed of [true, false]) for (const user of ['agy-reviewer', 'ollie-admin']) {
    const w = await baseWave(), what = `${landed} ${user}`
    w.ok('kyronautopalvelu')
    w.rolls.set('kyronautopalvelu', 'failed')
    await run('advance', w.deps)
    w.ok('leo_cal', user)
    w.later(HOUR)
    const { comment } = w.deps.forgejo
    if (landed) w.fail.set('comment', new Error('fetch failed'))
    else w.deps.forgejo.comment = async () => { throw new Error('fetch failed') }
    w.deps.sleep = killed
    await run('advance', w.deps)
    w.fail.clear()
    w.deps.forgejo.comment = comment
    w.later(HOUR)
    await run('advance', w.deps)
    assert.equal(w.named('comment').length, landed ? 0 : 1, what)
    assert.deepEqual(w.mergedSites(), ['kyronautopalvelu'], what)
    w.later(HOUR)
    w.ok('leo_cal', 'ollie-admin')
    await run('advance', w.deps)
    assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal'], what)
  }
})

test('a merge by hand starts the wait, however old the waiting pull request is', async () => {
  for (const user of ['ollie-admin', 'agy-reviewer']) {
    const w = await baseWave()
    w.later(10 * HOUR)
    w.ok('kyronautopalvelu', user)
    w.later(10 * HOUR)
    byHand(w, 'ruskonkesateatteri')
    w.rolls.set('ruskonkesateatteri', 'pending')
    w.deps.sleep = killed
    const report = await run('advance', w.deps)
    assert.deepEqual(w.mergedSites(), ['ruskonkesateatteri'], user)
    assert.doesNotMatch(report.flagged.join('\n'), /kyronautopalvelu/, user)
    assert.match(report.waiting.join('\n'), /kyronautopalvelu#\d+ \(approved; waits for the same base image to roll out on ruskonkesateatteri/, user)
  }
})

test('a merge without an answer that never landed, closed by a person, holds nobody back', async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu')
  const { merge } = w.deps.forgejo
  w.deps.forgejo.merge = async () => { throw new Error('fetch failed') }
  w.deps.sleep = killed
  await run('advance', w.deps)
  w.deps.forgejo.merge = merge
  w.pr('kyronautopalvelu').state = 'closed'
  w.ok('leo_cal')
  w.later(HOUR)
  await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['leo_cal'])
  assert.equal(w.state.prs().find(r => r.repo === repoOf('kyronautopalvelu'))!.merging, undefined)

  // A record from before that was cleared.
  const x = await baseWave()
  x.state.savePr({ ...x.state.openPr(repoOf('kyronautopalvelu'))!, state: 'closed', merging: iso(T0) })
  x.pr('kyronautopalvelu').state = 'closed'
  x.ok('leo_cal')
  await run('advance', x.deps)
  assert.deepEqual(x.mergedSites(), ['leo_cal'])
})

test('a first site that was only late, and is healthy on the base image now, lets the others go', async () => {
  const w = await baseWave()
  w.ok('kyronautopalvelu')
  w.rolls.set('kyronautopalvelu', 'pending')
  await run('advance', w.deps)
  assert.equal(Object.keys(w.state.prs().find(r => r.repo === repoOf('kyronautopalvelu'))!.failures!).length, 1)
  deployed(w, 'kyronautopalvelu')
  w.ok('leo_cal')
  w.later(8 * HOUR)
  const report = await run('advance', w.deps)
  assert.deepEqual(w.mergedSites(), ['kyronautopalvelu', 'leo_cal'])
  assert.deepEqual(report.flagged, [])
})

test('a dry run says that one site would merge first and the others would wait for it', async () => {
  const w = await baseWave()
  for (const s of ['kyronautopalvelu', 'leo_cal']) w.ok(s)
  const report = await run('dry-run', w.deps)
  assert.equal(report.merged.length, 1)
  assert.match(report.merged[0], /kyronautopalvelu#\d+ \(would merge/)
  assert.match(report.waiting.join('\n'), /leo_cal#\d+ \(approved; waits for the same base image to roll out on kyronautopalvelu/)
  assert.deepEqual(w.writes(), [])
})

// --- rollouts -----------------------------------------------------------------------------------------------------

test('a chart rollout is judged only where the image ran before the merge', async () => {
  const w = world({ findings: onAllSites('CVE-1') })
  w.vulnerable()
  w.pods.set('ruoka', [{ image: 'other/image:1' }])
  await run('advance', w.deps)
  w.later(6 * HOUR)
  w.approve(CHARTS, 70)
  w.deps.sleep = async ms => { clock(w, ms); w.roll(NGINX.image, NEW, {}, SITES.map(s => s.namespace).filter(n => n !== 'ruoka')) }
  await run('advance', w.deps)
  assert.deepEqual(w.state.unverified(), [])
  assert.deepEqual(w.state.holds(), [])
})

test('a failed chart rollout: priority 5, a hold on that namespace, and no second chart merge until it is healthy', async () => {
  const w = await merged()
  w.roll(NGINX.image, NEW)
  w.roll(NGINX.image, NEW, { crash: true }, ['ruoka'])
  const report = await run('advance', w.deps)
  assert.match(report.rolloutFailed.join('\n'), /charts#70 in ruoka/)
  assert.equal(report.rolloutFailed.length, 1)
  assert.equal(w.named('ntfy')[0][3], 5)
  assert.deepEqual(w.state.holds().map(h => [h.namespace, h.image, h.ref]), [['ruoka', NGINX.image, NEW]])

  // Another chart change is approved, and has to wait.
  const VINYL = pin('charts/varnish'), vinyl = refIn(VINYL, fixture(CHARTS, VALUES))
  w.findings = [finding('leo_cal', 'varnish', 'CVE-6')]
  w.scans.set(`${VINYL.image}:${vinyl}`, scanOf(['curl|CVE-6']))
  w.digests.set(`${VINYL.image}:9.1`, digest('c'))
  w.later(DAY)
  const second = await run('advance', w.deps)
  assert.deepEqual(second.rolloutFailed, []) // told once
  assert.match(second.waiting.join('\n'), /ruoka \(on hold/)
  w.approve(CHARTS, 71)
  w.later(6 * HOUR)
  const third = await run('advance', w.deps)
  assert.deepEqual(w.named('merge'), [])
  assert.match(third.waiting.join('\n'), /charts#71 \(approved; waits for/)

  // Healthy again on the held image: the hold goes and the change merges.
  w.roll(NGINX.image, NEW)
  w.later(6 * HOUR)
  await run('advance', w.deps)
  assert.deepEqual(w.state.holds(), [])
  assert.equal(w.named('merge').length, 1)
})

test('a hold ends with the site healthy on the old image too, whose fix the bot does not try again', async () => {
  const w = await merged()
  w.roll(NGINX.image, NEW, { crash: true })
  await run('advance', w.deps)
  assert.equal(w.state.holds().length, 5)
  w.setMain(CHARTS, { [VALUES]: fixture(CHARTS, VALUES) })
  w.roll(NGINX.image, OLD, { ready: false })
  w.later(6 * HOUR)
  const report = await run('advance', w.deps)
  assert.equal(w.state.holds().length, 5)
  w.roll(NGINX.image, OLD)
  w.later(DAY)
  await run('advance', w.deps)
  assert.deepEqual(w.state.holds(), [])
  assert.equal(w.named('createPull').length, 0)
  assert.match(report.flagged.join('\n'), /already failed to roll out/)
})

test('failing pods count only when they still fail 10 minutes later, across runs too', async () => {
  const w = await merged()
  w.roll(NGINX.image, NEW, { crash: true })
  let polls = 0
  w.deps.sleep = async ms => { clock(w, ms); if (++polls === 2) w.roll(NGINX.image, NEW) }
  const report = await run('advance', w.deps)
  assert.deepEqual(report.rolloutFailed, [])
  assert.deepEqual(w.state.holds(), [])
  assert.deepEqual(w.state.unverified(), [])

  const x = await merged()
  x.roll(NGINX.image, NEW, { crash: true })
  x.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', x.deps)
  assert.deepEqual(x.state.holds(), [])
  x.later(11 * MIN)
  const again = await run('advance', x.deps)
  assert.equal(x.state.holds().length, 5)
  assert.equal(again.rolloutFailed.length, 5)
})

test('a chart rollout still pending after 2 hours failed; at 1 hour it is waited for', async () => {
  const w = await merged()
  w.later(HOUR - 90 * MIN + 30 * MIN) // the polls add 90 minutes
  const first = await run('advance', w.deps)
  assert.deepEqual(first.rolloutFailed, [])
  w.later(HOUR)
  const second = await run('advance', w.deps)
  assert.equal(second.rolloutFailed.length, 5)
  assert.match(second.rolloutFailed[0], /2 hours/)
})

test('a failure is told again when the summary could not be sent', async () => {
  const w = await merged()
  w.roll(NGINX.image, NEW, { crash: true }, ['ruoka'])
  w.roll(NGINX.image, NEW, {}, SITES.map(s => s.namespace).filter(n => n !== 'ruoka'))
  w.ntfyFails = true
  await run('advance', w.deps)
  assert.equal(hcEnd(w), '/fail')
  w.ntfyFails = false
  w.later(6 * HOUR)
  assert.equal((await run('advance', w.deps)).rolloutFailed.length, 1)
  w.later(6 * HOUR)
  assert.equal((await run('advance', w.deps)).rolloutFailed.length, 0)
})

const PHP_NEW = '8.5-fpm-alpine-202612290400'
function sitePin(w: World) {
  const p = pin('leo_cal/php-fpm')
  w.findings = [finding('leo_cal', 'php-fpm', 'CVE-1')]
  w.tags.set(p.image, [PHP_NEW])
  w.scans.set(`${p.image}:${SITE_BASE}`, php(['busybox|CVE-1']))
}

test("a site's php-fpm bump is followed by its merge commit, for 45 minutes", async () => {
  const w = world()
  sitePin(w)
  await run('advance', w.deps)
  assert.equal(w.named('createPull')[0][1], LEO)
  w.approve(LEO, 70)
  w.rollout = 'pending'
  w.later(6 * HOUR)
  const report = await run('advance', w.deps)
  assert.equal(w.named('rollout')[0][2], w.at(LEO, 70).mergeSha!.slice(0, 7))
  assert.match(report.rolloutFailed[0], /leo_cal#70 in leo-cal: .*45 minutes/)
  assert.deepEqual(w.state.holds().map(h => [h.namespace, h.image]), [['leo-cal', `${HARBOR}/leo_cal`]])
  w.later(6 * HOUR)
  assert.match((await run('advance', w.deps)).waiting.join('\n'), /leo-cal \(on hold: leo_cal#70/)
  w.rollout = 'done'
  w.later(6 * HOUR)
  await run('advance', w.deps)
  assert.deepEqual(w.state.holds(), [])
})

test('a change that never reached a site is told as failed, without a hold: the site is healthy on its old image', async () => {
  const w = world()
  sitePin(w)
  await run('advance', w.deps)
  w.approve(LEO, 70)
  w.later(6 * HOUR)
  w.siteTags.set('leo_cal', 'sha-1234567')
  const deps = w.deps, { merge } = deps.forgejo
  deps.forgejo.merge = async (repo, n, head) => { await merge(repo, n, head); w.rollouts.set(w.at(repo, n).mergeSha!.slice(0, 7), 'pending') }
  const report = await run('advance', deps)
  assert.match(report.rolloutFailed[0], /leo_cal#70 in leo-cal: .*45 minutes.*healthy on the image it runs/)
  assert.deepEqual(w.state.holds(), [])
  assert.deepEqual(w.state.unverified(), [])

  const x = await merged() // a chart: every pod stays on the old image
  x.later(2 * HOUR)
  assert.equal((await run('advance', x.deps)).rolloutFailed.length, 5)
  assert.deepEqual(x.state.holds(), [])
})

test('a rollout past its time counts as failed only when it still is not done 10 minutes later', async () => {
  // The chart landed between two runs, and one pod happens to be unready when the next one looks.
  const w = await merged()
  w.roll(NGINX.image, NEW)
  w.roll(NGINX.image, NEW, { ready: false }, ['ruoka'])
  w.later(8 * HOUR)
  w.deps.sleep = async ms => { clock(w, ms); w.roll(NGINX.image, NEW) }
  const report = await run('advance', w.deps)
  assert.deepEqual(report.rolloutFailed, [])
  assert.deepEqual([w.state.holds(), w.state.unverified()], [[], []])
  assert.equal(w.state.prs()[0].failures, undefined)

  // Still unready 10 minutes on, though the run that saw it first died.
  const x = await merged()
  x.roll(NGINX.image, NEW)
  x.roll(NGINX.image, NEW, { ready: false }, ['ruoka'])
  x.later(8 * HOUR)
  x.deps.sleep = async () => { throw new Error('the run was killed') }
  assert.deepEqual((await run('advance', x.deps)).rolloutFailed, [])
  x.later(11 * MIN)
  assert.match((await run('advance', x.deps)).rolloutFailed.join('\n'), /charts#70 in ruoka: .*2 hours/)
  assert.deepEqual(x.state.holds().map(h => h.namespace), ['ruoka'])
})

test('a hold ends once no Deployment of the namespace has the image, and none of its pods for 10 minutes', async () => {
  const w = world()
  w.state.hold(['ruoka'], NGINX.image, NEW, 'charts#70 failed')
  w.templates.set('ruoka', [])
  let polls = 0
  // A release being installed anew has no Deployment for a moment.
  w.pods.set('ruoka', [])
  w.deps.sleep = async ms => { clock(w, ms); if (++polls === 1) w.templates.set('ruoka', [`${NGINX.image}:${NEW}`]) }
  const first = await run('advance', w.deps)
  assert.equal(w.state.holds().length, 1)
  assert.match(first.waiting.join('\n'), /ruoka \(on hold/)

  w.templates.set('ruoka', [])
  w.later(8 * HOUR)
  w.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', w.deps)
  assert.equal(w.state.holds().length, 1) // the moment before doesn't count
  w.later(11 * MIN)
  assert.match((await run('dry-run', w.deps)).waiting.join('\n'), /ruoka \(.*would end its hold/)
  assert.equal(w.state.holds().length, 1)
  await run('advance', w.deps)
  assert.deepEqual(w.state.holds(), [])
})

test('a hold stays while the workload with the held image has no pods, whatever else runs there', async () => {
  const DRAGONFLY = pin('charts/dragonfly').image
  const cases: [string, string, (w: World) => void][] = [
    ['the Deployment is at 0 pods', NGINX.image, w => { w.templates.set('ruoka', [`${NGINX.image}:${NEW}`]) }],
    ["the site's own Deployment is gone", NGINX.image, w => { w.templates.delete('ruoka') }],
    ['a StatefulSet, which the bot may not read', DRAGONFLY, () => {}],
  ]
  for (const [what, image, arrange] of cases) {
    const w = world()
    w.state.hold(['ruoka'], image, 'x', 'charts#70 failed')
    w.pods.set('ruoka', [{ image: 'wodby/vinyl:9' }])
    w.sitePods = false
    arrange(w)
    await run('advance', w.deps)
    w.later(8 * HOUR)
    await run('advance', w.deps)
    assert.equal(w.state.holds().length, 1, what)
  }
})

test('a merge by hand is judged where the image runs when the merge is found', async () => {
  const w = await opened()
  const p = w.at(CHARTS, 70)
  w.setMain(CHARTS, w.trees.get(p.headSha)!)
  Object.assign(p, { state: 'merged', mergeSha: 'd'.repeat(40), mergedAt: iso(w.now()) })
  w.pods.set('ruoka', [{ image: 'other/image:1' }])
  w.deps.sleep = async () => { throw new Error('the run was killed') }
  await run('advance', w.deps)
  assert.deepEqual(w.state.unverified()[0].namespaces, SITES.map(s => s.namespace).filter(n => n !== 'ruoka'))
})

test('a lab-images merge is done once its build has pushed a newer dated tag, and flagged when none comes', async () => {
  for (const built of [true, false]) {
    const w = world({ findings: [finding('lab-images', 'nginx-brotli', 'CVE-1')] })
    const lab = pin('lab-images/nginx-brotli'), base = refIn(lab, fixture(LAB, lab.path))
    w.scans.set(`${lab.image}:${base}`, nginx(['busybox|CVE-1']))
    w.digests.set(`${lab.image}:alpine`, digest('a'))
    await run('advance', w.deps)
    w.approve(LAB, 70)
    w.later(HOUR)
    const { pull } = w.deps.forgejo
    // The live Forgejo gives local time; the tags are in UTC.
    w.deps.forgejo.pull = async (repo, n) => { const p = await pull(repo, n); return { ...p, mergedAt: p.mergedAt && iso(Date.parse(p.mergedAt) + 2 * HOUR).replace('Z', '+02:00') } }
    const sleep = w.deps.sleep
    // Without a build of its own, the merge must not be satisfied by one from before it.
    w.deps.sleep = async ms => { await sleep(ms); w.tags.set(NGINX.image, [OLD_TAG, built ? 'alpine-202612291245' : 'alpine-202612291229']) }
    let report = await run('advance', w.deps)
    assert.equal(w.named('merge').length, 1)
    w.later(HOUR)
    w.findings = []
    if (!built) report = await run('advance', w.deps)
    assert.deepEqual(w.state.unverified(), [], String(built))
    assert.equal(report.flagged.length, built ? 0 : 1)
    assert.deepEqual(report.rolloutFailed, [])
  }
})

// --- rebuilds -----------------------------------------------------------------------------------------------------

/** A CVE of the site's own layer: the base image doesn't have it, the running image does. */
function ownLayer(findings: any[] = []) {
  const w = world({ findings: [finding('leo_cal', 'php-fpm', 'CVE-1'), ...findings] })
  w.scans.set(`${HARBOR}/leo_cal:sha-0000000`, php(['icu|CVE-1']))
  return w
}

test("a CVE of the site's own layer starts the site's build once a day, saved before Forgejo is asked", async () => {
  const w = ownLayer()
  w.deps.forgejo.dispatch = async (repo, workflow) => {
    w.calls.push(['dispatch', repo, workflow])
    assert.equal(w.state.rebuild('leo_cal/php-fpm')!.run, null)
    throw new Error('fetch failed') // it may have started all the same
  }
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('dispatch'), [['dispatch', LEO, 'ci.yml']])
  assert.match(report.errors.join('\n'), /fetch failed/)
  w.later(6 * HOUR)
  const second = await run('advance', w.deps)
  assert.deepEqual(w.named('dispatch'), [])
  assert.match(second.flagged.join('\n'), /leo_cal\/php-fpm.*started/)
})

test('a rebuild that rolls out and clears nothing is tried twice, then Olli is asked', async () => {
  const w = ownLayer()
  let build = 0
  const sleep = w.deps.sleep
  w.deps.sleep = async ms => {
    await sleep(ms)
    const tag = `sha-111111${build}-2026`
    w.siteTags.set('leo_cal', tag)
    w.scans.set(`${HARBOR}/leo_cal:${tag}`, php(['icu|CVE-1']))
  }
  const first = await run('advance', w.deps)
  assert.match(first.rebuilt[0], /leo_cal\/php-fpm.*ci\.yml.*CVE-1/)
  build = 1
  w.later(DAY)
  await run('advance', w.deps)
  assert.equal(w.named('dispatch').length, 1)
  w.later(DAY)
  const third = await run('advance', w.deps)
  assert.equal(w.named('dispatch').length, 0)
  assert.match(third.flagged.join('\n'), /rebuilding did not clear it/)
  w.later(DAY)
  assert.deepEqual((await run('advance', w.deps)).flagged, [])
})

test('a failed build is told the first time and counts as a try', async () => {
  const w = ownLayer()
  w.runs.set(900, 'failure').set(901, 'failure')
  const first = await run('advance', w.deps)
  assert.match(first.flagged.join('\n'), /leo_cal\/php-fpm.*failed/)
  w.later(DAY + MIN)
  await run('advance', w.deps)
  assert.equal(w.named('dispatch').length, 1)
  w.later(DAY + MIN)
  const third = await run('advance', w.deps)
  assert.equal(w.named('dispatch').length, 0)
  assert.match(third.flagged.join('\n'), /rebuilding did not clear it/)
})

test('a rebuild that never reaches the site is told and counted, without a hold', async () => {
  const w = ownLayer()
  const report = await run('advance', w.deps) // the Deployment keeps the old tag
  assert.match(report.rolloutFailed.join('\n'), /leo_cal\/php-fpm/)
  assert.deepEqual(w.state.holds(), [])
  assert.equal(w.state.rebuildsTried('image|leo_cal|php-fpm|busybox|CVE-1'), 1)
})

test('a rebuild that breaks the site puts it on hold until it is healthy', async () => {
  const w = ownLayer()
  w.rollouts.set('1111111', 'failed')
  const sleep = w.deps.sleep
  w.deps.sleep = async ms => { await sleep(ms); w.siteTags.set('leo_cal', 'sha-1111111-202612291010') }
  const report = await run('advance', w.deps)
  assert.match(report.rolloutFailed.join('\n'), /leo_cal\/php-fpm/)
  assert.equal(w.state.held(['leo-cal']).length, 1)
  w.rollouts.clear()
  w.later(6 * HOUR)
  await run('advance', w.deps)
  assert.deepEqual(w.state.holds(), [])
})

test("a base image's CVE that has to wait doesn't hold up a rebuild for the site's own one", async () => {
  const w = ownLayer([finding('leo_cal', 'php-fpm', 'CVE-2'), finding('lab-images', 'drupal-php-fpm', 'CVE-2')])
  const lab = pin('lab-images/drupal-php-fpm'), p = pin('leo_cal/php-fpm')
  w.scans.set(`${p.image}:${SITE_BASE}`, php(['curl|CVE-2']))
  w.scans.set(`${HARBOR}/drupal-php-fpm:8.5-fpm-alpine`, php(['curl|CVE-2']))
  assert.equal(lab.builtBy, undefined)
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('dispatch').map(c => c[2]).sort(), ['ci.yml', 'drupal-php-fpm.yml'])
  assert.match(report.waiting.join('\n'), /leo_cal\/php-fpm.*CVE-2.*lab-images\/drupal-php-fpm/)
})

test('a lab-images rebuild runs the pin\'s workflow, and a finished one is forgotten once its findings are gone', async () => {
  const w = world({ findings: [finding('lab-images', 'nginx-brotli', 'CVE-1')] })
  w.scans.set(`${HARBOR}/nginx-brotli:alpine`, nginx(['busybox|CVE-1']))
  await run('advance', w.deps)
  assert.deepEqual(w.named('dispatch'), [['dispatch', LAB, 'nginx-brotli.yml']])
  assert.equal(w.state.rebuild('lab-images/nginx-brotli')!.state, 'done')
  w.findings = []
  w.later(DAY)
  await run('advance', w.deps)
  assert.equal(w.state.rebuild('lab-images/nginx-brotli'), undefined)
})

test('a lab-images build without the CVE is a wait for site-overview, never a failed try or another rebuild', async () => {
  const w = world({ findings: [finding('lab-images', 'nginx-brotli', 'CVE-1')] }), image = `${HARBOR}/nginx-brotli:alpine`
  w.scans.set(image, nginx(['busybox|CVE-1']))
  await run('advance', w.deps)
  const { keys } = w.state.rebuild('lab-images/nginx-brotli')!
  w.scans.set(image, nginx([]))
  for (const ms of [MIN, DAY, MIN]) {
    w.later(ms)
    const report = await run('advance', w.deps)
    assert.match(report.waiting.join('\n'), /lab-images\/nginx-brotli: CVE-1/)
    assert.deepEqual([report.flagged, w.named('dispatch')], [[], []])
  }
  assert.deepEqual(keys.map(k => w.state.rebuildsTried(k)), [0])
})

test("a lab-images CVE is looked for under the variant's floating tag, whatever build site-overview names", async () => {
  // The first line of each variant's TAGS file, which every build pushes.
  const floating = { dragonfly: 'ubuntu', 'drupal-php-fpm': '8.5-fpm-alpine', 'nginx-brotli': 'alpine', 'nginx-unprivileged': '1.31-alpine' }
  for (const [name, tag] of Object.entries(floating)) for (const old of [`:${tag}-202612070903`, `:${tag}@${digest('d')}`]) {
    const image = `${HARBOR}/${name}`, w = world({ findings: [finding('lab-images', name, 'CVE-1', { image: image + old })] })
    w.scans.set(`${image}:${tag}`, scanOf(['busybox|CVE-1']))
    await run('advance', w.deps)
    assert.deepEqual(w.named('dispatch'), [['dispatch', LAB, `${name}.yml`]], name + old)
    assert.deepEqual(w.named('scan').filter(c => c[1] === image + old), [])
  }
})

// A rebuild that fails for the same reason every time.
const failingRebuild = () => {
  const w = world({ findings: [finding('lab-images', 'nginx-brotli', 'CVE-1')] })
  w.scans.set(`${HARBOR}/nginx-brotli:alpine`, nginx(['busybox|CVE-1']))
  w.runs.set(900, 'failure').set(901, 'failure')
  return w
}
const FAILED = 'the rebuild of lab-images/nginx-brotli failed: nginx-brotli.yml failed in operinko-labs/lab-images'
const failures = (r: { flagged: string[] }) => r.flagged.filter(l => l === FAILED).length

test('every failed rebuild is told once, also when the last one failed for the same reason', async () => {
  for (const gone of [true, false]) {
    const w = failingRebuild(), { findings } = w
    assert.equal(failures(await run('advance', w.deps)), 1)
    w.later(MIN)
    assert.equal(failures(await run('advance', w.deps)), 0)
    if (gone) {
      w.findings = []
      w.later(30 * DAY)
      assert.equal(failures(await run('advance', w.deps)), 0)
      w.findings = findings
    }
    w.later(DAY)
    const report = await run('advance', w.deps)
    assert.equal(w.named('dispatch').length, 1)
    assert.equal(failures(report), 1, `the findings ${gone ? 'came back' : 'never went away'}`)
  }
})

test('no new rebuild takes the place of a failed one that Olli has not been told about', async () => {
  const w = failingRebuild(), { ntfy } = w.deps
  w.deps.ntfy = async () => { throw new Error('ntfy refused: HTTP 500') }
  await run('advance', w.deps)
  w.later(DAY + MIN)
  w.deps.ntfy = ntfy
  for (const mode of ['dry-run', 'advance'] as const) {
    const report = await run(mode, w.deps)
    assert.equal(failures(report), 1, mode)
    assert.deepEqual([report.rebuilt, w.named('dispatch')], [[], []], mode)
    assert.match(report.waiting.join('\n'), /nginx-brotli: CVE-1 .*last rebuild/)
  }
  w.later(MIN)
  await run('advance', w.deps)
  assert.equal(w.named('dispatch').length, 1)
})

test("a runtime's CVE that only the built image still has is a wait for its build, and never claims that pods run it", async () => {
  const w = world({ findings: [nvdFinding('lab-images', 'nginx-brotli', 'nginx', 'CVE-1')] })
  const first = await run('advance', w.deps)
  assert.match(first.waiting.join('\n'), /base image on main is already fixed/)
  assert.deepEqual(w.named('dispatch'), [])
  w.later(DAY + MIN)
  assert.equal((await run('advance', w.deps)).flagged.length, 1)
})

test("a CVE in the app's own packages is told as waiting for lock files, not rebuilt", async () => {
  const w = ownLayer()
  w.scans.set(`${HARBOR}/leo_cal:sha-0000000`, php([]))
  w.scans.set(`${HARBOR}/leo_cal:sha-0000000`, { ...php(), lang: new Set(['lodash|CVE-1']) })
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('dispatch'), [])
  assert.match(report.flagged[0], /lock-file/)
})

test("a CVE in the site's Composer packages is a note about the Composer lane, at the usual priority", async () => {
  const w = ownLayer(), twig = new Set(['twig/twig|CVE-1'])
  w.scans.set(`${HARBOR}/leo_cal:sha-0000000`, { ...php(), lang: twig, composer: twig })
  const report = await run('advance', w.deps)
  assert.deepEqual(w.named('dispatch'), [])
  assert.deepEqual(report.flagged, [])
  assert.match(report.waiting.join('\n'), /leo_cal\/php-fpm: CVE-1 .*Composer lane/)
  assert.equal(w.named('ntfy')[0][3], 3)
  // An npm package with the same CVE isn't that lane's.
  const x = ownLayer()
  x.scans.set(`${HARBOR}/leo_cal:sha-0000000`, { ...php(), lang: new Set([...twig, 'twig|CVE-1']), composer: twig })
  assert.match((await run('advance', x.deps)).flagged.join('\n'), /lock-file/)
})

// --- waiting and telling --------------------------------------------------------------------------------------------

test("a site whose base image has the CVE waits for lab-images, and asks Olli when nothing happens there", async () => {
  const w = world()
  sitePin(w)
  w.tags.set(pin('leo_cal/php-fpm').image, [])
  const report = await run('advance', w.deps)
  assert.match(report.flagged[0], /leo_cal\/php-fpm: CVE-1 .*site-overview reports nothing/)
})

test("a base image's CVE without a fix is told for lab-images and for the sites on it, once", async () => {
  const w = world()
  const lab = pin('lab-images/drupal-php-fpm'), base = refIn(lab, fixture(LAB, lab.path))
  w.findings = [nvdFinding('leo_cal', 'php-fpm', 'php', 'CVE-1'), nvdFinding('lab-images', 'drupal-php-fpm', 'php', 'CVE-1')]
  w.nvd.set('php 8.5.13', ['CVE-1'])
  w.scans.set(`${lab.image}:${base}`, php())
  const report = await run('advance', w.deps)
  assert.equal(report.noFix.length, 2)
  assert.match(w.named('ntfy')[0][2], /No fix: .*CVE-1/)
  w.later(DAY)
  const second = await run('advance', w.deps)
  assert.deepEqual([second.noFix, second.waiting], [[], []])
  assert.equal(w.named('ntfy')[0][1], 'security-bot: nothing to do')
  assert.match(w.named('log').join('\n'), /CVE-1.*no-fix/) // the log still names it
  // Gone and back again is news.
  const findings = w.findings
  w.findings = []
  w.later(DAY)
  await run('advance', w.deps)
  w.findings = findings
  w.later(DAY)
  assert.equal((await run('advance', w.deps)).noFix.length, 2)
})

test('a newer branch is named only when it clears the CVE', async () => {
  for (const clears of [true, false]) {
    const w = world()
    const lab = pin('lab-images/drupal-php-fpm')
    w.findings = [nvdFinding('lab-images', 'drupal-php-fpm', 'php', 'CVE-1')]
    w.tags.set('php', ['8.5.13-fpm-alpine', '8.6.1-fpm-alpine'])
    w.nvd.set('php 8.5.13', ['CVE-1']).set('php 8.6.1', clears ? [] : ['CVE-1'])
    w.digests.set('php:8.6.1-fpm-alpine', digest('6'))
    w.scans.set(`${lab.image}:8.6.1-fpm-alpine@${digest('6')}`, php([], '8.6.1'))
    const report = await run('advance', w.deps)
    assert.equal(report.flagged.length, clears ? 1 : 0)
    assert.equal(report.noFix.length, clears ? 0 : 1)
    if (clears) assert.match(report.flagged[0], /newer branch exists: 8\.6/)
  }
})

test('a newer branch is looked at only when nothing else helps, and its error stays with the one CVE', async () => {
  const w = world()
  const lab = pin('lab-images/drupal-php-fpm'), base = refIn(lab, fixture(LAB, lab.path))
  w.findings = [finding('lab-images', 'drupal-php-fpm', 'CVE-1')]
  w.scans.set(`${lab.image}:${base}`, php(['busybox|CVE-1']))
  w.scans.set(`${HARBOR}/drupal-php-fpm:8.5-fpm-alpine`, php(['busybox|CVE-1']))
  w.tags.set('php', ['8.6.1-fpm-alpine'])
  w.digests.set('php:8.6.1-fpm-alpine', digest('6'))
  w.scans.set(`${lab.image}:8.6.1-fpm-alpine@${digest('6')}`, new Error('Trivy failed'))
  const first = await run('advance', w.deps)
  assert.deepEqual(first.errors, [])
  assert.equal(w.named('dispatch').length, 1)

  // Beside a CVE that does need the newer branch, the rebuild still goes out.
  const x = world()
  x.findings = [...w.findings, finding('lab-images', 'drupal-php-fpm', 'CVE-2', { fixed: null })]
  for (const [k, v] of w.scans) x.scans.set(k, v)
  x.scans.set(`${lab.image}:${base}`, php(['busybox|CVE-1', 'curl|CVE-2']))
  x.tags.set('php', ['8.6.1-fpm-alpine'])
  x.digests.set('php:8.6.1-fpm-alpine', digest('6'))
  const second = await run('advance', x.deps)
  assert.match(second.errors.join('\n'), /Trivy failed/)
  assert.equal(x.named('dispatch').length, 1)
})

test('a finding that stays a day after its fix was pinned goes to Olli, running or not', async () => {
  for (const running of [true, false]) {
    const w = world({ findings: onAllSites('CVE-1') })
    w.pods.set('leo-cal', [{ image: `${NGINX.image}:${running ? OLD : 'alpine-1'}` }])
    w.tags.set(NGINX.image, [OLD_TAG])
    const first = await run('advance', w.deps)
    assert.deepEqual(first.flagged, [], String(running))
    assert.match(first.waiting.join('\n'), running ? /runs the fixed image/ : /not running everywhere/)
    w.later(DAY + MIN)
    assert.match((await run('advance', w.deps)).flagged.join('\n'), /more than a day/)
    w.later(DAY)
    assert.deepEqual((await run('advance', w.deps)).flagged, [])
  }
})

test('no finding is dropped: a container the map does not know, or an image it does not set, goes to Olli', async () => {
  const w = world({ findings: [finding('leo_cal', 'solr', 'CVE-1'), finding('leo_cal', 'nginx', 'CVE-2', { image: 'docker.io/library/nginx:1' })] })
  const report = await run('advance', w.deps)
  assert.equal(report.flagged.length, 2)
  assert.match(report.flagged.join('\n'), /solr/)
  assert.deepEqual(w.writes(), [])
})

test('findings named only after ntfy took the summary', async () => {
  const w = world({ findings: [finding('leo_cal', 'solr', 'CVE-1')] })
  w.ntfyFails = true
  await run('advance', w.deps)
  w.ntfyFails = false
  w.later(6 * HOUR)
  assert.equal((await run('advance', w.deps)).flagged.length, 1)
  w.later(6 * HOUR)
  assert.equal((await run('advance', w.deps)).flagged.length, 0)
})

// --- what can't be judged ------------------------------------------------------------------------------------------

test('stale findings: only what is stale is skipped, and the run fails', async () => {
  const w = world({ findings: [finding('leo_cal', 'solr', 'CVE-1'), finding('ruoka-admin', 'solr', 'CVE-2')] })
  await run('advance', w.deps)
  w.sources.find(s => s.site === 'leo_cal' && s.source === 'images').last_success = null
  w.findings = [...onAllSites('CVE-1'), finding('ruoka-admin', 'solr', 'CVE-2')]
  w.vulnerable()
  w.later(DAY)
  const report = await run('advance', w.deps)
  assert.equal(w.named('createPull').length, 1)
  assert.doesNotMatch(w.named('createPull')[0][4], /leo_cal/)
  assert.match(report.errors.join('\n'), /leo_cal\/images/)
  assert.equal(hcEnd(w), '/fail')
  assert.ok(w.state.wasTold('image|leo_cal|solr|busybox|CVE-1', "ask-olli: the bot doesn't know which file sets this image"), 'what a stale site was told is kept')
})

test('findings that cannot be read are an error, never "nothing to do"; open pull requests still move', async () => {
  for (const broken of ['throws', 'no sites']) {
    const w = await opened()
    w.approve(CHARTS, 70)
    if (broken === 'throws') w.deps.images.findings = async () => { throw new Error('kubectl failed') }
    else w.deps.images.findings = async () => '{"findings":[],"sources":[],"unscanned":[]}'
    const report = await run('advance', w.deps)
    assert.equal(w.named('merge').length, 1)
    assert.ok(report.errors.length > 0)
    assert.equal(hcEnd(w), '/fail')
  }
})

test("a scan that fails for one image leaves the others handled, and the run failed", async () => {
  const VINYL = pin('charts/varnish')
  const w = world({ findings: [...onAllSites('CVE-1'), finding('leo_cal', 'varnish', 'CVE-6')] })
  w.vulnerable()
  w.scans.set(`${VINYL.image}:${refIn(VINYL, fixture(CHARTS, VALUES))}`, new Error('scan of wodby/vinyl: Trivy failed'))
  const report = await run('advance', w.deps)
  assert.equal(w.named('createPull').length, 1)
  assert.match(report.errors[0], /charts\/varnish: scan of/)
  assert.equal(hcEnd(w), '/fail')
})

// --- dry run ------------------------------------------------------------------------------------------------------

test('a dry run writes nothing anywhere and says what each step would be, and why', async () => {
  const w = ownLayer([...onAllSites('CVE-3'), finding('leo_cal', 'solr', 'CVE-4')])
  w.scans.set(`${NGINX.image}:${OLD}`, nginx(['busybox|CVE-3']))
  w.state.savePr(record({ number: 9, state: 'merged', pin: 'homeops/ruoka-nginx', repo: HOMEOPS, mergedAt: iso(T0 - 3 * HOUR), mergedSha: 'a'.repeat(40), namespaces: ['ruoka'], ref: 'x', failedSince: { ruoka: iso(T0 - HOUR) } }))
  w.state.hold(['medikabalans'], NGINX.image, OLD, 'charts#1 failed')
  w.state.setPending(HOMEOPS, { branch: 'nowhere', head: '', pin: 'homeops/ruoka-nginx', ref: 'x', keys: [], from: 'y', title: 't', body: 'b' })
  const dump = () => JSON.stringify([w.state.prs(), w.state.holds(), w.state.rebuilds(), w.state.pending(HOMEOPS), w.state.waitedSince('image|leo_cal|solr|busybox|CVE-4', '')])
  const before = dump()
  const report = await run('dry-run', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.equal(dump(), before)
  assert.match(report.opened.join('\n'), /charts\/nginx: would open a pull request moving nginx-brotli alpine-202612280300 → alpine-202612290300, which clears CVE-3/)
  assert.match(report.rebuilt.join('\n'), /leo_cal\/php-fpm: would start ci\.yml in leo_cal, because .*CVE-1/)
  assert.match(report.flagged.join('\n'), /solr.*CVE-4.*doesn't know which file/)
  assert.match(report.rolloutFailed.join('\n'), /homeops#9 in ruoka/)
  assert.equal(w.state.wasTold('image|leo_cal|solr|busybox|CVE-4', "ask-olli: the bot doesn't know which file sets this image"), false)
  assert.match(w.named('ntfy')[0][1], /^\[dry-run\]/)
})

test('a dry run on an approved pull request says it would merge, and does not', async () => {
  const w = await opened()
  w.approve(CHARTS, 70)
  const report = await run('dry-run', w.deps)
  assert.deepEqual(w.writes(), [])
  assert.match(report.merged[0], /charts#70 \(would merge/)
  assert.equal(w.state.openPr(CHARTS)!.state, 'pr-open')
})
