import { spawnSync } from 'node:child_process'

/**
 * An image's fixable High and Critical findings. Members are `package|id`, one for each id a finding goes by, so a
 * finding that site-overview knows by its GHSA id matches one that Trivy files under the CVE.
 */
export interface Scan { os: Set<string>; lang: Set<string>; env: Record<string, string> }

interface Spawner { spawnSync: typeof spawnSync }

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
  let doc: any
  try {
    doc = JSON.parse(json)
  } catch {
    throw new Error('Trivy output: not JSON') // the parser's own message quotes the text
  }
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
  scan.env = Object.fromEntries(env.map((e) => {
    const [name, ...value] = e.split('=')
    return [name, value.join('=')]
  }))
  return scan
}

const TIMEOUT_MIN = 10

// For an OS or a version it doesn't know, Trivy may have no advisories: it then reports no vulnerabilities, and this
// warning is the only sign. Texts of 0.77.0: check them when Trivy is updated. The version list is built into Trivy, so
// it can lag behind the database. Alpine is matched by its package repository, so one of another release counts too.
// An OS past its end of life has another text, and is fine.
const UNKNOWN_OS = /This OS version is not on the EOL list|Unsupported os|Mixing Alpine versions is unsupported/

/** Runs Trivy and returns its report. Errors leave out what Trivy wrote. */
function trivy(ref: string, cp: Spawner): string {
  const r = cp.spawnSync('trivy', [
    'image', '--timeout', `${TIMEOUT_MIN}m`, '--format', 'json', '--severity', 'HIGH,CRITICAL', '--ignore-unfixed', '--platform', 'linux/amd64', ref,
  ], {
    cwd: '/', // away from any .trivyignore or trivy.yaml
    timeout: TIMEOUT_MIN * 60_000, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8',
  })
  if (r.error) throw new Error(`Trivy failed: ${(r.error as NodeJS.ErrnoException).code}`)
  if (r.status !== 0) throw new Error(`Trivy failed: ${r.signal ?? `exit code ${r.status}`}`)
  if (UNKNOWN_OS.test(r.stderr)) throw new Error("Trivy doesn't know the image's OS or its version")
  // Without its log, that warning could be missing too.
  if (!r.stderr.includes('Detected OS')) throw new Error("Trivy didn't log which OS it detected")
  return r.stdout
}

const scans = new Map<string, Scan>()

/** Scans an image, once per run and reference. Throws when the scan fails or can't be trusted. */
export function scanImage(ref: string, cp: Spawner = { spawnSync }): Scan {
  if (!REF.test(ref)) throw new Error(`bad image reference ${JSON.stringify(ref)}`)
  let scan = scans.get(ref)
  if (!scan) {
    try {
      scan = parseTrivy(trivy(ref, cp))
    } catch (e) {
      throw new Error(`scan of ${ref}: ${(e as Error).message}`)
    }
    scans.set(ref, scan)
  }
  return scan
}
