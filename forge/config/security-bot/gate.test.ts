import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { filesProblem, composerJsonProblem, phpPlatformFailures, runGate, type GateRunner } from './gate.ts'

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

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), 'gate-'))
  const git = (...a: string[]) => execFileSync('git', a, { cwd: d })
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(d, 'composer.json'), JSON.stringify(base))
  writeFileSync(join(d, 'composer.lock'), JSON.stringify({ packages: [] }))
  git('add', '.'); git('commit', '-q', '-m', 'base'); git('tag', 'base')
  writeFileSync(join(d, 'composer.lock'), JSON.stringify(lock))
  return d
}
const runner = (over: (args: string[], image: string) => Partial<ReturnType<GateRunner['exec']>> | undefined = () => undefined): GateRunner & { calls: string[][] } => {
  const calls: string[][] = []
  return { calls, exec(image, args) { calls.push([image, ...args]); return { code: 0, stdout: '[]', stderr: '', ...over(args, image) } } }
}

test('runGate ok', () => {
  const r = runner()
  assert.deepEqual(runGate(repo(), 'base', r), { ok: true, reasons: [] })
  assert.equal(r.calls.length, 4)
  assert.deepEqual(r.calls[0], ['site', 'validate', '--no-check-publish', '--no-plugins', '--no-scripts'])
})

test('runGate audit failure', () => {
  const res = runGate(repo(), 'base', runner(a => a[0] === 'audit' ? { code: 1 } : undefined))
  assert.equal(res.ok, false)
  assert.ok(res.reasons.some(x => x.includes('composer audit')))
})

test('runGate php84 platform', () => {
  const j = (name: string) => JSON.stringify([{ name, version: '8.4.1', status: 'failed', failed_requirement: { constraint: '^8.5' } }])
  const fake = (name: string) => runner((a, i) => i === 'php84' ? { stdout: j(name) } : undefined)
  assert.equal(runGate(repo(), 'base', fake('php')).ok, false)
  assert.equal(runGate(repo(), 'base', fake('ext-gd')).ok, true)
})

test('runGate collects all failures and catches bad files and composer.json', () => {
  const d = repo()
  mkdirSync(join(d, 'web')); writeFileSync(join(d, 'web', 'x.php'), '<?php')
  writeFileSync(join(d, 'composer.json'), JSON.stringify({ ...base, scripts: { x: 'y' } }))
  const res = runGate(d, 'base', runner(() => ({ code: 1 })))
  assert.equal(res.ok, false)
  assert.ok(res.reasons.some(x => x.includes('web/x.php')))
  assert.ok(res.reasons.some(x => x.includes('scripts')))
  assert.ok(res.reasons.some(x => x.includes('composer validate')))
  assert.ok(res.reasons.some(x => x.includes('composer audit')))
})
