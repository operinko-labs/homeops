import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const NO_RUN = ['--no-plugins', '--no-scripts']

export function runGate(repoDir: string, baseRef: string, run: GateRunner): GateResult {
  const reasons: string[] = []
  const lines = (s: string) => s.split('\n').filter(Boolean)
  const changed = [...lines(git(repoDir, 'diff', '--name-only', baseRef)), ...lines(git(repoDir, 'ls-files', '--others', '--exclude-standard'))]
  const fp = filesProblem(changed)
  if (fp) reasons.push(fp)

  try {
    const before = JSON.parse(git(repoDir, 'show', `${baseRef}:composer.json`))
    const after = JSON.parse(readFileSync(join(repoDir, 'composer.json'), 'utf8'))
    const lockAfter = JSON.parse(readFileSync(join(repoDir, 'composer.lock'), 'utf8'))
    const cp = composerJsonProblem(before, after, lockAfter)
    if (cp) reasons.push(cp)
  } catch (e) {
    reasons.push(`composer.json or composer.lock unreadable: ${(e as Error).message}`)
  }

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
