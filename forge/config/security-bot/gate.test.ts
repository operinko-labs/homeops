import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { filesProblem, composerJsonProblem, phpPlatformFailures, runGate, importComposerFiles, lockProblem, LOCK_HOSTS, type GateRunner } from './gate.ts'

test('filesProblem', () => {
  assert.equal(filesProblem(['composer.lock']), null)
  assert.equal(filesProblem(['composer.json', 'composer.lock']), null)
  assert.ok(filesProblem(['patches.lock.json']))
  assert.match(filesProblem(['composer.lock', 'web/x.php'])!, /web\/x\.php/)
  assert.ok(filesProblem(['web/composer.json']))
  assert.equal(filesProblem([]), 'no changes')
})

const base = { name: 'a/b', require: { 'a/a': '^1.0', 'b/b': '^2.0' }, config: { 'allow-plugins': { 'x/y': false } } }
const lock = { packages: [{ name: 'a/a' }, { name: 'b/b' }], 'packages-dev': [{ name: 'd/d' }] }
const mod = (f: (c: any) => void) => { const c = structuredClone(base); f(c); return c }

test('composerJsonProblem passes harmless edits', () => {
  assert.equal(composerJsonProblem(base, mod(c => { c.require['a/a'] = '^1.5' }), lock), null)
  assert.equal(composerJsonProblem(base, { require: { 'b/b': '^2.0', 'a/a': '^1.0' }, config: base.config, name: 'a/b' }, lock), null)
  assert.equal(composerJsonProblem(base, mod(c => { c.require['d/d'] = '^1' }), lock), null)
  assert.equal(composerJsonProblem(base, mod(c => { c.conflict = { 'e/e': '<1' } }), lock), null)
})

test('composerJsonProblem rejects risky edits', () => {
  assert.ok(composerJsonProblem(base, mod(c => { c.require['n/n'] = '^1' }), lock))
  assert.ok(composerJsonProblem(base, mod(c => { delete c.require['a/a'] }), lock))
  assert.ok(composerJsonProblem(base, mod(c => { c.config['allow-plugins']['x/y'] = true }), lock))
  assert.ok(composerJsonProblem(base, mod(c => { c.extra = { patches: { 'a/a': { x: 'p.patch' } } } }), lock))
  assert.ok(composerJsonProblem(base, mod(c => { c.scripts = { 'post-install-cmd': 'x' } }), lock))
  assert.ok(composerJsonProblem(base, mod(c => { c.repositories = [{ type: 'vcs', url: 'x' }] }), lock))
  assert.ok(composerJsonProblem(base, mod(c => { delete c.config }), lock))
})

test('phpPlatformFailures keeps only php', () => {
  const out = JSON.stringify([
    { name: 'php', version: '8.4.15', status: 'failed', failed_requirement: { source: 'root', type: 'requires', target: 'php', constraint: '^8.5' }, provider: null },
    { name: 'ext-gd', version: null, status: 'missing', failed_requirement: null, provider: null },
    { name: 'php-64bit', version: '8.4.15', status: 'success', failed_requirement: null, provider: null },
  ])
  assert.deepEqual(phpPlatformFailures(out), ['php 8.4.15 does not satisfy ^8.5'])
  assert.deepEqual(phpPlatformFailures('[]'), [])
})

const pkg = (name: string, version: string, extra: any = {}) => ({ name, version, type: 'library', dist: { type: 'zip', url: `https://api.github.com/repos/${name}/zipball/x` }, source: { type: 'git', url: `https://github.com/${name}.git` }, ...extra })
const lockBase = { packages: [pkg('a/a', '1.0.0'), pkg('composer/installers', 'v2.3.0', { type: 'composer-plugin' })], 'packages-dev': [] }
const lk = (f: (l: any) => void) => { const l = structuredClone(lockBase); f(l); return l }

test('lockProblem passes a normal bump and the installers plugin bump', () => {
  assert.equal(lockProblem(lockBase, lockBase), null)
  assert.equal(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', '1.1.0') })), null)
  assert.equal(lockProblem(lockBase, lk(l => { l.packages[1] = pkg('composer/installers', 'v2.4.0', { type: 'composer-plugin' }) })), null)
  assert.equal(lockProblem(lockBase, lk(l => { l.packages.push(pkg('n/n', '1.0.0')) })), null)
  assert.equal(lockProblem(lockBase, lk(l => { l.packages.push({ ...pkg('s/s', '1.0.0'), source: { type: 'git', url: 'git@github.com:s/s.git' } }) })), null)
  assert.ok(LOCK_HOSTS.includes('git.drupalcode.org'))
})

test('lockProblem rejects risky lock changes', () => {
  assert.ok(lockProblem(lockBase, lk(l => { l.packages[0].dist.url = 'https://github.com/other.zip' })), 'unchanged version, changed content')
  assert.ok(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { dist: { type: 'zip', url: 'https://evil.example/x.zip' } }) })))
  assert.ok(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { source: { type: 'git', url: 'git@evil.example:a/a.git' } }) })))
  assert.ok(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { source: { type: 'git', url: 'not a url' } }) })))
  assert.ok(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { extra: { patches: { x: 'y' } } }) })))
  assert.ok(lockProblem(lockBase, lk(l => { l.packages.push(pkg('n/n', '1.0.0', { type: 'composer-plugin' })) })))
  assert.ok(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { type: 'composer-plugin' }) })))
})

test('lockProblem allows unchanged patches on a bumped package', () => {
  const b = lk(l => { l.packages[0] = pkg('a/a', '1.0.0', { extra: { patches: { x: 'y' } } }) })
  const a = lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { extra: { patches: { x: 'y' } } }) })
  assert.equal(lockProblem(b, a), null)
})

function canSymlink() { const d = mkdtempSync(join(tmpdir(), 'sl-')); try { writeFileSync(join(d, 'a'), ''); symlinkSync(join(d, 'a'), join(d, 'b')); return true } catch { return false } }
function tmp() { return mkdtempSync(join(tmpdir(), 'gate-')) }
function modelDir() {
  const m = tmp()
  writeFileSync(join(m, 'composer.json'), '{}'); writeFileSync(join(m, 'composer.lock'), '{"packages":[]}')
  return m
}

test('importComposerFiles copies regular files', () => {
  const m = modelDir(), g = tmp()
  writeFileSync(join(g, 'composer.json'), 'old')
  assert.equal(importComposerFiles(m, g), null)
  assert.equal(readFileSync(join(g, 'composer.json'), 'utf8'), '{}')
  assert.equal(readFileSync(join(g, 'composer.lock'), 'utf8'), '{"packages":[]}')
})

test('importComposerFiles rejects missing and oversize without copying', () => {
  const g = tmp(); writeFileSync(join(g, 'composer.json'), 'old')
  const m2 = modelDir(); rmSync(join(m2, 'composer.json'))
  assert.match(importComposerFiles(m2, g)!, /composer\.json.*not a regular file/)
  const m3 = modelDir(); writeFileSync(join(m3, 'composer.lock'), Buffer.alloc(5 * 1024 * 1024 + 1))
  assert.match(importComposerFiles(m3, g)!, /composer\.lock.*too large/)
  const m4 = modelDir(); rmSync(join(m4, 'composer.json')); mkdirSync(join(m4, 'composer.json'))
  assert.match(importComposerFiles(m4, g)!, /composer\.json.*not a regular file/)
  assert.equal(readFileSync(join(g, 'composer.json'), 'utf8'), 'old')
})

test('importComposerFiles rejects a symlink without copying', { skip: !canSymlink() }, () => {
  const g = tmp(); writeFileSync(join(g, 'composer.json'), 'old')
  const m = modelDir(); const target = join(tmp(), 'secret'); writeFileSync(target, 'secret')
  rmSync(join(m, 'composer.lock')); symlinkSync(target, join(m, 'composer.lock'))
  assert.match(importComposerFiles(m, g)!, /composer\.lock.*not a regular file/)
  assert.equal(readFileSync(join(g, 'composer.json'), 'utf8'), 'old')
})

function repo(): { d: string; sha: string } {
  const d = tmp()
  const git = (...a: string[]) => execFileSync('git', a, { cwd: d, encoding: 'utf8' })
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(d, 'composer.json'), JSON.stringify(base))
  writeFileSync(join(d, 'composer.lock'), JSON.stringify(lockBase))
  git('add', '.'); git('commit', '-q', '-m', 'base')
  const sha = git('rev-parse', 'HEAD').trim()
  writeFileSync(join(d, 'composer.lock'), JSON.stringify(lk(l => { l.packages[0] = pkg('a/a', '1.1.0') })))
  return { d, sha }
}
const runner = (over: (args: string[], image: string) => Partial<ReturnType<GateRunner['exec']>> | undefined = () => undefined): GateRunner & { calls: string[][] } => {
  const calls: string[][] = []
  return { calls, exec(image, args) { calls.push([image, ...args]); return { code: 0, stdout: '[]', stderr: '', ...over(args, image) } } }
}

test('runGate ok', () => {
  const { d, sha } = repo(), r = runner()
  assert.deepEqual(runGate(d, sha, r), { ok: true, reasons: [] })
  assert.equal(r.calls.length, 4)
  assert.deepEqual(r.calls[0], ['site', 'validate', '--no-check-publish', '--no-plugins', '--no-scripts'])
})

test('runGate requires a 40-hex sha equal to HEAD', () => {
  const { d, sha } = repo(), r = runner()
  assert.equal(runGate(d, 'HEAD', r).ok, false)
  assert.equal(runGate(d, 'a'.repeat(40), r).ok, false)
  assert.equal(r.calls.length, 0)
  assert.equal(runGate(d, sha, r).ok, true)
})

test('runGate audit failure', () => {
  const { d, sha } = repo()
  const res = runGate(d, sha, runner(a => a[0] === 'audit' ? { code: 1 } : undefined))
  assert.equal(res.ok, false)
  assert.ok(res.reasons.some(x => x.includes('composer audit')))
})

test('runGate php84 platform', () => {
  const j = (name: string) => JSON.stringify([{ name, version: '8.4.1', status: 'failed', failed_requirement: { constraint: '^8.5' } }])
  const fake = (name: string) => runner((a, i) => i === 'php84' ? { stdout: j(name) } : undefined)
  const { d, sha } = repo()
  assert.equal(runGate(d, sha, fake('php')).ok, false)
  assert.equal(runGate(d, sha, fake('ext-gd')).ok, true)
})

test('runGate collects all composer failures', () => {
  const { d, sha } = repo()
  const res = runGate(d, sha, runner(() => ({ code: 1 })))
  assert.equal(res.ok, false)
  assert.ok(res.reasons.some(x => x.includes('composer validate')))
  assert.ok(res.reasons.some(x => x.includes('composer audit')))
})

test('runGate runs no composer when a static check fails', () => {
  for (const mutate of [
    (d: string) => { mkdirSync(join(d, 'web')); writeFileSync(join(d, 'web', 'x.php'), '<?php') },
    (d: string) => writeFileSync(join(d, 'composer.json'), JSON.stringify({ ...base, repositories: [{ type: 'composer', url: 'https://evil.example' }] })),
    (d: string) => writeFileSync(join(d, 'composer.lock'), JSON.stringify(lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { dist: { url: 'https://evil.example/x.zip' } }) }))),
  ]) {
    const { d, sha } = repo(), r = runner()
    mutate(d)
    const res = runGate(d, sha, r)
    assert.equal(res.ok, false)
    assert.equal(r.calls.length, 0)
  }
})

test('runGate reasons never echo parser messages', () => {
  const { d, sha } = repo()
  writeFileSync(join(d, 'composer.json'), '{ nope')
  const res = runGate(d, sha, runner())
  assert.deepEqual(res.reasons, ['composer.json is not valid JSON.'])
})
