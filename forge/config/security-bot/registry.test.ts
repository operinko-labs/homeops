import { test } from 'node:test'
import assert from 'node:assert/strict'
import { candidateTag, newerBranch, registry } from './registry.ts'

const rows: [current: string, others: string[], candidate: string, newer: string | null][] = [
  ['alpine-202612070903', ['alpine-202612280300', 'latest', 'ubuntu-202612280300'], 'alpine-202612280300', null],
  ['8.5.13-fpm-alpine', ['8.5.14-fpm-alpine', '8.6.0-fpm-alpine', '8.5.15RC1-fpm-alpine'], '8.5.14-fpm-alpine', '8.6.0-fpm-alpine'],
  ['v2.2.1', ['v2.2.3', 'v2.3.0'], 'v2.2.3', 'v2.3.0'],
  ['9.1', ['9.2'], '9.1', '9.2'],
  ['alpine', ['alpine3.24'], 'alpine', null],
]

for (const [current, others, candidate, newer] of rows) {
  test(`${current}: candidate ${candidate}, newer branch ${newer}`, () => {
    const tags = [current, ...others]
    assert.equal(candidateTag(current, tags), candidate)
    assert.equal(newerBranch(current, tags), newer)
  })
}

test('a dated tag takes the latest later date with the same prefix, never an earlier one', () => {
  const current = '8.5-fpm-alpine-202612281404'
  const tags = ['8.5-fpm-alpine-202612290300', '8.5-fpm-alpine-202701010300', '8.5-fpm-alpine-202612300300', '8.6-fpm-alpine-202702010300', 'fpm-alpine-202703010300']
  assert.equal(candidateTag(current, tags), '8.5-fpm-alpine-202701010300')
  assert.equal(newerBranch(current, tags), null)
  assert.equal(candidateTag(current, ['8.5-fpm-alpine-202612070903']), current)
})

test('versions compare as numbers', () => {
  assert.equal(candidateTag('8.5.9', ['8.5.10', '8.5.2']), '8.5.10')
  assert.equal(candidateTag('8.5.10', ['8.5.9']), '8.5.10')
  assert.equal(newerBranch('1.9-alpine', ['1.10-alpine', '1.8-alpine']), '1.10-alpine')
  assert.equal(newerBranch('v4.8.1', ['v4.10.0', 'v4.9.3', 'v5.0.0', 'v4.8.2']), 'v5.0.0')
})

test('a part with a leading zero or eight digits is a date or a build, not a version', () => {
  assert.equal(candidateTag('8.5.13', ['8.5.20260101', '8.5.014']), '8.5.13')
  assert.equal(candidateTag('8.5.13-fpm-alpine', ['8.5.014-fpm-alpine']), '8.5.13-fpm-alpine')
  assert.equal(candidateTag('8.5.13', ['8.5.1234567']), '8.5.1234567')
  assert.equal(newerBranch('8.5.13', ['8.06.0', '20260101.0.0', '9.00.1']), null)
  assert.equal(newerBranch('8.5.13', ['10.0.0']), '10.0.0')
})

test('another variant, another prefix style or another precision is not allowed', () => {
  const tags = ['8.5.14-fpm-alpine3.24', '8.5.14-fpm', 'v8.5.14-fpm-alpine', '8.6-fpm-alpine', '9-fpm-alpine', '8.6.0']
  assert.equal(candidateTag('8.5.13-fpm-alpine', tags), '8.5.13-fpm-alpine')
  assert.equal(newerBranch('8.5.13-fpm-alpine', tags), null)
})

type Call = { url: string; method: string; headers: Record<string, string>; redirect?: string }
const DIGEST = 'sha256:' + 'b'.repeat(64)

function fake(reply: (url: URL, call: Call) => Response) {
  const calls: Call[] = []
  const fn = (async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, redirect: init.redirect }
    calls.push(call)
    return reply(new URL(url), call)
  }) as typeof fetch
  return { fn, calls }
}

const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { headers })
const challenge = (realm: string, scope = 'repository:library/php:pull') =>
  new Response('', { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="registry.docker.io",scope="${scope}"` } })

test('gets an anonymous token when challenged, and follows Link pages with it', async () => {
  const f = fake((url, call) => {
    if (url.host === 'auth.docker.io') return json({ token: 'anon' })
    if (!call.headers.Authorization) return challenge('https://auth.docker.io/token')
    if (url.searchParams.has('last')) return json({ tags: ['b'] })
    return json({ tags: ['a'] }, { link: '</v2/library/php/tags/list?last=a&n=1000>; rel="next"' })
  })
  assert.deepEqual(await registry(f.fn).tags('php'), ['a', 'b'])
  assert.deepEqual(f.calls.map(c => [c.url, c.headers.Authorization]), [
    ['https://registry-1.docker.io/v2/library/php/tags/list?n=1000', undefined],
    ['https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fphp%3Apull', undefined],
    ['https://registry-1.docker.io/v2/library/php/tags/list?n=1000', 'Bearer anon'],
    ['https://registry-1.docker.io/v2/library/php/tags/list?last=a&n=1000', 'Bearer anon'],
  ])
})

test('resolves image names to their registry and repository', async () => {
  for (const [image, base] of [
    ['php', 'https://registry-1.docker.io/v2/library/php'],
    ['wodby/vinyl', 'https://registry-1.docker.io/v2/wodby/vinyl'],
    ['docker.io/nginxinc/nginx-unprivileged', 'https://registry-1.docker.io/v2/nginxinc/nginx-unprivileged'],
    ['docker.io/php', 'https://registry-1.docker.io/v2/library/php'],
    ['harbor.vaderrp.com/operinko-labs/nginx-brotli', 'https://harbor.vaderrp.com/v2/operinko-labs/nginx-brotli'],
    ['ghcr.io/stefanprodan/podinfo', 'https://ghcr.io/v2/stefanprodan/podinfo'],
    ['registry.k8s.io/git-sync/git-sync', 'https://registry.k8s.io/v2/git-sync/git-sync'],
  ]) {
    const f = fake(() => json({ tags: [] }))
    await registry(f.fn).tags(image!)
    assert.deepEqual(f.calls.map(c => c.url), [`${base}/tags/list?n=1000`], image)
  }
})

test('digest is the manifest list header of a HEAD request', async () => {
  const f = fake(() => new Response(null, { headers: { 'docker-content-digest': DIGEST } }))
  assert.equal(await registry(f.fn).digest('wodby/vinyl', '9.1'), DIGEST)
  assert.equal(f.calls[0]!.url, 'https://registry-1.docker.io/v2/wodby/vinyl/manifests/9.1')
  assert.equal(f.calls[0]!.method, 'HEAD')
  assert.match(f.calls[0]!.headers.Accept!, /image\.index\.v1\+json.*manifest\.list\.v2\+json/)
})

test('a missing or odd digest throws', async () => {
  for (const headers of [{}, { 'docker-content-digest': 'sha256:short' }] as Record<string, string>[]) {
    const f = fake(() => new Response(null, { headers }))
    await assert.rejects(registry(f.fn).digest('php', '8.5'), { message: 'registry php: no digest in HTTP 200' })
  }
})

test('a refusal names only the image and status', async () => {
  const refused = fake(() => new Response('<secret body>', { status: 404 }))
  await assert.rejects(registry(refused.fn).tags('ghcr.io/o/r'), { message: 'registry ghcr.io/o/r: HTTP 404' })
  await assert.rejects(registry(refused.fn).digest('php', '1'), { message: 'registry php: HTTP 404' })
  const noToken = fake(url => (url.pathname === '/token' ? new Response('no', { status: 403 }) : challenge('https://auth.docker.io/token')))
  await assert.rejects(registry(noToken.fn).tags('php'), { message: 'registry php: HTTP 403' })
})

test('a token realm over plain http is not requested', async () => {
  const f = fake(() => challenge('http://evil.example/token'))
  await assert.rejects(registry(f.fn).tags('php'), { message: 'registry php: HTTP 401' })
  assert.equal(f.calls.length, 1)
})

test('a next page on another host or over plain http is not requested', async () => {
  for (const next of ['https://evil.example/v2/x', 'http://registry-1.docker.io/v2/x', '//evil.example/v2/x']) {
    const f = fake(() => json({ tags: ['a'] }, { link: `<${next}>; rel="next"` }))
    await assert.rejects(registry(f.fn).tags('php'), { message: 'registry php: next page is elsewhere' }, next)
    assert.equal(f.calls.length, 1)
  }
})

const moved = (location: string) => new Response(null, { status: 307, headers: { location } })

test('follows https redirects to other hosts, without the token', async () => {
  const f = fake((url, call) => {
    if (url.host === 'auth.docker.io') return moved('https://tokens.example/t')
    if (url.host === 'tokens.example') return json({ token: 'anon' })
    if (url.host === 'registry.k8s.io') return call.headers.Authorization ? moved('https://mirror.pkg.dev/v2/p/tags/list') : challenge('https://auth.docker.io/token')
    return json({ tags: ['a'] })
  })
  assert.deepEqual(await registry(f.fn).tags('registry.k8s.io/git-sync/git-sync'), ['a'])
  assert.deepEqual([f.calls.at(-1)!.url, f.calls.at(-1)!.headers.Authorization], ['https://mirror.pkg.dev/v2/p/tags/list', undefined])
  assert.ok(f.calls.every(c => c.redirect === 'manual'))
})

test('after a redirect, a next page stays on the host that answered, without the token', async () => {
  const f = fake((url, call) => {
    if (url.host === 'auth.docker.io') return json({ token: 'anon' })
    if (url.host === 'registry.k8s.io') return call.headers.Authorization ? moved('https://mirror.pkg.dev/v2/p/tags/list') : challenge('https://auth.docker.io/token')
    if (url.searchParams.has('last')) return json({ tags: ['b'] })
    return json({ tags: ['a'] }, { link: '</v2/p/tags/list?last=a>; rel="next"' })
  })
  assert.deepEqual(await registry(f.fn).tags('registry.k8s.io/git-sync/git-sync'), ['a', 'b'])
  assert.deepEqual([f.calls.at(-1)!.url, f.calls.at(-1)!.headers.Authorization], ['https://mirror.pkg.dev/v2/p/tags/list?last=a', undefined])
})

test('a redirect to plain http is never requested, for a manifest, a token or a later hop', async () => {
  const cases: [string, (url: URL) => Response][] = [
    ['manifest', () => moved('http://evil.example/x')],
    ['token', url => (url.host === 'auth.docker.io' ? moved('http://evil.example/x') : challenge('https://auth.docker.io/token'))],
    ['chain', url => moved(url.host === 'registry-1.docker.io' ? 'https://mirror.example/x' : 'http://evil.example/x')],
  ]
  for (const [name, reply] of cases) {
    const f = fake(reply)
    await assert.rejects(registry(f.fn).digest('php', '8.5'), { message: 'registry php: redirected to plain http' }, name)
    assert.ok(f.calls.every(c => c.url.startsWith('https://')), name)
  }
})

test('gives up on redirects that never end', async () => {
  const f = fake(() => moved('/again'))
  await assert.rejects(registry(f.fn).tags('php'), { message: 'registry php: too many redirects' })
  assert.equal(f.calls.length, 6)
})

test('an answer that is not the expected JSON does not put its text in the message', async () => {
  const html = () => new Response('<html>secret</html>')
  const unreadable = { message: 'registry php: unreadable answer in HTTP 200' }
  await assert.rejects(registry(fake(html).fn).tags('php'), unreadable)
  await assert.rejects(registry(fake(() => new Response('null')).fn).tags('php'), unreadable)
  await assert.rejects(registry(fake(() => json({ tags: 'a' })).fn).tags('php'), unreadable)
  const token = fake(url => (url.host === 'auth.docker.io' ? html() : challenge('https://auth.docker.io/token')))
  await assert.rejects(registry(token.fn).tags('php'), unreadable)
})

test('a network failure or timeout is named as unreachable', async () => {
  for (const error of [new TypeError('fetch failed'), new DOMException('timed out', 'TimeoutError')]) {
    const f = fake(() => { throw error })
    await assert.rejects(registry(f.fn).tags('php'), { message: 'registry php: unreachable' })
    await assert.rejects(registry(f.fn).digest('php', '8.5'), { message: 'registry php: unreachable' })
  }
  // A connection that drops while the body is read.
  const dropped = fake(() => new Response(new ReadableStream({ start: c => c.error(new TypeError('terminated')) })))
  await assert.rejects(registry(dropped.fn).tags('php'), { message: 'registry php: unreachable' })
})

test('gives up on a list that never ends', async () => {
  const f = fake(() => json({ tags: ['a'] }, { link: '</v2/library/php/tags/list?last=a>; rel="next"' }))
  await assert.rejects(registry(f.fn).tags('php'), { message: 'registry php: more than 100 pages of tags' })
})

test('a URL the registry garbled does not end up in the message', async () => {
  for (const reply of [() => moved('https://[secret'), () => challenge('https://[secret'), () => json({ tags: [] }, { link: '<https://[secret>; rel="next"' })]) {
    await assert.rejects(registry(fake(reply).fn).tags('php'), { message: 'registry php: unreadable answer' })
  }
})
