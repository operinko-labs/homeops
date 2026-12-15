import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export interface GateResult { ok: boolean; reasons: string[] }
export interface GateRunner { exec(image: 'site' | 'php84', args: string[]): { code: number; stdout: string; stderr: string } }

const ALLOWED_FILES = new Set(['composer.json', 'composer.lock'])
const FREE_KEYS = new Set(['require', 'conflict'])

export function filesProblem(changed: string[]): string | null {
  if (!changed.length) return 'no changes'
  const bad = changed.filter(f => !ALLOWED_FILES.has(f))
  return bad.length ? `files outside composer.json and composer.lock changed: ${bad.join(', ')}` : null
}

// Only require/conflict may change: any other key can run code in site CI (plugins, scripts, patches) or pull code from elsewhere.
export function composerJsonProblem(before: any, after: any, lockAfter: any): string | null {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  for (const k of keys) {
    if (FREE_KEYS.has(k)) continue
    if (!isDeepStrictEqual(before?.[k], after?.[k])) return `composer.json key "${k}" changed`
  }
  const oldReq = before?.require ?? {}, newReq = after?.require ?? {}
  const locked = new Set([...(lockAfter?.packages ?? []), ...(lockAfter?.['packages-dev'] ?? [])].map((p: any) => p.name))
  for (const name of Object.keys(oldReq)) if (!(name in newReq)) return `require entry "${name}" was removed`
  for (const name of Object.keys(newReq)) if (!(name in oldReq) && !locked.has(name)) return `new require entry "${name}" is not in composer.lock`
  return null
}

export function phpPlatformFailures(checkPlatformJson: string): string[] {
  const rows = JSON.parse(checkPlatformJson) as any[]
  return rows
    .filter(r => (r.status === 'failed' || r.status === 'missing') && (r.name === 'php' || r.name === 'php-64bit'))
    .map(r => `${r.name} ${r.version ?? 'missing'} does not satisfy ${r.failed_requirement?.constraint ?? 'its requirement'}`)
}

export const LOCK_HOSTS = ['api.github.com', 'github.com', 'codeload.github.com', 'git.drupalcode.org', 'ftp.drupal.org', 'registry.npmjs.org']

function urlHost(url: string): string | null {
  const scp = /^[\w.-]+@([\w.-]+):/.exec(url)
  if (scp) return scp[1]
  try { return new URL(url).hostname } catch { return null }
}

export function lockProblem(lockBefore: any, lockAfter: any): string | null {
  const all = (l: any): any[] => [...(l?.packages ?? []), ...(l?.['packages-dev'] ?? [])]
  const before = new Map(all(lockBefore).map(p => [p.name, p]))
  for (const p of all(lockAfter)) {
    const b = before.get(p.name)
    if (b && b.version === p.version) {
      if (!isDeepStrictEqual(b, p)) return `locked package "${p.name}" changed without a version change`
      continue
    }
    for (const u of [p.dist?.url, p.source?.url]) {
      if (u == null) continue
      const host = typeof u === 'string' ? urlHost(u) : null
      if (!host || !LOCK_HOSTS.includes(host)) return `locked package "${p.name}" uses a URL host that is not allowed`
    }
    if (!isDeepStrictEqual(p.extra?.patches, b?.extra?.patches)) return `locked package "${p.name}" carries patches`
    if (!b && p.type === 'composer-plugin') return `new locked package "${p.name}" is a composer plugin`
    if (b && b.type !== p.type) return `locked package "${p.name}" changed type`
  }
  return null
}

const MAX_BYTES = 5 * 1024 * 1024
const FILES = ['composer.json', 'composer.lock']
// Fixed reason texts only: the files come from the model's work dir and are untrusted.
function fileProblem(dir: string, name: string): string | null {
  try {
    const st = lstatSync(join(dir, name))
    if (!st.isFile()) return `${name} in the fixer's work dir is not a regular file.`
    if (st.size > MAX_BYTES) return `${name} in the fixer's work dir is too large.`
  } catch {
    return `${name} in the fixer's work dir is not a regular file.`
  }
  return null
}

export function importComposerFiles(modelRepo: string, gateRepo: string): string | null {
  for (const f of FILES) { const p = fileProblem(modelRepo, f); if (p) return p }
  try {
    for (const f of FILES) copyFileSync(join(modelRepo, f), join(gateRepo, f))
  } catch {
    return 'Copying the fixer\'s composer files failed.'
  }
  return null
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const NO_RUN = ['--no-plugins', '--no-scripts']

// repoDir must be secbot's own checkout at baseRef (a full SHA); never the model's clone.
export function runGate(repoDir: string, baseRef: string, run: GateRunner): GateResult {
  if (!/^[0-9a-f]{40}$/.test(baseRef)) return { ok: false, reasons: ['Base ref is not a full commit SHA.'] }
  if (git(repoDir, 'rev-parse', 'HEAD').trim() !== baseRef) return { ok: false, reasons: ['Gate checkout is not at the base commit.'] }
  const reasons: string[] = []
  const lines = (s: string) => s.split('\n').filter(Boolean)
  const changed = [...lines(git(repoDir, 'diff', '--name-only', '--no-renames', baseRef, '--')), ...lines(git(repoDir, 'ls-files', '--others', '--exclude-standard'))]
  const fp = filesProblem(changed)
  if (fp) reasons.push(fp)

  const read = (name: string): any => {
    const p = fileProblem(repoDir, name)
    if (p) { reasons.push(p); return undefined }
    try { return JSON.parse(readFileSync(join(repoDir, name), 'utf8')) } catch { reasons.push(`${name} is not valid JSON.`); return undefined }
  }
  const after = read('composer.json'), lockAfter = read('composer.lock')
  if (after !== undefined && lockAfter !== undefined) {
    try {
      const before = JSON.parse(git(repoDir, 'show', `${baseRef}:composer.json`))
      const lockBefore = JSON.parse(git(repoDir, 'show', `${baseRef}:composer.lock`))
      const cp = composerJsonProblem(before, after, lockAfter)
      if (cp) reasons.push(cp)
      const lp = lockProblem(lockBefore, lockAfter)
      if (lp) reasons.push(lp)
    } catch {
      reasons.push('Base composer.json or composer.lock is unreadable.')
    }
  }
  // Model-written repositories or URLs must never be fetched: no composer run after a static failure.
  if (reasons.length) return { ok: false, reasons }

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
  return { ok: reasons.length === 0, reasons }
}
