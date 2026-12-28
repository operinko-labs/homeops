import { test } from 'node:test'
import assert from 'node:assert/strict'
import { imageKeyOf, parseComposer, parseFindings } from './findings.ts'

const NOW = new Date('2026-12-28T12:00:00Z')
const IMAGE = 'harbor.vaderrp.com/operinko-labs/nginx-brotli:alpine-202612280300@sha256:' + 'a'.repeat(64)
const SITES = ['ruoka-admin']

const finding = (over: any = {}) => ({
  site: 'ruoka-admin', source: 'trivy', component: 'nginx:busybox', id: 'CVE-2026-38754', severity: 'warning',
  affected: '1.37.0-r9', fixed: '1.37.0-r10', container: 'nginx', image: IMAGE, digest: 'sha256:' + 'a'.repeat(64), ...over,
})
const source = (name: string, over: any = {}) => ({ site: 'ruoka-admin', source: name, last_success: '2026-12-28T10:10:00+00:00', interval: 86400, ...over })
const json = (over: any = {}) => JSON.stringify({ findings: [], sources: [source('images'), source('runtimes')], unscanned: [], ...over })
const parse = (over: any = {}, sites = SITES) => parseFindings(json(over), sites, NOW)
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
const LIMIT = (2 * 86400 + 3600) * 1000

test('returns a trivy finding, with the component split into container and product', () => {
  assert.deepEqual(parse({ findings: [finding()] }), {
    findings: [{ site: 'ruoka-admin', source: 'trivy', id: 'CVE-2026-38754', component: 'nginx:busybox', container: 'nginx', product: 'busybox', image: IMAGE, fixed: '1.37.0-r10', critical: false }],
    stale: [],
  })
})

test('a finding is critical when site-overview calls it that', () => {
  const r = parse({ findings: [finding({ severity: 'critical' }), finding({ id: 'CVE-2026-2' }), finding({ id: 'CVE-2026-3', severity: undefined })] })
  assert.deepEqual(r.findings.map(f => f.critical), [true, false, false])
})

test('only trivy and nvd findings on the given sites; others may lack an image', () => {
  const none = { container: null, image: null, digest: null }
  const r = parse({ findings: [
    finding({ source: 'nvd', component: 'nginx:nginx', id: 'CVE-2026-1', fixed: null }),
    finding({ site: 'paikky', id: 'CVE-2026-2' }),
    finding({ source: 'composer-advisory', component: 'drupal/core', id: 'SA CORE 1', ...none }),
    finding({ source: 'npm-advisory', component: 'left-pad', ...none }),
    finding({ source: 'health', component: 'health', id: 'down', fixed: null, ...none }),
  ] })
  assert.deepEqual(r.findings.map(f => `${f.source} ${f.id} ${f.fixed}`), ['nvd CVE-2026-1 null'])
  assert.deepEqual(r.stale, [])
})

test('images or runtimes older than twice the interval plus an hour is stale', () => {
  assert.deepEqual(parse({ sources: [source('images', { last_success: ago(LIMIT) }), source('runtimes')] }).stale, [])
  assert.deepEqual(parse({ sources: [source('images', { last_success: ago(LIMIT + 1) }), source('runtimes')] }).stale, ['ruoka-admin/images'])
  assert.deepEqual(parse({ sources: [source('images'), source('runtimes', { last_success: ago(LIMIT + 1) })] }).stale, ['ruoka-admin/runtimes'])
})

test('a source never polled, or absent, is stale', () => {
  assert.deepEqual(parse({ sources: [source('images', { last_success: null }), source('runtimes')] }).stale, ['ruoka-admin/images'])
  assert.deepEqual(parse({ sources: [source('images')] }).stale, ['ruoka-admin/runtimes'])
  assert.deepEqual(parse({}, ['ruoka-admin', 'charts']).stale, ['charts/images', 'charts/runtimes'])
})

test('other sources and unlisted sites do not count as stale', () => {
  const sources = [source('images'), source('runtimes'), source('health', { last_success: null }), source('images', { site: 'paikky', last_success: null })]
  assert.deepEqual(parse({ sources }).stale, [])
})

test('an unscanned image on a listed site is stale', () => {
  const unscanned = [{ site: 'ruoka-admin', container: 'varnish', scan: 'pending' }, { site: 'paikky', container: 'app', scan: 'unavailable' }]
  assert.deepEqual(parse({ unscanned }).stale, ['ruoka-admin/images:varnish'])
})

test('a trivy or nvd finding without an image makes its site stale, once', () => {
  const r = parse({ findings: [finding({ image: null }), finding({ source: 'nvd', image: null }), finding({ id: 'CVE-2026-2' })] })
  assert.deepEqual(r.findings.map(f => f.id), ['CVE-2026-2'])
  assert.deepEqual(r.stale, ['ruoka-admin/images'])
})

test('malformed JSON throws', () => {
  assert.throws(() => parseFindings('<html>', SITES, NOW))
  for (const body of ['null', '[]', '{}']) assert.throws(() => parseFindings(body, SITES, NOW), /findings JSON/, body)
  for (const key of ['findings', 'sources', 'unscanned']) {
    assert.throws(() => parse({ [key]: undefined }), /findings JSON/, `missing ${key}`)
    assert.throws(() => parse({ [key]: [null] }), /findings JSON/, `null in ${key}`)
  }
})

test('a wrong field throws instead of reading as fresh or clean', () => {
  const bad = (over: any) => assert.throws(() => parse(over), /findings JSON/, JSON.stringify(over))
  bad({ findings: [finding({ site: undefined })] })
  bad({ findings: [finding({ source: undefined })] })
  bad({ findings: [finding({ component: 'busybox' })] })
  bad({ findings: [finding({ fixed: 1 })] })
  bad({ findings: [finding({ image: undefined })] })
  bad({ sources: [source('images', { last_success: 'yesterday' })] })
  bad({ sources: [source('images', { last_success: undefined })] })
  bad({ sources: [source('images', { interval: '86400' })] })
  bad({ unscanned: [{ site: 'ruoka-admin' }] })
})

test('an id or image outside the allowed characters throws', () => {
  for (const v of ['CVE 1', 'CVE-1\n', 'CVE-1;x', '$(x)', '`x`', 'a|b', '']) {
    assert.throws(() => parse({ findings: [finding({ id: v })] }), /findings JSON/, JSON.stringify(v))
    assert.throws(() => parse({ findings: [finding({ image: v })] }), /findings JSON/, JSON.stringify(v))
  }
})

test('imageKeyOf joins site, container, product and id', () => {
  const [f] = parse({ findings: [finding()] }).findings
  assert.equal(imageKeyOf(f!), 'ruoka-admin|nginx|busybox|CVE-2026-38754')
})

test("parseComposer: the sites' composer advisories, and which sites have fresh ones", () => {
  const dep = (over: any = {}) => source('dependencies', { interval: 3600, ...over })
  const row = (over: any = {}) => finding({ source: 'composer-advisory', component: 'drupal/core', id: 'SA-CORE-1', image: null, ...over })
  const of = (over: any) => parseComposer(json(over), SITES, NOW)
  assert.deepEqual(of({ sources: [dep()], findings: [row(), row({ site: 'paikky' }), finding()] }), { findings: [{ site: 'ruoka-admin', package: 'drupal/core', id: 'SA-CORE-1' }], fresh: ['ruoka-admin'] })
  assert.deepEqual(of({ sources: [dep({ last_success: ago((2 * 3600 + 3600) * 1000 + 1) })] }).fresh, [])
  assert.deepEqual(of({ sources: [dep({ last_success: null })] }).fresh, [])
  assert.deepEqual(of({ sources: [] }).fresh, [])
  assert.throws(() => of({ sources: [dep()], findings: [row({ component: null })] }), /bad/)
})
