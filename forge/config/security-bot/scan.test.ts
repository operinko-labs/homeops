import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
const DETECTED = '2026-12-28T16:33:04Z\tINFO\tDetected OS\tfamily="alpine" version="3.24.4"\n'
const trivy = (over: any = {}) => {
  const calls: any[][] = []
  const spawnSync: any = (...a: any[]) => { calls.push(a); return { status: 0, signal: null, stdout: OLD, stderr: DETECTED, ...over } }
  return { calls, spawnSync }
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

test('an OS that Trivy says it does not know throws', () => {
  for (const line of [
    'WARN\tThis OS version is not on the EOL list\tfamily="alpine" version="3.99"',
    'WARN\tUnsupported os\tfamily="fedora"',
    'WARN\t[alpine] Mixing Alpine versions is unsupported\tos="3.24" repository="3.99"',
  ]) assert.throws(() => scanImage('unknown-os:1', trivy({ stderr: `${DETECTED}2026-12-28T16:33:04Z\t${line}\n` })), /unknown-os:1: .*OS/, line)
})

test('an OS past its end of life is still scanned', () => {
  const stderr = DETECTED + 'WARN\tThis OS version is no longer supported by the distribution\tfamily="alpine" version="3.19.1"\nWARN\tThe vulnerability detection may be insufficient because security updates are not provided\n'
  assert.equal(scanImage('old-os:1', trivy({ stdout: fixture('node-22.0.0-alpine'), stderr })).os.size, 1)
})

test('a silent Trivy throws: it could be hiding that warning', () => {
  assert.throws(() => scanImage('silent:1', trivy({ stderr: '' })), /silent:1: .*OS/)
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
    const stderr = DETECTED + 'WARN\tUnsupported os\tSECRET\n'
    assert.throws(() => scanImage('leaky:1', trivy({ stderr, ...over })), (e: any) => !/SECRET/.test(e.message + JSON.stringify(e) + String(e.cause)))
  }
})

test('a reference that Trivy could read as an option, or that is no reference, never reaches it', () => {
  for (const ref of ['', '-', '--input=/etc/passwd', '-c:1', ' nginx:1', 'nginx:1 --input x', 'nginx:1\n-c']) {
    const cp = trivy()
    assert.throws(() => scanImage(ref, cp), /bad image reference/, ref)
    assert.equal(cp.calls.length, 0)
  }
})
