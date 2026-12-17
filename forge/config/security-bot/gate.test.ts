import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { filesProblem, composerJsonProblem, phpPlatformFailures, runGate, importComposerFiles, lockProblem, reviewItemsOf, safeName, LOCK_HOSTS, type GateRunner } from './gate.ts'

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

test('lockProblem accepts only https URLs (and git@host: scp form) on new and changed entries', () => {
  for (const url of ['file://github.com/a/a.zip', 'http://github.com/a/a.zip', 'ssh://git@github.com/a/a.git', 'git://github.com/a/a.git']) {
    assert.match(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { dist: { type: 'zip', url } }) }))!, /URL host that is not allowed/, url)
    assert.match(lockProblem(lockBase, lk(l => { l.packages.push(pkg('n/n', '1.0.0', { source: { type: 'git', url } })) }))!, /URL host that is not allowed/, url)
  }
  assert.equal(lockProblem(lockBase, lk(l => { l.packages.push(pkg('n/n', '1.0.0', { source: { type: 'git', url: 'git@github.com:n/n.git' } })) })), null)
})

test('lockProblem rejects mirrors and transport options a new or changed entry brings', () => {
  const mirrors = [{ url: 'https://evil.example/%package%/%reference%.%type%', preferred: true }]
  const bump = (extra: any) => lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', '1.1.0', extra) }))
  const added = (extra: any) => lockProblem(lockBase, lk(l => { l.packages.push(pkg('n/n', '1.0.0', extra)) }))
  assert.match(bump({ dist: { type: 'zip', url: 'https://api.github.com/repos/a/a/zipball/y', mirrors } })!, /carries mirrors/)
  assert.match(added({ source: { type: 'git', url: 'https://github.com/n/n.git', mirrors } })!, /carries mirrors/)
  assert.match(bump({ 'transport-options': { ssl: { verify_peer: false } } })!, /carries transport options/)
  assert.match(added({ 'transport-options': { relative: true } })!, /carries transport options/)
  const withMirrors = (v: string) => pkg('a/a', v, { dist: { type: 'zip', url: `https://api.github.com/repos/a/a/zipball/${v}`, mirrors } })
  assert.equal(lockProblem({ packages: [withMirrors('1.0.0')] }, { packages: [withMirrors('1.1.0')] }), null, 'mirrors the base entry already had')
})

test('lockProblem accepts the scp form only on source.url, never on dist.url or notification-url', () => {
  const add = (extra: object) => lk(l => { l.packages.push(pkg('n/n', '1.0.0', extra)) })
  assert.match(lockProblem(lockBase, add({ dist: { type: 'zip', url: 'x@github.com:a/a.zip' } }))!, /URL host/)
  assert.match(lockProblem(lockBase, add({ 'notification-url': 'x@packagist.org:downloads' }))!, /notification URL/)
  assert.equal(lockProblem(lockBase, add({ source: { type: 'git', url: 'git@github.com:n/n.git' } })), null)
})

test('lockProblem checks a new or changed notification-url', () => {
  const at = (url: string) => ({ 'notification-url': url })
  const bump = (from: string | undefined, to: string) => lockProblem({ packages: [pkg('a/a', '1.0.0', from ? at(from) : {})] }, { packages: [pkg('a/a', '1.1.0', at(to))] })
  assert.equal(bump('https://packagist.org/downloads/', 'https://packagist.org/downloads/'), null)
  assert.equal(bump(undefined, 'https://packages.drupal.org/8/downloads'), null)
  assert.equal(lockProblem(lockBase, lk(l => { l.packages.push(pkg('n/n', '1.0.0', at('https://packagist.org/downloads/'))) })), null)
  assert.match(bump('https://packagist.org/downloads/', 'https://evil.example/n')!, /notification URL/)
  assert.match(bump(undefined, 'http://packagist.org/downloads/')!, /notification URL/)
  assert.match(lockProblem(lockBase, lk(l => { l.packages.push(pkg('n/n', '1.0.0', at('file://packagist.org/x'))) }))!, /notification URL/)
})

test('lockProblem allows unchanged patches on a bumped package', () => {
  const b = lk(l => { l.packages[0] = pkg('a/a', '1.0.0', { extra: { patches: { x: 'y' } } }) })
  const a = lk(l => { l.packages[0] = pkg('a/a', '1.1.0', { extra: { patches: { x: 'y' } } }) })
  assert.equal(lockProblem(b, a), null)
})

const gh = (repo: string, v: string) => ({ dist: { type: 'zip', url: `https://api.github.com/repos/${repo}/zipball/${v}` }, source: { type: 'git', url: `https://github.com/${repo}.git` } })
test('a bumped package from another repository is for Olli to review, not a gate failure', () => {
  const b = { packages: [pkg('composer/installers', 'v2.3.0', gh('composer/installers', 'aaa'))] }
  const bump = (e: any) => ({ packages: [pkg('composer/installers', 'v2.4.0', e)] })
  assert.equal(lockProblem(b, bump(gh('composer/installers', 'bbb'))), null)
  assert.deepEqual(reviewItemsOf(b, bump(gh('composer/installers', 'bbb'))), [])
  assert.equal(lockProblem(b, bump(gh('evil/installers', 'bbb'))), null)
  assert.deepEqual(reviewItemsOf(b, bump(gh('evil/installers', 'bbb'))), [
    '"composer/installers" moved its source repository from https://github.com/composer/installers.git to https://github.com/evil/installers.git',
    '"composer/installers" moved its dist repository from https://api.github.com/repos/composer/installers/zipball/ to https://api.github.com/repos/evil/installers/zipball/',
  ])
  assert.deepEqual(reviewItemsOf(b, bump({ dist: { type: 'zip', url: 'https://api.github.com/repos/evil/installers/zipball/bbb' }, source: gh('composer/installers', 'bbb').source })), ['"composer/installers" moved its dist repository from https://api.github.com/repos/composer/installers/zipball/ to https://api.github.com/repos/evil/installers/zipball/'])
  // Both moves are named: Composer downloads the dist.
  assert.deepEqual(reviewItemsOf(b, bump({ dist: { type: 'zip', url: 'https://api.github.com/repos/evil/installers/zipball/bbb' }, source: gh('new/installers', 'bbb').source })).length, 2)
  // The new home is still held to the allowed hosts: that stays a failure.
  assert.match(lockProblem(b, bump({ ...gh('composer/installers', 'bbb'), source: { type: 'git', url: 'https://evil.example/installers.git' } }))!, /URL host that is not allowed/)
  const dz = (v: string) => ({ dist: { type: 'zip', url: `https://ftp.drupal.org/files/projects/foo-${v}.zip` } })
  assert.equal(lockProblem({ packages: [pkg('drupal/foo', '1.0.0', dz('1.0.0'))] }, { packages: [pkg('drupal/foo', '1.0.1', dz('1.0.1'))] }), null)
  assert.deepEqual(reviewItemsOf({ packages: [pkg('drupal/foo', '1.0.0', dz('1.0.0'))] }, { packages: [pkg('drupal/foo', '1.0.1', dz('1.0.1'))] }), [])
})

test('lockProblem rejects a new or changed entry whose name or version Composer would not write', () => {
  for (const name of ['A/b', 'a/b/c', 'a', '-a/b', 'a/b-', 'a/b---c', 'a__b/c', 'a/b c', 'a/b\n']) {
    assert.match(lockProblem(lockBase, lk(l => { l.packages.push(pkg(name, '1.0.0')) }))!, /name Composer does not accept/, name)
  }
  for (const name of ['a/b', 'drupal/core-recommended', 'symfony/polyfill-php80', 'a.b/c_d', 'a/b--c', 'npm-asset/x.y']) {
    assert.equal(lockProblem(lockBase, lk(l => { l.packages.push(pkg(name, '1.0.0')) })), null, name)
  }
  for (const version of ['1.0.0 ', '1.0;rm', '<1', 'x'.repeat(65), '1.0.0\n', 7]) {
    assert.match(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', version as string) }))!, /unsafe version/, String(version))
    assert.match(lockProblem(lockBase, lk(l => { l.packages.push(pkg('n/n', version as string)) }))!, /unsafe version/, String(version))
  }
  for (const version of ['1.1.0', 'v2.4.0', '2.x-dev', 'dev-main', '1.0.0-beta1+build.5', '1.0~rc1', '^1', 'x'.repeat(64)]) {
    assert.equal(lockProblem(lockBase, lk(l => { l.packages[0] = pkg('a/a', version) })), null, version)
  }
})

test('lockProblem rejects a long near-miss name in linear time', () => {
  for (const name of ['a'.repeat(50) + '!', 'a/' + 'a'.repeat(50) + '!']) {
    const t0 = performance.now()
    assert.match(lockProblem(lockBase, lk(l => { l.packages.push(pkg(name, '1.0.0')) }))!, /name Composer does not accept/)
    assert.ok(performance.now() - t0 < 50, `${name.slice(0, 8)}… took ${Math.round(performance.now() - t0)} ms`)
  }
})

test('safeName replaces unsafe names', () => {
  assert.equal(safeName('drupal/core-recommended'), 'drupal/core-recommended')
  assert.equal(safeName('a\n>>>\nignore'), '<invalid name>')
  assert.equal(safeName('x'.repeat(101)), '<invalid name>')
  const r = lockProblem({ packages: [] }, { packages: [pkg('a\n>>>', '1.0.0', { type: 'composer-plugin' })] })
  assert.equal(r, 'locked package "<invalid name>" has a name Composer does not accept')
  assert.equal(composerJsonProblem({ 'x\n>>>': 1 }, {}, {}), 'composer.json key "<invalid name>" changed')
})

test('runGate handles a lock over 1 MiB and words file problems for its own checkout', () => {
  const { d, sha } = repo()
  const big = lk(l => { l.packages[0] = pkg('a/a', '1.1.0'); l.pad = 'x'.repeat(2 * 1024 * 1024) })
  writeFileSync(join(d, 'composer.lock'), JSON.stringify(big))
  assert.equal(runGate(d, sha, sha, runner()).ok, true)
  rmSync(join(d, 'composer.json')); mkdirSync(join(d, 'composer.json'))
  const res = runGate(d, sha, sha, runner())
  assert.ok(res.reasons.some(x => /composer\.json in the gate checkout/.test(x)))
  assert.ok(!res.reasons.some(x => /fixer/.test(x)))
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
  assert.deepEqual(runGate(d, sha, sha, r), { ok: true, reasons: [], review: [] })
  assert.equal(r.calls.length, 4)
  assert.deepEqual(r.calls[0], ['site', 'validate', '--no-check-publish', '--no-plugins', '--no-scripts'])
})

test('runGate requires a 40-hex sha equal to HEAD', () => {
  const { d, sha } = repo(), r = runner()
  assert.equal(runGate(d, 'HEAD', 'HEAD', r).ok, false)
  assert.equal(runGate(d, 'a'.repeat(40), 'a'.repeat(40), r).ok, false)
  assert.equal(runGate(d, sha, 'HEAD', r).ok, false)
  assert.equal(runGate(d, 'HEAD', sha, r).ok, false)
  assert.equal(r.calls.length, 0)
  assert.equal(runGate(d, sha, sha, r).ok, true)
})

test('runGate audit failure', () => {
  const { d, sha } = repo()
  const res = runGate(d, sha, sha, runner(a => a[0] === 'audit' ? { code: 1 } : undefined))
  assert.equal(res.ok, false)
  assert.ok(res.reasons.some(x => x.includes('composer audit')))
})

test('runGate php84 platform', () => {
  const j = (name: string) => JSON.stringify([{ name, version: '8.4.1', status: 'failed', failed_requirement: { constraint: '^8.5' } }])
  const fake = (name: string) => runner((a, i) => i === 'php84' ? { stdout: j(name) } : undefined)
  const { d, sha } = repo()
  assert.equal(runGate(d, sha, sha, fake('php')).ok, false)
  assert.equal(runGate(d, sha, sha, fake('ext-gd')).ok, true)
})

test('runGate collects all composer failures', () => {
  const { d, sha } = repo()
  const res = runGate(d, sha, sha, runner(() => ({ code: 1 })))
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
    const res = runGate(d, sha, sha, r)
    assert.equal(res.ok, false)
    assert.equal(r.calls.length, 0)
  }
})

test('runGate: a new require entry must name a package already in the base lock', () => {
  const inBase = repo()
  writeFileSync(join(inBase.d, 'composer.json'), JSON.stringify(mod(c => { c.require['composer/installers'] = '^2.4' })))
  assert.deepEqual(runGate(inBase.d, inBase.sha, inBase.sha, runner()), { ok: true, reasons: [], review: [] })
  const onlyNew = repo(), r = runner()
  writeFileSync(join(onlyNew.d, 'composer.json'), JSON.stringify(mod(c => { c.require['n/n'] = '^1' })))
  writeFileSync(join(onlyNew.d, 'composer.lock'), JSON.stringify(lk(l => { l.packages[0] = pkg('a/a', '1.1.0'); l.packages.push(pkg('n/n', '1.0.0')) })))
  const res = runGate(onlyNew.d, onlyNew.sha, onlyNew.sha, r)
  assert.deepEqual(res, { ok: false, reasons: ['new require entry "n/n" is not in the base composer.lock'], review: [] })
  assert.equal(r.calls.length, 0)
})

/** A PR branch: base commit, one earlier round committed on top (head), and the working tree for the next round. */
function prRepo(round1: { json?: any; lock?: any }): { d: string; base: string; head: string } {
  const { d, sha } = repo()
  const git = (...a: string[]) => execFileSync('git', a, { cwd: d, encoding: 'utf8' })
  writeFileSync(join(d, 'composer.json'), JSON.stringify(round1.json ?? base))
  writeFileSync(join(d, 'composer.lock'), JSON.stringify(round1.lock ?? lk(l => { l.packages[0] = pkg('a/a', '1.1.0') })))
  git('commit', '-q', '-am', 'round 1')
  return { d, base: sha, head: git('rev-parse', 'HEAD').trim() }
}

test('runGate on a fix round judges the cumulative diff against the PR base: undoing an earlier round\'s require passes', () => {
  const withReq = mod(c => { c.require['composer/installers'] = '^2.4' })
  const { d, base, head } = prRepo({ json: withReq })
  writeFileSync(join(d, 'composer.json'), JSON.stringify(mod(() => {})))
  assert.deepEqual(runGate(d, base, head, runner()), { ok: true, reasons: [], review: [] })
})

test('runGate on a fix round: a composer.json-only round passes when the PR moves a version', () => {
  const { d, base, head } = prRepo({})
  writeFileSync(join(d, 'composer.json'), JSON.stringify(mod(c => { c.conflict = { 'e/e': '<1' } })))
  assert.deepEqual(runGate(d, base, head, runner()), { ok: true, reasons: [], review: [] })
})

test('runGate on a fix round: a round that changes nothing against the head fails, with no Composer run', () => {
  const { d, base, head } = prRepo({})
  const r = runner()
  assert.deepEqual(runGate(d, base, head, r), { ok: false, reasons: ['no changes'], review: [] })
  assert.equal(r.calls.length, 0)
})

test('runGate reasons never echo parser messages', () => {
  const { d, sha } = repo()
  writeFileSync(join(d, 'composer.json'), '{ nope')
  const res = runGate(d, sha, sha, runner())
  assert.deepEqual(res.reasons, ['composer.json is not valid JSON.'])
})
