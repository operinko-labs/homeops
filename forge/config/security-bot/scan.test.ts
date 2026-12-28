import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { parseTrivy, scanImage } from './scan.ts'

// Trimmed output of Trivy 0.77.0, run with scanImage's own arguments.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/trivy__${name}.json`, import.meta.url), 'utf8')
const OLD = fixture('nginx-brotli-202612070903')
const edited = (change: (doc: any) => void, from = OLD) => {
  const doc = JSON.parse(from)
  change(doc)
  return JSON.stringify(doc)
}

test('OS findings are package|cve, one per package', () => {
  const s = parseTrivy(OLD)
  assert.deepEqual([...s.os].sort(), [
    'busybox|CVE-2026-124747', 'busybox|CVE-2026-38754', 'ssl_client|CVE-2026-124747', 'ssl_client|CVE-2026-38754',
  ])
  assert.equal(s.lang.size, 0)
})

test('os-pkgs and lang-pkgs land in their own set, a GHSA alias beside its CVE', () => {
  const s = parseTrivy(fixture('node-22.0.0-alpine'))
  assert.deepEqual([...s.os], ['libssl3|CVE-2024-6119'])
  assert.deepEqual([...s.lang].sort(), [
    'cross-spawn|CVE-2024-21538', 'cross-spawn|CVE-2026-137197', 'cross-spawn|CVE-2026-137199',
    'cross-spawn|GHSA-3xgq-45jj-v275', 'cross-spawn|GHSA-ghv9-86vm-4v8m', 'cross-spawn|GHSA-w3gc-668g-rf8f',
    'glob|CVE-2025-64756', 'glob|GHSA-5j98-mcp5-4vw2',
  ])
})

test("findings in Composer packages are told apart, whether a lock file or an installed.json listed them", () => {
  const vulnerable = (Type: string, PkgName: string) => ({ Class: 'lang-pkgs', Type, Vulnerabilities: [{ VulnerabilityID: 'CVE-1', PkgName }] })
  const s = parseTrivy(edited((d) => { d.Results.push(vulnerable('composer-vendor', 'twig/twig'), vulnerable('composer', 'a/b'), vulnerable('gobinary', 'google.golang.org/grpc')) }))
  assert.deepEqual([...s.composer], ['twig/twig|CVE-1', 'a/b|CVE-1'])
  assert.deepEqual([...s.lang], ['twig/twig|CVE-1', 'a/b|CVE-1', 'google.golang.org/grpc|CVE-1'])
})

test('a finding filed under its GHSA id is also known by its CVE', () => {
  const s = parseTrivy(edited((d) => {
    d.Results[0].Vulnerabilities = [{ VulnerabilityID: 'GHSA-3xgq-45jj-v275', VendorIDs: ['CVE-2024-21538'], PkgName: 'cross-spawn' }]
  }))
  assert.deepEqual([...s.os], ['cross-spawn|GHSA-3xgq-45jj-v275', 'cross-spawn|CVE-2024-21538'])
})

test('a distribution advisory is no alias: one covers several CVEs', () => {
  const s = parseTrivy(edited((d) => {
    d.Results[0].Vulnerabilities = [{ VulnerabilityID: 'CVE-2026-107494', VendorIDs: ['DSA-6682-1'], PkgName: 'openssl' }]
  }))
  assert.deepEqual([...s.os], ['openssl|CVE-2026-107494'])
})

test('a result without vulnerabilities is a clean scan', () => {
  const s = parseTrivy(fixture('nginx-brotli-202612280300'))
  assert.equal(s.os.size + s.lang.size, 0)
})

test("the image's environment comes along, split at the first =", () => {
  assert.equal(parseTrivy(OLD).env.NGINX_VERSION, '1.31.10')
  assert.equal(parseTrivy(edited((d) => { d.Metadata.ImageConfig.config.Env = ['A=b=c', 'EMPTY='] })).env.A, 'b=c')
  assert.deepEqual(parseTrivy(edited((d) => { d.Metadata.ImageConfig.config.Env = ['BARE', 'A=b'] })).env, { BARE: '', A: 'b' })
  assert.deepEqual(parseTrivy(edited((d) => { delete d.Metadata.ImageConfig.config.Env })).env, {})
})

test("an image whose OS packages Trivy can't list throws: it would look clean", () => {
  assert.throws(() => parseTrivy(fixture('busybox')), /no OS packages/)
  assert.throws(() => parseTrivy(fixture('alpine-without-apk-db')), /no OS packages/)
  // Findings in language packages don't make up for it.
  assert.throws(() => parseTrivy(edited((d) => { d.Results.shift() }, fixture('node-22.0.0-alpine'))), /no OS packages/)
})

test('output that is not a Trivy image report throws', () => {
  for (const bad of ['', 'FATAL error', OLD.slice(0, 400), 'null', '[]', '{}']) assert.throws(() => parseTrivy(bad), undefined, bad)
  assert.throws(() => parseTrivy(edited((d) => { d.SchemaVersion = 3 })), /schema/)
  assert.throws(() => parseTrivy(edited((d) => { d.Results[0].Vulnerabilities = {} })), /vulnerabilities/)
  assert.throws(() => parseTrivy(edited((d) => { delete d.Results[0].Vulnerabilities[0].PkgName })), /vulnerability/)
  assert.throws(() => parseTrivy(edited((d) => { d.Results[0].Vulnerabilities[0].VulnerabilityID = '' })), /vulnerability/)
  assert.throws(() => parseTrivy(edited((d) => { d.Results.push({ Class: 'new-class', Vulnerabilities: [{ VulnerabilityID: 'CVE-1', PkgName: 'x' }] }) })), /new-class/)
})

// Trivy's own log lines, from runs of 0.77.0.
const detecting = (os: string, version: string, repository?: string) =>
  `2026-12-28T16:33:04Z\tINFO\tDetected OS\tfamily="${os}" version="${version}"\n2026-12-28T16:33:04Z\tINFO\t[${os}] Detecting vulnerabilities...\tos_version="${version}"${repository === undefined ? '' : ` repository="${repository}"`} pkg_num=72\n`
const CLEAN = fixture('nginx-brotli-202612280300')

// `over` answers the image scan, `probeOver` the scan of the probe's SBOM, which gives a finding by default.
const trivy = (over: any = {}, probeOver: any = {}) => {
  const calls: any[][] = [], probes: { path: string; sbom: any; args: string[]; options: any }[] = []
  const answer = { status: 0, signal: null, stdout: OLD, stderr: detecting('alpine', '3.24', '3.24') }
  const spawnSync: any = (cmd: string, args: string[], options: any) => {
    if (args[0] !== 'sbom') { calls.push([cmd, args, options]); return { ...answer, ...over } }
    const path = args.at(-1)!
    probes.push({ path, sbom: JSON.parse(readFileSync(path, 'utf8')), args, options })
    return { ...answer, stderr: '', ...probeOver }
  }
  return { calls, probes, spawnSync }
}

test('scanImage runs Trivy once per reference', () => {
  const cp = trivy()
  const ref = 'harbor.vaderrp.com/operinko-labs/nginx-brotli:once@sha256:' + 'a'.repeat(64)
  assert.equal(scanImage(ref, cp).os.size, 4)
  scanImage(ref, cp)
  assert.equal(cp.calls.length, 1)
  const [cmd, args, options] = cp.calls[0]
  assert.equal(cmd, 'trivy')
  assert.deepEqual(args, ['image', '--timeout', '10m', '--format', 'json', '--severity', 'HIGH,CRITICAL', '--ignore-unfixed', '--platform', 'linux/amd64', ref])
  assert.equal(options.timeout, 10 * 60_000)
  // Trivy reads .trivyignore and trivy.yaml from its working directory.
  assert.equal(options.cwd, '/')
  scanImage('wodby/vinyl:9.1', cp)
  assert.equal(cp.calls.length, 2)
})

test('an image is accepted once Trivy finds something in an old package of its OS release', () => {
  const cp = trivy({ stdout: CLEAN, stderr: detecting('alpine', '3.25', '') + 'WARN\tThis OS version is not on the EOL list\tfamily="alpine" version="3.25"\n' })
  assert.equal(scanImage('probe:1', cp).os.size, 0)
  assert.equal(cp.probes.length, 1)
  const { path, sbom, args, options } = cp.probes[0]
  assert.deepEqual(args, ['sbom', '--timeout', '10m', '--format', 'json', '--severity', 'HIGH,CRITICAL', '--ignore-unfixed', path])
  assert.equal(options.cwd, '/')
  assert.equal(sbom.bomFormat, 'CycloneDX')
  assert.deepEqual(sbom.components.map((c: any) => [c.type, c.name, c.version, c.purl]), [
    ['operating-system', 'alpine', '3.25', undefined], ['library', 'openssl', '0.1-r0', 'pkg:apk/alpine/openssl@0.1-r0'],
  ])
  assert.ok(isAbsolute(path))
  assert.ok(!existsSync(path))
  // Once per release, not per image.
  scanImage('probe:2', cp)
  assert.equal(cp.probes.length, 1)
})

test("the probe asks for the release and family that Trivy takes its advisories from", () => {
  const cases: [string, string, string, string?][] = [
    ['alpine', 'edge', '3.24', 'edge'], ['debian', '13', '13'], ['ubuntu', '22.04', '22.04'], ['ubuntu', '20.04-ESM', '20.04-ESM'],
  ]
  for (const [os, release, version, repository] of cases) {
    const cp = trivy({ stderr: detecting(os, version, repository) })
    scanImage(`family-${os}-${release}:1`, cp)
    const [osComponent, pkg] = cp.probes[0].sbom.components
    assert.deepEqual([osComponent.name, osComponent.version], [os, release])
    assert.match(pkg.purl, os === 'alpine' ? /^pkg:apk\/alpine\// : new RegExp(`^pkg:deb/${os}/`))
  }
})

test('a release that Trivy has no data for throws, and is asked about again', () => {
  const cp = trivy({ stdout: CLEAN, stderr: detecting('alpine', '3.99', '3.99') }, { stdout: CLEAN })
  assert.throws(() => scanImage('no-data:1', cp), /no-data:1: .*no data for alpine 3\.99/)
  assert.throws(() => scanImage('no-data:1', cp), /no data for alpine 3\.99/)
  assert.equal(cp.probes.length, 2)
  assert.ok(cp.probes.every((p) => !existsSync(p.path)))
})

test('a probe that fails throws and leaves no file', () => {
  const cp = trivy({ stderr: detecting('alpine', '3.98', '3.98') }, { status: 1, stderr: 'SECRET' })
  assert.throws(() => scanImage('probe-fails:1', cp), (e: any) => /probe-fails:1: .*alpine 3\.98.*exit code 1/.test(e.message) && !/SECRET/.test(e.message))
  assert.ok(!existsSync(cp.probes[0].path))
})

test('an OS that is not probed throws', () => {
  const cp = trivy({ stderr: detecting('wolfi', '20230201') })
  assert.throws(() => scanImage('family:1', cp), /family:1: .*wolfi/)
  assert.equal(cp.probes.length, 0)
})

test("a scan that doesn't say which release it used throws", () => {
  // An unsupported family, no OS at all, and a log that was silenced.
  for (const stderr of ['INFO\tDetected OS\tfamily="fedora" version="41"\nWARN\tUnsupported os\tfamily="fedora"\n', 'INFO\tNumber of language-specific files\tnum=0\n', '']) {
    assert.throws(() => scanImage('unknown-os:1', trivy({ stderr })), /unknown-os:1: .*OS/, stderr)
  }
})

test('an Alpine image with the repository of another release throws', () => {
  const stderr = detecting('alpine', '3.24', '3.23') + 'WARN\t[alpine] Mixing Alpine versions is unsupported\tos="3.24" repository="3.23"\n'
  assert.throws(() => scanImage('mixed:1', trivy({ stderr })), /mixed:1: .*mixes Alpine/)
})

test('an OS past its end of life is still scanned', () => {
  const stderr = detecting('alpine', '3.19', '3.19') + 'WARN\tThis OS version is no longer supported by the distribution\tfamily="alpine" version="3.19.1"\nWARN\tThe vulnerability detection may be insufficient because security updates are not provided\n'
  assert.equal(scanImage('old-os:1', trivy({ stdout: fixture('node-22.0.0-alpine'), stderr })).os.size, 1)
})

test('a failed or unreadable scan throws, names the image and is not remembered', () => {
  const failures: [any, RegExp][] = [
    [{ status: 1, stdout: '' }, /broken:1: .*exit code 1/],
    [{ status: 1 }, /exit code 1/], // even with a readable report
    [{ status: null, signal: 'SIGTERM', stdout: '', error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) }, /ETIMEDOUT/],
    [{ status: null, stdout: null, stderr: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) }, /ENOENT/],
    [{ status: null, signal: 'SIGKILL', stdout: '' }, /SIGKILL/],
    [{ stdout: '' }, /broken:1: .*not JSON/],
  ]
  for (const [over, message] of failures) assert.throws(() => scanImage('broken:1', trivy(over)), message)
  assert.equal(scanImage('broken:1', trivy()).os.size, 4)
})

test("no error carries Trivy's own output", () => {
  for (const over of [{ status: 1 }, { stdout: 'SECRET' }, {}]) {
    const stderr = 'WARN\tUnsupported os\tSECRET\n'
    assert.throws(() => scanImage('leaky:1', trivy({ stderr, ...over })), (e: any) => /leaky:1: /.test(e.message) && !/SECRET/.test(e.message + JSON.stringify(e) + String(e.cause)))
  }
})

test('a reference that Trivy could read as an option, or that is no reference, never reaches it', () => {
  for (const ref of ['', '-', '--input=/etc/passwd', '-c:1', ' nginx:1', 'nginx:1 --input x', 'nginx:1\n-c']) {
    const cp = trivy()
    assert.throws(() => scanImage(ref, cp), /bad image reference/, ref)
    assert.equal(cp.calls.length, 0)
  }
})
