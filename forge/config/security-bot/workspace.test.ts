import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, isAbsolute } from 'node:path'
import { movesOf } from './brief.ts'
import type { Site } from './sites.ts'
import { checkoutOf, imageOf, parsePlan, parseResult, parseReview, procLive, takeLock, type Sys } from './workspace.ts'

const LEO: Site = { repo: 'leo_cal', namespace: 'leo-cal', deployment: 'leo-cal' }
const T0 = new Date('2026-12-16T03:00:00Z')
const BASE = 'a'.repeat(40), NEW = 'c'.repeat(40)
const PINNED = `harbor.vaderrp.com/operinko-labs/drupal-php-fpm:8.5-fpm-alpine-202612101953@sha256:${'5'.repeat(64)}`
const HANDOVER = '/usr/local/sbin/security-handover'
const lock = (v: string) => JSON.stringify({ packages: [{ name: 'a/b', version: v }] })
const under = (p: string, root: string) => { const r = relative(root, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)) }

type Event =
  | { kind: 'git'; cwd: string; args: string[]; token?: string }
  | { kind: 'sudo'; args: string[] }
  | { kind: 'stage'; stage: string; model: string; dir: string }
  | { kind: 'pull'; image: string }
  | { kind: 'gate'; repoDir: string; baseSha: string; image: string }

/** A fake OS: git makes the trees a clone would, the stages write what the prompts ask for, the gate passes. */
function fakeSys(opts: { dockerfile?: string } = {}) {
  const events: Event[] = []
  const seen: Record<string, boolean> = {}
  let head = BASE
  const tree = (dir: string) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'Dockerfile'), opts.dockerfile ?? `FROM ${PINNED}\n`)
    writeFileSync(join(dir, 'composer.json'), '{"require":{"a/b":"^1.0"}}')
    writeFileSync(join(dir, 'composer.lock'), lock('1.0.0'))
  }
  const sys: Sys = {
    git(cwd, args, token) {
      events.push({ kind: 'git', cwd, args, token })
      const cmd = args.find(a => /^[a-z][a-z-]*$/.test(a))
      if (cmd === 'clone') tree(resolve(cwd, args.at(-1)!))
      if (cmd === 'rev-parse') return `${head}\n`
      if (cmd === 'show') return lock('1.0.0')
      if (cmd === 'diff') return 'diff --git a/composer.lock b/composer.lock\n'
      if (cmd === 'commit') head = NEW
      return ''
    },
    sudo(args) { events.push({ kind: 'sudo', args }) },
    async runStage(stage, model, dir) {
      events.push({ kind: 'stage', stage, model, dir })
      const out = join(dir, 'out')
      if (stage === 'coordinator') {
        writeFileSync(join(out, 'plan.json'), '{"complexity":"simple","cannotFix":null}')
        writeFileSync(join(out, 'plan.md'), '# plan')
      }
      if (stage === 'implementer') {
        seen.implementerHasPlan = existsSync(join(out, 'plan.json'))
        writeFileSync(join(dir, 'repo', 'composer.lock'), lock('1.1.0'))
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
    gate(repoDir, baseSha, image) {
      events.push({ kind: 'gate', repoDir, baseSha, image })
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

  assert.deepEqual(events.filter(e => e.kind === 'gate'), [{ kind: 'gate', repoDir: gateDir, baseSha: BASE, image: PINNED }])
  assert.ok(events.some(e => e.kind === 'sudo' && e.args.join(' ') === `-u claude /usr/bin/podman pull -q ${PINNED}`))
  const stages = events.filter((e): e is Extract<Event, { kind: 'stage' }> => e.kind === 'stage').map(e => [e.stage, e.model, e.dir])
  assert.deepEqual(stages, [['coordinator', 'claude-opus-5-5', work], ['implementer', 'claude-sonnet-5-5', work], ['reviewer', 'claude-opus-5-5', `${work}-r1`]])
  assert.deepEqual(seen, { implementerHasPlan: true, reviewerHasPlan: true, reviewerHasDiff: true, reviewerGateOk: true, reviewerSeesGatedLock: true })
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
