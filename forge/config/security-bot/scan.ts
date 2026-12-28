import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * An image's fixable High and Critical findings. Members are `package|id`, one for each id a finding goes by, so a
 * finding that site-overview knows by its GHSA id matches one that Trivy files under the CVE.
 */
export interface Scan {
  os: Set<string>; lang: Set<string>
  composer: Set<string> // the part of `lang` that is in Composer packages
  env: Record<string, string>
}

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

  const scan: Scan = { os: new Set(), lang: new Set(), composer: new Set(), env: {} }
  for (const r of results) {
    const found = r.Vulnerabilities ?? []
    check(Array.isArray(found), `bad vulnerabilities in ${r.Target}`)
    if (found.length === 0) continue
    const set = r.Class === 'os-pkgs' ? scan.os : r.Class === 'lang-pkgs' ? scan.lang : null
    check(set, `vulnerabilities in a result of class ${r.Class}`)
    for (const v of found) {
      check(isText(v?.VulnerabilityID) && isText(v.PkgName), `bad vulnerability in ${r.Target}`)
      const aliases = (v.VendorIDs ?? []).filter((id: string) => ALIAS.test(id))
      for (const id of [v.VulnerabilityID, ...aliases]) {
        set.add(`${v.PkgName}|${id}`)
        // From a lock file, or from the installed.json of an image.
        if (set === scan.lang && ['composer', 'composer-vendor'].includes(r.Type)) scan.composer.add(`${v.PkgName}|${id}`)
      }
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

const FLAGS = ['--timeout', `${TIMEOUT_MIN}m`, '--format', 'json', '--severity', 'HIGH,CRITICAL', '--ignore-unfixed']

/** Runs Trivy and returns its report and log. Errors leave out what Trivy wrote. */
function trivy(args: string[], cp: Spawner): { report: string; log: string } {
  const r = cp.spawnSync('trivy', args, {
    cwd: '/', // away from any .trivyignore or trivy.yaml
    timeout: TIMEOUT_MIN * 60_000, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8',
  })
  if (r.error) throw new Error(`Trivy failed: ${(r.error as NodeJS.ErrnoException).code}`)
  if (r.status !== 0) throw new Error(`Trivy failed: ${r.signal ?? `exit code ${r.status}`}`)
  return { report: r.stdout, log: r.stderr }
}

// The OS families of the images we pin, and how each writes the version of a package as old as they come.
const PROBES: Record<string, { type: string; version: string }> = {
  alpine: { type: 'apk', version: '0.1-r0' },
  debian: { type: 'deb', version: '0.1-1' },
  ubuntu: { type: 'deb', version: '0.1-1' },
}

const probed = new Set<string>()

/**
 * Throws unless Trivy has advisories for this OS release. Without them it reports no vulnerabilities and succeeds, which
 * looks like a clean image. So, once per release, it has to find something in an ancient openssl.
 */
function probe(family: string, release: string, cp: Spawner): void {
  const os = `${family} ${release}`
  if (probed.has(os)) return
  if (!Object.hasOwn(PROBES, family)) throw new Error(`no way to check that Trivy has data for OS ${os}`)
  const { type, version } = PROBES[family]
  const dir = mkdtempSync(join(resolve(tmpdir()), 'trivy-probe-'))
  let found: number
  try {
    const path = join(dir, 'sbom.json')
    writeFileSync(path, JSON.stringify({
      bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
      components: [
        { type: 'operating-system', name: family, version: release },
        { type: 'library', name: 'openssl', version, purl: `pkg:${type}/${family}/openssl@${version}` },
      ],
    }))
    found = parseTrivy(trivy(['sbom', ...FLAGS, path], cp).report).os.size
  } catch (e) {
    throw new Error(`check that Trivy has data for ${os}: ${(e as Error).message}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  if (found === 0) throw new Error(`Trivy has no data for ${os}`)
  probed.add(os)
}

// The release that Trivy looks advisories up by. For Alpine that's the package repository's, if it has one.
const DETECTING = /\[([a-z-]+)\] Detecting vulnerabilities\.\.\.\s+os_version="([\w.-]+)"(?: repository="([\w.-]*)")?/

const scans = new Map<string, Scan>()

/** Scans an image, once per run and reference. Throws when the scan fails or can't be trusted. */
export function scanImage(ref: string, cp: Spawner = { spawnSync }): Scan {
  if (!REF.test(ref)) throw new Error(`bad image reference ${JSON.stringify(ref)}`)
  let scan = scans.get(ref)
  if (!scan) {
    try {
      const { report, log } = trivy(['image', ...FLAGS, '--platform', 'linux/amd64', ref], cp)
      scan = parseTrivy(report)
      if (log.includes('Mixing Alpine versions')) throw new Error('the image mixes Alpine releases')
      const os = DETECTING.exec(log)
      if (!os) throw new Error("Trivy didn't say which OS release it used")
      probe(os[1], os[3] || os[2], cp)
    } catch (e) {
      throw new Error(`scan of ${ref}: ${(e as Error).message}`)
    }
    scans.set(ref, scan)
  }
  return scan
}
