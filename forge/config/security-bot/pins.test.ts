import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ImageFinding } from './findings.ts'
import { applyPin, pinDiffProblem, pinFor, PINS, refIn, type Pin } from './pins.ts'

// Copies of the real files, one flat .txt each: under their own names yamllint would lint them and Renovate bump them.
const fixture = (repo: string, path: string) =>
  readFileSync(join(import.meta.dirname, 'fixtures', `${[repo.split('/')[1], ...path.split('/')].join('__')}.txt`), 'utf8')
const filesOf = (p: Pin): Record<string, string> =>
  Object.fromEntries([p.path, ...(p.chart ? [p.chart] : [])].map((path) => [path, fixture(p.repo, path)]))
const pin = (id: string): Pin => {
  const p = PINS.find((x) => x.id === id)
  assert.ok(p, id)
  return p
}

const SITES = ['kyronautopalvelu', 'medikabalans', 'ruoka-admin', 'leo_cal', 'ruskonkesateatteri']
const PHP = '8.5-fpm-alpine-202612281404@sha256:9e5872a1265c1edb62a75df2883e724228a36f2f30dff9003b579f93a58963ba'
const TODAY: Record<string, string> = {
  ...Object.fromEntries(SITES.map((s) => [`${s}/php-fpm`, PHP])),
  'charts/nginx': 'alpine-202612280300@sha256:08ab661cbff2765544a2ecac0fb6dfbf0532c8c76c38975ec05fd2f043c641ea',
  'charts/dragonfly': 'ubuntu-202612280300@sha256:cbb99516eaaf8f9c06dcced11a859433e0f1b4c30b326926e6946c5a2f70c96d',
  'charts/varnish': '9.1@sha256:5b4f139b6890edb99898ea94bbb902b179e9d4a63fd8aff177fb722e2da351f7',
  'homeops/ruoka-nginx': '1.31-alpine-202612280315@sha256:f04658074f0d4f5aba9a4998d4d1ba6a5751e35392e59078061cee0b60ec2d80',
  'homeops/ruoka-git-sync': 'v4.8.1',
  'lab-images/dragonfly': 'v2.2.1@sha256:5fb33b152ccf54d304e1914cb6b94e0a18f06a70140762f50ed51a63de49c858',
  'lab-images/drupal-php-fpm': '8.5.13-fpm-alpine@sha256:c83323270caaa4ecd6c7289aea40e111bef912f2066a209a52b27bc405555035',
  'lab-images/nginx-brotli': 'alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8',
  'lab-images/nginx-unprivileged': '1.31-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e',
}
const NEXT = `9.9-next@sha256:${'e'.repeat(64)}`

const finding = (site: string, container: string): ImageFinding =>
  ({ site, container, source: 'trivy', id: 'CVE-2026-1', component: `${container}:x`, product: 'x', image: 'x', fixed: '2', critical: false })

/** What the gate says of a pull request that is applyPin's result with `edit` on top. */
function problemAfter(id: string, edit: (after: Record<string, string>, p: Pin) => void, changed?: string[]): string | null {
  const p = pin(id), before = filesOf(p), after = applyPin(p, before, NEXT)
  edit(after, p)
  return pinDiffProblem(p, before, after, changed ?? Object.keys(before))
}

test('every pin reads its ref from the real file', () => {
  assert.deepEqual(Object.fromEntries(PINS.map((p) => [p.id, refIn(p, filesOf(p)[p.path])])), TODAY)
})

test('pinFor finds the pin that serves a container', () => {
  for (const site of SITES) {
    assert.equal(pinFor(finding(site, 'php-fpm'))?.id, `${site}/php-fpm`)
    for (const c of ['nginx', 'dragonfly', 'varnish']) assert.equal(pinFor(finding(site, c))?.id, `charts/${c}`)
  }
  for (const c of ['nginx', 'dragonfly', 'varnish']) assert.equal(pinFor(finding('charts', c))?.id, `charts/${c}`)
  for (const c of ['dragonfly', 'drupal-php-fpm', 'nginx-brotli', 'nginx-unprivileged']) assert.equal(pinFor(finding('lab-images', c))?.id, `lab-images/${c}`)
  assert.equal(pinFor(finding('ruoka-admin', 'app'))?.id, 'homeops/ruoka-nginx')
  assert.equal(pinFor(finding('ruoka-admin', 'git-sync'))?.id, 'homeops/ruoka-git-sync')
})

test('pinFor gives null for a container no pin serves', () => {
  for (const [site, c] of [['ruoka-admin', 'socat'], ['leo_cal', 'app'], ['medikabalans', 'git-sync'], ['charts', 'php-fpm'], ['gpro-main', 'nginx']]) {
    assert.equal(pinFor(finding(site, c)), null, `${site}/${c}`)
  }
})

test('the map is consistent: one pin per container, builtBy names a lab-images pin with a workflow', () => {
  const served = PINS.flatMap((p) => p.serves.map((s) => `${s.site}|${s.container}`))
  assert.equal(new Set(served).size, served.length)
  assert.equal(new Set(PINS.map((p) => p.id)).size, PINS.length)
  for (const p of PINS) {
    assert.equal(!!p.workflow, p.repo === 'operinko-labs/lab-images', p.id)
    if (!p.builtBy) continue
    assert.ok(pin(p.builtBy).workflow, p.id)
    assert.equal(p.image, `harbor.vaderrp.com/operinko-labs/${p.builtBy.split('/')[1]}`)
  }
})

test('applyPin changes the ref and nothing else', () => {
  for (const p of PINS) {
    const before = filesOf(p), copy = { ...before }, after = applyPin(p, before, NEXT)
    assert.equal(after[p.path], before[p.path].replaceAll(TODAY[p.id], NEXT), p.id)
    assert.equal(refIn(p, after[p.path]), NEXT)
    assert.deepEqual(Object.keys(after), Object.keys(before))
    if (p.chart) assert.equal(after[p.chart], before[p.chart].replace('version: 0.13.8\n', 'version: 0.13.9\n'))
    assert.deepEqual(before, copy)
  }
})

test('both FROM lines of nginx-brotli move together, and disagreeing ones throw', () => {
  const p = pin('lab-images/nginx-brotli'), before = filesOf(p)
  const after = applyPin(p, before, NEXT)[p.path]
  assert.equal(after.split(`FROM ${p.image}:${NEXT}`).length - 1, 2)
  assert.match(after, /^FROM \S+ AS builder$/m)
  const split = before[p.path].replace(TODAY[p.id], NEXT)
  assert.throws(() => refIn(p, split), /disagree/)
  assert.throws(() => applyPin(p, { [p.path]: split }, NEXT), /disagree/)
})

test('a chart patch version counts past 9, and an unreadable one throws', () => {
  const p = pin('charts/nginx'), files = filesOf(p), chart = p.chart!
  const withVersion = (v: string) => ({ ...files, [chart]: files[chart].replace('version: 0.13.8', v) })
  assert.match(applyPin(p, withVersion('version: 0.13.9'), NEXT)[chart], /^version: 0\.13\.10$/m)
  for (const v of ['version: 0.13.8-rc1', 'version: "0.13.8"', '# version: 0.13.8', 'version: 0.13.8\nversion: 0.13.8', 'version: 0.13.8\r']) {
    assert.throws(() => applyPin(p, withVersion(v), NEXT), /version/, JSON.stringify(v))
  }
})

test('refIn throws on a pin it cannot rewrite, and skips comments', () => {
  const from = pin('leo_cal/php-fpm'), helm = pin('homeops/ruoka-git-sync'), values = pin('charts/varnish')
  const ref = `1.0@sha256:${'a'.repeat(64)}`
  const bad: [Pin, string][] = [
    [from, ''],
    [from, `# FROM ${from.image}:${ref}\n`],
    [from, `FROM ${from.image}\n`],
    [from, `FROM ${from.image}@sha256:${'a'.repeat(64)}\n`],
    [from, `FROM ${from.image}:${ref}\r\n`],
    [from, `FROM ${from.image}:1.0@sha256:abc\n`],
    [from, `FROM ${from.image}-evil:${ref}\n`],
    [from, `FROM ${from.image}:${ref}\nfrom ${from.image}:2.0\n`],
    [from, `FROM ${from.image}:${ref}\nFROM --platform=linux/amd64 ${from.image}:2.0\n`],
    [from, `FROM ${from.image}:${ref}\nCOPY --from=${from.image}:2.0 /a /b\n`],
    [values, `varnish:\n  image: "${values.image}:${ref}"\n`],
    [values, `varnish:\n  image: ${values.image}:${ref}\nx: {image: ${values.image}:2.0}\n`],
    [helm, `image:\n  repository: ${helm.image}\n`],
    [helm, `image:\n  repository: ${helm.image}\nother:\n  tag: v1\n`],
    [helm, `image:\n  repository: ${helm.image}\ntag: v1\n`],
    [helm, `image:\n  repository: ${helm.image}\n  pullPolicy: Always\n  tag: v1\n`],
  ]
  for (const [p, text] of bad) assert.throws(() => refIn(p, text), undefined, JSON.stringify(text))
  assert.equal(refIn(from, `# FROM ${from.image}:old\nFROM ${from.image}:${ref}\n`), ref)
})

test('applyPin refuses a new ref that is not one tag and digest, a ref already pinned, and a missing file', () => {
  const p = pin('charts/nginx'), files = filesOf(p), digest = `@sha256:${'e'.repeat(64)}`
  for (const next of ['', '1.0', digest, `1.0${digest}\n`, `1.0\nx${digest}`, `$&${digest}`, `$1${digest}`, `1.0 ${digest}`, `1.0${digest} # x`, `1.0${digest}f`, `1.0${digest.toUpperCase()}`, `a/b:1.0${digest}`, `${'a'.repeat(129)}${digest}`]) {
    assert.throws(() => applyPin(p, files, next), /not a tag and digest/, JSON.stringify(next))
  }
  assert.throws(() => applyPin(p, files, TODAY[p.id]), /already/)
  assert.throws(() => applyPin(p, { [p.path]: files[p.path] }, NEXT), /Chart\.yaml is missing/)
  assert.throws(() => applyPin(p, { [p.chart!]: files[p.chart!] }, NEXT), /values\.yaml is missing/)
})

test('the gate accepts exactly what applyPin produces', () => {
  for (const p of PINS) {
    const before = filesOf(p)
    assert.equal(pinDiffProblem(p, before, applyPin(p, before, NEXT), Object.keys(before).reverse()), null, p.id)
  }
})

test('the gate refuses any other changed byte', () => {
  const edits: [string, (t: string) => string][] = [
    ['an extra line', (t) => `${t}RUN true\n`],
    ['a comment', (t) => `# hi\n${t}`],
    ['no final newline', (t) => t.replace(/\n$/, '')],
    ['a second final newline', (t) => `${t}\n`],
    ['CRLF', (t) => t.replaceAll('\n', '\r\n')],
    ['one CR', (t) => t.replace(/\n$/, '\r\n')],
    ['trailing space', (t) => t.replace(NEXT, `${NEXT} `)],
    ['a line separator', (t) => t.replace(NEXT, `${NEXT}\u2028x`)],
    ['a second document', (t) => `${t}---\nkind: ConfigMap\n`],
    ['a BOM', (t) => `\ufeff${t}`],
    ['nothing left', () => ''],
  ]
  for (const p of PINS) {
    for (const [what, edit] of edits) assert.ok(problemAfter(p.id, (a) => { a[p.path] = edit(a[p.path]) }), `${p.id}: ${what}`)
    if (p.chart) assert.ok(problemAfter(p.id, (a) => { a[p.chart!] += '\n' }), `${p.id}: chart`)
  }
})

test('the gate refuses a line that only looks like the pin', () => {
  const add = (id: string, line: (p: Pin) => string) => problemAfter(id, (a, p) => { a[p.path] += line(p) })
  assert.ok(add('leo_cal/php-fpm', (p) => `FROM ${p.image}:${NEXT}\n`))
  assert.ok(add('leo_cal/php-fpm', (p) => `# FROM ${p.image}:${NEXT}\n`))
  assert.ok(add('charts/nginx', (p) => `extra:\n  image: ${p.image}:${NEXT}\n`))
  assert.ok(add('homeops/ruoka-nginx', (p) => `      repository: ${p.image}\n      tag: ${NEXT}\n`))
  // The pin commented out, with its replacement on the next line.
  assert.ok(problemAfter('leo_cal/php-fpm', (a, p) => { a[p.path] = a[p.path].replace('FROM ', `# FROM ${p.image}:${PHP}\nFROM `) }))
  // Another image's ref moving along with the pin's.
  assert.ok(problemAfter('charts/nginx', (a, p) => { a[p.path] = a[p.path].replace(TODAY['charts/varnish'], NEXT) }))
  assert.ok(problemAfter('homeops/ruoka-nginx', (a, p) => { a[p.path] = a[p.path].replace('tag: v4.8.1', `tag: ${NEXT}`) }))
  assert.ok(problemAfter('leo_cal/php-fpm', (a, p) => { a[p.path] = a[p.path].replace('3.24.3-0.12.6-full', '3.24.4-0.12.6-full') }))
})

test('the gate refuses another repository, a missing or malformed digest, and disagreeing uses', () => {
  for (const p of PINS) {
    assert.ok(problemAfter(p.id, (a) => { a[p.path] = a[p.path].replaceAll(p.image, `evil.example/${p.image}`) }), `${p.id}: repository`)
    for (const ref of ['9.9-next', NEXT.slice(0, -1), `${NEXT}0`, NEXT.replace('sha256', 'sha512'), '9.9@next']) {
      assert.ok(problemAfter(p.id, (a) => { a[p.path] = a[p.path].replaceAll(NEXT, ref) }), `${p.id}: ${ref}`)
    }
  }
  assert.match(problemAfter('lab-images/nginx-brotli', (a, p) => { a[p.path] = a[p.path].replace(NEXT, TODAY[p.id]) })!, /disagree/)
})

test('the gate refuses a chart version that is not the next patch', () => {
  for (const v of ['0.13.8', '0.13.7', '0.13.10', '0.14.0', '1.13.9', '0.13.9-rc1', '"0.13.9"']) {
    assert.ok(problemAfter('charts/nginx', (a, p) => { a[p.chart!] = a[p.chart!].replace('0.13.9', v) }), v)
  }
})

test('the gate refuses a pull request that leaves the pin alone', () => {
  for (const p of PINS) {
    const before = filesOf(p)
    assert.ok(pinDiffProblem(p, before, { ...before }, Object.keys(before)), p.id)
  }
  const p = pin('charts/nginx'), before = filesOf(p)
  const bumped = { ...before, [p.chart!]: before[p.chart!].replace('0.13.8', '0.13.9') }
  assert.match(pinDiffProblem(p, before, bumped, Object.keys(before))!, /already/)
})

test('the gate refuses any other set of files', () => {
  const chart = pin('charts/nginx'), both = [chart.path, chart.chart!]
  assert.match(problemAfter('charts/nginx', () => {}, [...both, 'drupal/templates/x.yaml'])!, /changes other files/)
  assert.ok(problemAfter('charts/nginx', () => {}, [chart.path]))
  assert.ok(problemAfter('charts/nginx', () => {}, [chart.path, chart.path]))
  assert.ok(problemAfter('charts/nginx', () => {}, []))
  assert.ok(problemAfter('leo_cal/php-fpm', () => {}, ['./Dockerfile']))
  // Listed as changed, but its new content is missing.
  assert.match(problemAfter('charts/nginx', (a, p) => { delete a[p.chart!] }, both)!, /missing/)
  assert.match(problemAfter('charts/nginx', (a, p) => { delete a[p.path] }, both)!, /missing/)
  // Content that differs although the list doesn't name it.
  assert.ok(problemAfter('leo_cal/php-fpm', (a) => { a['.forgejo/workflows/ci.yaml'] = 'on: push\n' }, ['Dockerfile']))
})

test('the gate answers, never throws, when the files before are unusable', () => {
  const p = pin('charts/nginx'), before = filesOf(p), after = applyPin(p, before, NEXT)
  assert.ok(pinDiffProblem(p, {}, after, Object.keys(before)))
  assert.ok(pinDiffProblem(p, { ...before, [p.path]: '' }, after, Object.keys(before)))
})

test('git-sync gains a digest, and its neighbour keeps its tag', () => {
  const p = pin('homeops/ruoka-git-sync'), before = filesOf(p), next = `v4.8.2@sha256:${'b'.repeat(64)}`
  const after = applyPin(p, before, next)
  assert.equal(after[p.path], before[p.path].replace('tag: v4.8.1', `tag: ${next}`))
  assert.equal(refIn(pin('homeops/ruoka-nginx'), after[p.path]), TODAY['homeops/ruoka-nginx'])
  assert.equal(pinDiffProblem(p, before, after, [p.path]), null)
  assert.ok(pinDiffProblem(p, before, { [p.path]: before[p.path].replace('v4.8.1', 'v4.8.2') }, [p.path]))
})
