import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, isAbsolute } from 'node:path'
import { movesOf } from './brief.ts'
import type { Site } from './sites.ts'
import { PassThrough } from 'node:stream'
import { attemptFix, checkoutOf, imageOf, parsePlan, parseResult, parseReview, podmanComposer, procLive, realSysOf, takeLock, type Spawner, type Sys } from './workspace.ts'

const LEO: Site = { repo: 'leo_cal', namespace: 'leo-cal', deployment: 'leo-cal' }
const T0 = new Date('2026-12-16T03:00:00Z')
const BASE = 'a'.repeat(40), NEW = 'c'.repeat(40)
const PINNED = `harbor.vaderrp.com/operinko-labs/drupal-php-fpm:8.5-fpm-alpine-202612101953@sha256:${'5'.repeat(64)}`
const HANDOVER = '/usr/local/sbin/security-handover'
const IMAGE_ID = '9'.repeat(64)
const ROOT = '/var/lib/security-bot'
const lock = (v: string) => JSON.stringify({ packages: [{ name: 'a/b', version: v }] })
const under = (p: string, root: string) => { const r = relative(root, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)) }

type Event =
  | { kind: 'git'; cwd: string; args: string[]; token?: string }
  | { kind: 'sudo'; args: string[] }
  | { kind: 'stage'; stage: string; model: string; dir: string }
  | { kind: 'pull'; image: string }
  | { kind: 'hand'; image: string }
  | { kind: 'gate'; repoDir: string; baseSha: string; headSha: string; image: string }

/** A fake OS: git makes the trees a clone would, the stages write what the prompts ask for, the gate passes. */
// `head`: the commit checked out (a PR head; main's tip, BASE, by default); merge-base with main is always BASE, where
// the lock has a/b 1.0.0. `treeLock`: a/b's version in the checked-out tree. `implement`: the implementer's edit.
function fakeSys(opts: { dockerfile?: string; head?: string; treeLock?: string; implement?: (repo: string) => void } = {}) {
  const events: Event[] = []
  const seen: Record<string, boolean> = {}
  let head = opts.head ?? BASE
  const tree = (dir: string) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'Dockerfile'), opts.dockerfile ?? `FROM ${PINNED}\n`)
    writeFileSync(join(dir, 'composer.json'), '{"require":{"a/b":"^1.0"}}')
    writeFileSync(join(dir, 'composer.lock'), lock(opts.treeLock ?? '1.0.0'))
  }
  const sys: Sys = {
    git(cwd, args, token) {
      events.push({ kind: 'git', cwd, args, token })
      const cmd = args.find(a => /^[a-z][a-z-]*$/.test(a))
      if (cmd === 'clone') tree(resolve(cwd, args.at(-1)!))
      if (cmd === 'rev-parse') return `${head}\n`
      if (cmd === 'merge-base') return `${BASE}\n`
      if (cmd === 'show') return args.includes(`${BASE}:composer.lock`) ? lock('1.0.0') : lock(opts.treeLock ?? '1.0.0')
      if (cmd === 'diff') return 'diff --git a/composer.lock b/composer.lock\n'
      if (cmd === 'commit') head = NEW
      return ''
    },
    sudo(args) { events.push({ kind: 'sudo', args }) },
    async runStage(stage, model, dir) {
      events.push({ kind: 'stage', stage, model, dir })
      seen[`${stage}ImageIsTheId`] = readFileSync(join(dir, 'image'), 'utf8') === IMAGE_ID
      const out = join(dir, 'out')
      if (stage === 'coordinator') {
        writeFileSync(join(out, 'plan.json'), '{"complexity":"simple","cannotFix":null}')
        writeFileSync(join(out, 'plan.md'), '# plan')
      }
      if (stage === 'implementer') {
        seen.implementerHasPlan = existsSync(join(out, 'plan.json'))
        if (opts.implement) opts.implement(join(dir, 'repo'))
        else writeFileSync(join(dir, 'repo', 'composer.lock'), lock('1.1.0'))
        writeFileSync(join(out, 'result.json'), '{"status":"fixed","reason":"","rationale":"a/b to 1.1.0"}')
      }
      if (stage === 'reviewer') {
        seen.reviewerHasPlan = existsSync(join(out, 'plan.md'))
        seen.reviewerHasDiff = existsSync(join(dir, 'diff.patch'))
        seen.reviewerGateOk = readFileSync(join(dir, 'gate.txt'), 'utf8') === 'ok\n'
        seen.reviewerSeesGatedLock = readFileSync(join(dir, 'repo', 'composer.lock'), 'utf8') === lock('1.1.0')
        writeFileSync(join(out, 'review.json'), '{"verdict":"clean","findings":[]}')
      }
      return 0
    },
    pull(image) { events.push({ kind: 'pull', image }) },
    async handImage(image) { events.push({ kind: 'hand', image }); return IMAGE_ID },
    gate(repoDir, baseSha, headSha, image) {
      events.push({ kind: 'gate', repoDir, baseSha, headSha, image })
      return { ok: true, reasons: [] }
    },
  }
  return { sys, events, seen }
}

const freshRoots = () => {
  const base = mkdtempSync(join(tmpdir(), 'ws-'))
  const roots = { work: join(base, 'work'), gate: join(base, 'gate') }
  mkdirSync(roots.work)
  return roots
}

test('the real checkout: secbot never runs git in a handed-over tree, and commits and pushes by path from its own checkout', async () => {
  const roots = freshRoots()
  const { sys, events, seen } = fakeSys()
  const co = await checkoutOf(LEO, 'main', { token: 'tok', now: T0, sys, roots })
  assert.ok(!('cannotFix' in co))
  const r = await co.pipeline('# brief')
  assert.equal(r.kind, 'fixed')
  assert.deepEqual(movesOf(co.lockBefore, co.lockAfter()), [{ package: 'a/b', from: '1.0.0', to: '1.1.0' }])
  assert.equal(co.commit('fix(deps): a/b 1.0.0 → 1.1.0 for PKSA-1'), NEW)
  co.push('security/leo_cal-20261216T030000Z')

  const gateDir = join(roots.gate, 'leo_cal-20261216T030000Z'), work = join(roots.work, 'leo_cal-20261216T030000Z')
  const gits = events.filter((e): e is Extract<Event, { kind: 'git' }> => e.kind === 'git')
  const handed = events.filter((e): e is Extract<Event, { kind: 'sudo' }> => e.kind === 'sudo' && e.args[0] === HANDOVER).map(e => e.args)
  assert.ok(handed.length >= 5, 'repo, three out/ dirs and the reviewer repo are handed over')
  for (const [, dir, owner] of handed) {
    assert.ok(['repo', 'out'].includes(basename(dir)), `handed over ${dir}`)
    assert.equal(owner, 'claude')
  }
  for (const g of gits) for (const [, dir] of handed) assert.ok(!under(g.cwd, dir), `git ${g.args.join(' ')} ran in ${g.cwd}, under ${dir}`)

  const named = (cmd: string) => gits.filter(g => g.args.find(a => /^[a-z][a-z-]*$/.test(a)) === cmd)
  assert.deepEqual(named('add').map(g => [g.cwd, g.args]), [[gateDir, ['add', '--', 'composer.json', 'composer.lock']]])
  const [commit] = named('commit')
  assert.equal(commit.cwd, gateDir)
  assert.ok(commit.args.includes('user.email=security-bot@noreply.vaderrp.com'))
  assert.ok(commit.args.includes('fix(deps): a/b 1.0.0 → 1.1.0 for PKSA-1'))
  const [push] = named('push')
  assert.equal(push.cwd, gateDir)
  assert.equal(push.token, 'tok')
  assert.ok(push.args.includes('HEAD:refs/heads/security/leo_cal-20261216T030000Z'))
  assert.ok(gits.filter(g => g.token).every(g => ['clone', 'push'].includes(g.args.find(a => /^[a-z][a-z-]*$/.test(a))!) && (g.cwd === roots.gate || g.cwd === gateDir)), 'the token goes only to the network clone and the push')

  assert.deepEqual(events.filter(e => e.kind === 'gate'), [{ kind: 'gate', repoDir: gateDir, baseSha: BASE, headSha: BASE, image: PINNED }])
  // claude never pulls: secbot pulls the pinned image and hands it over, and claude's work dirs name its image ID.
  assert.ok(!events.some(e => e.kind === 'sudo' && e.args.includes('pull')))
  const images = events.filter(e => e.kind === 'pull' || e.kind === 'hand').map(e => `${e.kind} ${(e as { image: string }).image}`)
  assert.deepEqual(images.slice(0, 2), [`pull ${PINNED}`, `hand ${PINNED}`])
  const stages = events.filter((e): e is Extract<Event, { kind: 'stage' }> => e.kind === 'stage').map(e => [e.stage, e.model, e.dir])
  assert.deepEqual(stages, [['coordinator', 'claude-opus-5-5', work], ['implementer', 'claude-sonnet-5-5', work], ['reviewer', 'claude-opus-5-5', `${work}-r1`]])
  assert.deepEqual(seen, { coordinatorImageIsTheId: true, implementerImageIsTheId: true, reviewerImageIsTheId: true, implementerHasPlan: true, reviewerHasPlan: true, reviewerHasDiff: true, reviewerGateOk: true, reviewerSeesGatedLock: true })
})

test('a fix round gates the PR head against its merge base with main: a composer.json-only round on a PR that moved a version is fixed', async () => {
  const PR_HEAD = 'e'.repeat(40)
  const { sys, events } = fakeSys({ head: PR_HEAD, treeLock: '1.1.0', implement: repo => writeFileSync(join(repo, 'composer.json'), '{"require":{"a/b":"^1.1"}}') })
  const roots = freshRoots()
  const r = await attemptFix(LEO, PR_HEAD, '# round', { checkout: (site, rev) => checkoutOf(site, rev, { token: 'tok', now: T0, sys, roots }) })
  assert.equal(r.kind, 'fixed')
  assert.deepEqual((r as Extract<typeof r, { kind: 'fixed' }>).moves, [{ package: 'a/b', from: '1.0.0', to: '1.1.0' }])
  const gateDir = join(roots.gate, 'leo_cal-20261216T030000Z')
  assert.deepEqual(events.filter(e => e.kind === 'gate'), [{ kind: 'gate', repoDir: gateDir, baseSha: BASE, headSha: PR_HEAD, image: PINNED }])
  assert.ok(events.some(e => e.kind === 'git' && e.cwd === gateDir && e.args.join(' ') === 'merge-base HEAD origin/main'), "the merge base comes from secbot's gate checkout")
})

test('a second implementer run starts from the attempt\'s composer files, not the first run\'s', async () => {
  const { sys, events } = fakeSys({ implement: repo => writeFileSync(join(repo, 'composer.lock'), lock('1.1.0')) })
  const roots = freshRoots()
  const work = join(roots.work, 'leo_cal-20261216T030000Z'), gateDir = join(roots.gate, 'leo_cal-20261216T030000Z')
  const startLocks: string[] = []
  const runStage = sys.runStage
  sys.runStage = async (stage, model, dir) => {
    if (stage === 'implementer') startLocks.push(readFileSync(join(dir, 'repo', 'composer.lock'), 'utf8'))
    return runStage(stage, model, dir)
  }
  let gates = 0
  sys.gate = () => (++gates === 1 ? { ok: false, reasons: ['composer audit failed'] } : { ok: true, reasons: [] })
  const co = await checkoutOf(LEO, 'main', { token: 'tok', now: T0, sys, roots })
  assert.ok(!('cannotFix' in co))
  assert.equal((await co.pipeline('# brief')).kind, 'fixed')
  assert.deepEqual(startLocks, [lock('1.0.0'), lock('1.0.0')])
  const handed = events.filter((e): e is Extract<Event, { kind: 'sudo' }> => e.kind === 'sudo' && e.args[1] === join(work, 'repo')).map(e => e.args[2])
  assert.deepEqual(handed, ['claude', 'secbot', 'claude'])
  assert.ok(events.some(e => e.kind === 'git' && e.cwd === gateDir && e.args.join(' ') === `show ${BASE}:composer.lock`), "the files come from secbot's checkout at the head")
})

test("after the reviewer asks for changes, the next round's coordinator sees the attempt's composer files", async () => {
  const { sys } = fakeSys()
  const roots = freshRoots()
  const startLocks: string[] = []
  const runStage = sys.runStage
  let reviews = 0
  sys.runStage = async (stage, model, dir) => {
    if (stage !== 'reviewer') startLocks.push(`${stage} ${readFileSync(join(dir, 'repo', 'composer.lock'), 'utf8')}`)
    const code = await runStage(stage, model, dir)
    if (stage === 'reviewer' && ++reviews === 1) writeFileSync(join(dir, 'out', 'review.json'), '{"verdict":"changes","findings":[{"severity":"high","text":"too broad"}]}')
    return code
  }
  const co = await checkoutOf(LEO, 'main', { token: 'tok', now: T0, sys, roots })
  assert.ok(!('cannotFix' in co))
  assert.equal((await co.pipeline('# brief')).kind, 'fixed')
  assert.deepEqual(startLocks, ['coordinator', 'implementer', 'coordinator', 'implementer'].map(s => `${s} ${lock('1.0.0')}`))
})

test('the real checkout: an image not pinned by digest is cannot-fix, before any stage', async () => {
  const { sys, events } = fakeSys({ dockerfile: 'FROM php:8.5-fpm-alpine\n' })
  const co = await checkoutOf(LEO, 'main', { token: 'tok', now: T0, sys, roots: freshRoots() })
  assert.deepEqual(co, { cannotFix: 'Dockerfile FROM is not pinned by digest' })
  assert.equal(events.filter(e => e.kind === 'stage' || e.kind === 'sudo').length, 0)
})

test('the real checkout: try-fix\'s checkout cannot push', async () => {
  const { sys, events } = fakeSys()
  const co = await checkoutOf(LEO, BASE, { token: 'tok', now: T0, sys, roots: freshRoots(), push: false })
  assert.ok(!('cannotFix' in co))
  assert.throws(() => co.push('security/leo_cal-x'), /never pushes/)
  assert.equal(events.filter(e => e.kind === 'git' && e.args.includes('push')).length, 0)
})

/** A fake child_process: records every call; podman inspect, save and load answer as `opts` says. */
function fakeSpawner(opts: { saveExit?: number; loadSays?: string } = {}) {
  const calls: { sync: boolean; cmd: string; args: string[]; opts: any; child?: any }[] = []
  const cp = {
    spawnSync(cmd: string, args: string[], o: any) {
      calls.push({ sync: true, cmd, args, opts: o })
      return { status: 0, stdout: args[0] === 'image' ? `${IMAGE_ID}\n` : '', stderr: '' }
    },
    spawn(cmd: string, args: string[], o: any) {
      const child: any = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), kill() {} })
      calls.push({ sync: false, cmd, args, opts: o, child })
      const load = args.at(-1) === '/usr/local/bin/security-load', save = args[0] === 'save'
      setImmediate(() => {
        if (load) child.stdout.end(opts.loadSays ?? `Loaded image: sha256:${IMAGE_ID}\n`)
        else child.stdout.end()
        setImmediate(() => child.emit('close', save ? opts.saveExit ?? 0 : 0))
      })
      return child
    },
  }
  return { calls, cp: cp as unknown as Spawner }
}

test('handImage: secbot saves the pulled image by ID straight into claude\'s podman load, no shell, and checks the ID', async () => {
  const { calls, cp } = fakeSpawner()
  assert.equal(await realSysOf(cp).handImage(PINNED), IMAGE_ID)
  assert.deepEqual(calls.map(c => [c.cmd, ...c.args]), [
    ['podman', 'image', 'inspect', '--format', '{{.Id}}', PINNED],
    ['podman', 'save', '--format', 'docker-archive', IMAGE_ID],
    ['sudo', '-n', '-u', 'claude', '/usr/local/bin/security-load'],
  ])
  const [, save, load] = calls
  assert.equal(load.opts.stdio[0], save.child.stdout, "save's stdout is load's stdin")
  assert.ok(calls.every(c => !c.opts.shell))
})

test('handImage: a load that names another image, or a failed save, throws', async () => {
  await assert.rejects(realSysOf(fakeSpawner({ loadSays: `Loaded image: sha256:${'8'.repeat(64)}\n` }).cp).handImage(PINNED), /image ID/)
  await assert.rejects(realSysOf(fakeSpawner({ saveExit: 125 }).cp).handImage(PINNED), /save exit 125/)
})

test('every sudo and podman call starts in a directory secbot, claude and root can all enter', async () => {
  const { calls, cp } = fakeSpawner()
  const sys = realSysOf(cp)
  sys.sudo([HANDOVER, '/var/lib/security-bot/work/x/repo', 'claude'])
  sys.pull(PINNED)
  await sys.handImage(PINNED)
  await sys.runStage('coordinator', 'claude-opus-5-5', '/var/lib/security-bot/work/x')
  podmanComposer('/var/lib/security-bot/gate/x', PINNED, ['validate'], cp)
  const spawned = calls.filter(c => c.cmd === 'sudo' || c.cmd === 'podman')
  assert.equal(spawned.length, 7)
  for (const c of spawned) assert.equal(c.opts.cwd, ROOT, `${c.cmd} ${c.args.join(' ')}`)
})

test('podmanComposer gives the container the proxy as pasta maps the host: host.containers.internal, not the LXC address', () => {
  const { calls, cp } = fakeSpawner()
  podmanComposer('/var/lib/security-bot/gate/x', PINNED, ['validate'], cp)
  const args = calls[0].args
  assert.ok(args.includes('--network=pasta'))
  assert.ok(args.includes('HTTPS_PROXY=http://host.containers.internal:3128'), args.join(' '))
  assert.ok(args.includes('HTTP_PROXY=http://host.containers.internal:3128'))
  assert.ok(!args.some(a => a.includes('192.168.7.34')))
})

test('takeLock: one live holder at a time; a recorded pid that is not a live security-run is taken over', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'lock-')), 'security-bot', 'run.lock')
  const live = (pid: number) => pid === process.pid
  const release = takeLock(path, live)
  assert.ok(release)
  assert.equal(readFileSync(path, 'utf8'), String(process.pid))
  assert.equal(takeLock(path, live), null)
  release()
  const again = takeLock(path, live)
  assert.ok(again)
  again()
  writeFileSync(path, '4242')
  const stale = takeLock(path, live)
  assert.ok(stale)
  stale()
})

test('procLive: only a process whose command line names security-run', () => {
  const proc = mkdtempSync(join(tmpdir(), 'proc-'))
  mkdirSync(join(proc, '10'))
  writeFileSync(join(proc, '10', 'cmdline'), 'node\0--disable-warning=ExperimentalWarning\0/usr/local/bin/security-run\0')
  mkdirSync(join(proc, '11'))
  writeFileSync(join(proc, '11', 'cmdline'), 'bash\0-c\0sleep 100\0')
  assert.equal(procLive(10, proc), true)
  assert.equal(procLive(11, proc), false)
  assert.equal(procLive(12, proc), false)
})

test('imageOf: the FROM image when pinned by digest, else null', () => {
  assert.equal(imageOf(`# syntax\nFROM ${PINNED}\nRUN x\n`), PINNED)
  assert.equal(imageOf(`FROM --platform=linux/amd64 ${PINNED} AS base\n`), PINNED)
  assert.equal(imageOf('FROM php:8.5-fpm-alpine\n'), null)
  assert.equal(imageOf(`FROM ${PINNED}\tx\n`), PINNED)
  assert.equal(imageOf('RUN true\n'), null)
  assert.equal(imageOf(`FROM -v@sha256:${'5'.repeat(64)}\n`), null)
})

test('stage output readers: the shapes the prompts name, anything else throws', () => {
  assert.deepEqual(parsePlan('{"complexity":"simple","cannotFix":null}'), { complexity: 'simple', cannotFix: null })
  assert.deepEqual(parsePlan('{"complexity":"complex","cannotFix":"no release"}'), { complexity: 'complex', cannotFix: 'no release' })
  for (const bad of ['', '[]', '{"complexity":"easy","cannotFix":null}', '{"complexity":"simple"}', '{"complexity":"simple","cannotFix":3}']) assert.throws(() => parsePlan(bad))
  assert.deepEqual(parseResult('{"status":"fixed","reason":"","rationale":"r"}'), { status: 'fixed', reason: '', rationale: 'r' })
  for (const bad of ['{"status":"done","reason":"","rationale":""}', '{"status":"fixed","rationale":"r"}']) assert.throws(() => parseResult(bad))
  assert.deepEqual(parseReview('{"verdict":"changes","findings":[{"severity":"high","text":"x"}]}'), { verdict: 'changes', findings: [{ severity: 'high', text: 'x' }] })
  for (const bad of ['{"verdict":"ok","findings":[]}', '{"verdict":"clean"}', '{"verdict":"changes","findings":[{"severity":"high"}]}', '{"verdict":"changes","findings":["x"]}']) assert.throws(() => parseReview(bad))
})
