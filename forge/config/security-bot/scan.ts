import { execFileSync } from 'node:child_process'

/**
 * An image's fixable High and Critical findings. Members are `package|id`, one for each id a finding goes by, so a
 * finding that site-overview knows by its GHSA id matches one that Trivy files under the CVE.
 */
export interface Scan { os: Set<string>; lang: Set<string>; env: Record<string, string> }

// Ids that name one vulnerability. A distribution's own (DSA, RHSA) covers several, so it's no alias.
const ALIAS = /^(CVE|GHSA|GO)-/
// Starts with a letter or digit, so Trivy can't take it for an option.
const REF = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`Trivy output: ${what}`)
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== ''

/**
 * Trivy's JSON report. Trivy also succeeds, without findings, on an image whose OS it doesn't recognise or whose
 * package database is gone. That isn't proof of a clean image, so a report that lists no OS packages throws.
 */
export function parseTrivy(json: string): Scan {
  const doc = JSON.parse(json)
  check(doc?.SchemaVersion === 2, 'unknown schema')
  const results: any[] = doc.Results ?? []
  check(Array.isArray(results), 'bad results')
  check(results.some((r) => r?.Class === 'os-pkgs' && r.Packages?.length > 0), 'no OS packages found, so the image cannot be judged')

  const scan: Scan = { os: new Set(), lang: new Set(), env: {} }
  for (const r of results) {
    const found = r.Vulnerabilities ?? []
    check(Array.isArray(found), `bad vulnerabilities in ${r.Target}`)
    if (found.length === 0) continue
    const set = r.Class === 'os-pkgs' ? scan.os : r.Class === 'lang-pkgs' ? scan.lang : null
    check(set, `vulnerabilities in a result of class ${r.Class}`)
    for (const v of found) {
      check(isText(v?.VulnerabilityID) && isText(v.PkgName), `bad vulnerability in ${r.Target}`)
      const aliases = (v.VendorIDs ?? []).filter((id: string) => ALIAS.test(id))
      for (const id of [v.VulnerabilityID, ...aliases]) set.add(`${v.PkgName}|${id}`)
    }
  }

  const env: string[] = doc.Metadata?.ImageConfig?.config?.Env ?? []
  scan.env = Object.fromEntries(env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]))
  return scan
}

function trivy(args: string[]): string {
  return execFileSync('trivy', args, { timeout: 10 * 60_000, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' })
}

const scans = new Map<string, Scan>()

/** Scans an image, once per run and reference. Throws when the scan fails or can't be read. `run` is for tests. */
export function scanImage(ref: string, run: (args: string[]) => string = trivy): Scan {
  if (!REF.test(ref)) throw new Error(`bad image reference ${JSON.stringify(ref)}`)
  let scan = scans.get(ref)
  if (!scan) {
    try {
      scan = parseTrivy(run(['image', '--quiet', '--format', 'json', '--severity', 'HIGH,CRITICAL', '--ignore-unfixed', '--platform', 'linux/amd64', ref]))
    } catch (e) {
      throw new Error(`scan of ${ref}: ${(e as Error).message}`, { cause: e })
    }
    scans.set(ref, scan)
  }
  return scan
}
