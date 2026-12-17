import { execFileSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

// `review`: what the fix does that only Olli may approve (a package that moved to another repository). It doesn't fail
// the gate: the bot opens the PR and hands it to him instead of merging it on agy's approval.
export interface GateResult { ok: boolean; reasons: string[]; review?: string[] }
export interface GateRunner { exec(image: 'site' | 'php84', args: string[]): { code: number; stdout: string; stderr: string } }

const ALLOWED_FILES = new Set(['composer.json', 'composer.lock'])
const FREE_KEYS = new Set(['require', 'conflict'])

// Names from the model's files end up in reasons that go into prompts: keep them to a safe charset.
export function safeName(n: unknown): string {
  return typeof n === 'string' && /^[A-Za-z0-9._/-]{1,100}$/.test(n) ? n : '<invalid name>'
}

export function filesProblem(changed: string[]): string | null {
  if (!changed.length) return 'no changes'
  const bad = changed.filter(f => !ALLOWED_FILES.has(f))
  return bad.length ? `files outside composer.json and composer.lock changed: ${bad.map(safeName).join(', ')}` : null
}

// Only require/conflict may change: any other key can run code in site CI (plugins, scripts, patches) or pull code from elsewhere.
// A new require entry may only lift a package the base lock already has (a transitive dependency), never bring one in.
export function composerJsonProblem(before: any, after: any, lockBefore: any): string | null {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  for (const k of keys) {
    if (FREE_KEYS.has(k)) continue
    if (!isDeepStrictEqual(before?.[k], after?.[k])) return `composer.json key "${safeName(k)}" changed`
  }
  const oldReq = before?.require ?? {}, newReq = after?.require ?? {}
  const locked = new Set([...(lockBefore?.packages ?? []), ...(lockBefore?.['packages-dev'] ?? [])].map((p: any) => p.name))
  for (const name of Object.keys(oldReq)) if (!(name in newReq)) return `require entry "${safeName(name)}" was removed`
  for (const name of Object.keys(newReq)) if (!(name in oldReq) && !locked.has(name)) return `new require entry "${safeName(name)}" is not in the base composer.lock`
  return null
}

export function phpPlatformFailures(checkPlatformJson: string): string[] {
  const rows = JSON.parse(checkPlatformJson) as any[]
  return rows
    .filter(r => (r.status === 'failed' || r.status === 'missing') && (r.name === 'php' || r.name === 'php-64bit'))
    .map(r => `${r.name} ${r.version ?? 'missing'} does not satisfy ${r.failed_requirement?.constraint ?? 'its requirement'}`)
}

export const LOCK_HOSTS = ['api.github.com', 'github.com', 'codeload.github.com', 'git.drupalcode.org', 'ftp.drupal.org', 'registry.npmjs.org']

// Composer posts install notifications to a package's notification-url: the lock hosts, or the Composer repositories
// the sites name (Packagist, drupal.org's and asset-packagist's), whose entries carry their own.
const NOTIFY_HOSTS = [...LOCK_HOSTS, 'packagist.org', 'packages.drupal.org', 'asset-packagist.org']

// The host of an https URL, or of a `git@host:path` scp form where scp is allowed (a git source.url only); any other
// scheme (file:, http:, ssh:, git:) has none.
function urlHost(url: string, scp = false): string | null {
  const m = scp ? /^[\w.-]+@([\w.-]+):/.exec(url) : null
  if (m) return m[1]
  try { const u = new URL(url); return u.protocol === 'https:' ? u.hostname : null } catch { return null }
}

// Everything but the last path segment (the version or commit part of a dist URL).
function distBase(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try { const u = new URL(url); return u.origin + u.pathname.replace(/[^/]*$/, '') } catch { return url }
}

// Composer's package-name rule, written without nested optional quantifiers (Composer's own form backtracks
// exponentially on a long near-miss, and this runs on a model-written name), and the characters a version may hold.
const PACKAGE_NAME = /^[a-z0-9]+([_.-][a-z0-9]+)*\/[a-z0-9]+(([_.]|-{1,2})[a-z0-9]+)*$/
const VERSION = /^[A-Za-z0-9._+\-~^]{1,64}$/

export function lockProblem(lockBefore: any, lockAfter: any): string | null {
  const all = (l: any): any[] => [...(l?.packages ?? []), ...(l?.['packages-dev'] ?? [])]
  const before = new Map(all(lockBefore).map(p => [p.name, p]))
  for (const p of all(lockAfter)) {
    const b = before.get(p.name)
    if (b && b.version === p.version) {
      if (!isDeepStrictEqual(b, p)) return `locked package "${safeName(p.name)}" changed without a version change`
      continue
    }
    if (typeof p.name !== 'string' || !PACKAGE_NAME.test(p.name)) return `locked package "${safeName(p.name)}" has a name Composer does not accept`
    if (typeof p.version !== 'string' || !VERSION.test(p.version)) return `locked package "${safeName(p.name)}" has an unsafe version`
    for (const [u, scp] of [[p.dist?.url, false], [p.source?.url, true]] as const) {
      if (u == null) continue
      const host = typeof u === 'string' ? urlHost(u, scp) : null
      if (!host || !LOCK_HOSTS.includes(host)) return `locked package "${safeName(p.name)}" uses a URL host that is not allowed`
    }
    // Mirrors and transport options redirect or loosen the download: only the base entry's own may stay.
    if (!isDeepStrictEqual(p.dist?.mirrors, b?.dist?.mirrors) || !isDeepStrictEqual(p.source?.mirrors, b?.source?.mirrors)) return `locked package "${safeName(p.name)}" carries mirrors`
    if (!isDeepStrictEqual(p['transport-options'], b?.['transport-options'])) return `locked package "${safeName(p.name)}" carries transport options`
    const notify = p['notification-url']
    if (notify != null && notify !== b?.['notification-url']) {
      const host = typeof notify === 'string' ? urlHost(notify) : null
      if (!host || !NOTIFY_HOSTS.includes(host)) return `locked package "${safeName(p.name)}" has a notification URL that is not allowed`
    }
    if (!isDeepStrictEqual(p.extra?.patches, b?.extra?.patches)) return `locked package "${safeName(p.name)}" carries patches`
    if (!b && p.type === 'composer-plugin') return `new locked package "${safeName(p.name)}" is a composer plugin`
    if (b && b.type !== p.type) return `locked package "${safeName(p.name)}" changed type`
  }
  return null
}

// A URL as it may appear in a PR comment or a prompt: lockProblem has already held its host to LOCK_HOSTS.
const safeUrl = (u: unknown) => (typeof u === 'string' && /^[A-Za-z0-9._~:/@+-]{1,200}$/.test(u) ? u : '<invalid URL>')

/** Packages whose version moved to a release from another source or dist repository: the project moved home, or a fork. */
export function reviewItemsOf(lockBefore: any, lockAfter: any): string[] {
  const all = (l: any): any[] => [...(l?.packages ?? []), ...(l?.['packages-dev'] ?? [])]
  const before = new Map(all(lockBefore).map(p => [p.name, p]))
  const items: string[] = []
  for (const p of all(lockAfter)) {
    const b = before.get(p.name)
    if (!b || b.version === p.version) continue
    if ((b.source?.url != null || p.source?.url != null) && b.source?.url !== p.source?.url) {
      items.push(`"${safeName(p.name)}" moved its source repository from ${safeUrl(b.source?.url)} to ${safeUrl(p.source?.url)}`)
    } else if ((b.dist?.url != null || p.dist?.url != null) && distBase(b.dist?.url) !== distBase(p.dist?.url)) {
      items.push(`"${safeName(p.name)}" moved its dist repository from ${safeUrl(distBase(b.dist?.url))} to ${safeUrl(distBase(p.dist?.url))}`)
    }
  }
  return items
}

const MAX_BYTES = 5 * 1024 * 1024
const FILES = ['composer.json', 'composer.lock']

// Reads one regular file (no symlinks, bounded size) without a check-then-use gap. Fixed reason texts only:
// the files are untrusted.
export function readRegular(dir: string, name: string, place: string): Buffer | string {
  const notFile = `${name} in ${place} is not a regular file.`
  const path = join(dir, name)
  let fd = -1
  try {
    if (constants.O_NOFOLLOW === undefined && !lstatSync(path).isFile()) return notFile
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    if (!fstatSync(fd).isFile()) return notFile
    const buf = Buffer.alloc(MAX_BYTES + 1)
    let n = 0
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null)
      if (r === 0) break
      n += r
      if (n > MAX_BYTES) return `${name} in ${place} is too large.`
    }
    return buf.subarray(0, n)
  } catch {
    return notFile
  } finally {
    if (fd >= 0) closeSync(fd)
  }
}

export function importComposerFiles(modelRepo: string, gateRepo: string): string | null {
  const place = "the fixer's work dir"
  const got: Buffer[] = []
  for (const f of FILES) {
    const r = readRegular(modelRepo, f, place)
    if (typeof r === 'string') return r
    got.push(r)
  }
  try {
    FILES.forEach((f, i) => writeFileSync(join(gateRepo, f), got[i]))
  } catch {
    return "Copying the fixer's composer files failed."
  }
  return null
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 2 * MAX_BYTES })
const NO_RUN = ['--no-plugins', '--no-scripts']

// repoDir must be secbot's own checkout at headRef (a full SHA); never the model's clone. What merges is the whole
// diff from baseRef (the PR's base: the merge base with main; for a new PR, the head itself), so that is what the
// checks judge; a round must still change something against the head.
export function runGate(repoDir: string, baseRef: string, headRef: string, run: GateRunner): GateResult {
  if (!/^[0-9a-f]{40}$/.test(baseRef) || !/^[0-9a-f]{40}$/.test(headRef)) return { ok: false, reasons: ['Base or head ref is not a full commit SHA.'] }
  if (git(repoDir, 'rev-parse', 'HEAD').trim() !== headRef) return { ok: false, reasons: ['Gate checkout is not at the head commit.'] }
  const reasons: string[] = []
  const lines = (s: string) => s.split('\n').filter(Boolean)
  const untracked = lines(git(repoDir, 'ls-files', '--others', '--exclude-standard'))
  const changedSince = (ref: string) => [...lines(git(repoDir, 'diff', '--name-only', '--no-renames', ref, '--')), ...untracked]
  if (!changedSince(headRef).length) reasons.push('no changes')
  else {
    const fp = filesProblem(changedSince(baseRef))
    if (fp) reasons.push(fp)
  }

  const read = (name: string): any => {
    const buf = readRegular(repoDir, name, 'the gate checkout')
    if (typeof buf === 'string') { reasons.push(buf); return undefined }
    try { return JSON.parse(buf.toString('utf8')) } catch { reasons.push(`${name} is not valid JSON.`); return undefined }
  }
  const after = read('composer.json'), lockAfter = read('composer.lock')
  let review: string[] = []
  if (after !== undefined && lockAfter !== undefined) {
    try {
      const before = JSON.parse(git(repoDir, 'show', `${baseRef}:composer.json`))
      const lockBefore = JSON.parse(git(repoDir, 'show', `${baseRef}:composer.lock`))
      const cp = composerJsonProblem(before, after, lockBefore)
      if (cp) reasons.push(cp)
      const lp = lockProblem(lockBefore, lockAfter)
      if (lp) reasons.push(lp)
      review = reviewItemsOf(lockBefore, lockAfter)
    } catch {
      reasons.push('Base composer.json or composer.lock is unreadable.')
    }
  }
  // Model-written repositories or URLs must never be fetched: no composer run after a static failure.
  if (reasons.length) return { ok: false, reasons, review }

  const step = (image: 'site' | 'php84', label: string, args: string[]) => {
    const r = run.exec(image, [...args, ...NO_RUN])
    if (r.code !== 0) reasons.push(`${label} failed`)
    return r
  }
  step('site', 'composer validate', ['validate', '--no-check-publish'])
  step('site', 'composer check-platform-reqs', ['check-platform-reqs', '--lock', '--no-dev'])
  const p84 = run.exec('php84', ['check-platform-reqs', '--lock', '--no-dev', '--format=json', ...NO_RUN])
  try {
    reasons.push(...phpPlatformFailures(p84.stdout).map(f => `PHP 8.4 platform: ${f}`))
  } catch {
    reasons.push('PHP 8.4 platform check output unreadable')
  }
  step('site', 'composer audit', ['audit', '--locked', '--no-dev', '--abandoned=ignore'])
  return { ok: reasons.length === 0, reasons, review }
}
