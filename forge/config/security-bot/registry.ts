// Which images exist upstream, and which of their tags a pin may move to. Everything is read anonymously: none of the
// bot's credentials goes to a registry.

const DATED = /^(.+)-(\d{12})$/
const VERSION = /^(v?)(\d+(?:\.\d+)+)(-.*)?$/
const DIGEST = /^sha256:[a-f0-9]{64}$/
// Docker Hub's official php has some 17 000 tags.
const PAGE = 1000
const MAX_PAGES = 100
// The list types first: a pin names the multi-platform digest.
const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

/** `style` is what may not change between tags: a leading `v` and the variant. */
function version(tag: string): { style: string; parts: number[] } | null {
  const m = VERSION.exec(tag)
  return m ? { style: `${m[1]}|${m[3] ?? ''}`, parts: m[2]!.split('.').map(Number) } : null
}

const compare = (a: number[], b: number[]): number => {
  const i = a.findIndex((n, at) => n !== b[at])
  return i < 0 ? 0 : a[i]! - b[i]!
}

// Tags written like `current`: same style and same number of parts.
function siblings(current: string, tags: string[]) {
  const cur = version(current)
  if (!cur) return null
  const others = tags.flatMap(tag => {
    const v = version(tag)
    return v && v.style === cur.style && v.parts.length === cur.parts.length ? [{ tag, parts: v.parts }] : []
  })
  return { cur, others }
}

/**
 * The newest tag a pin on `current` may move to: a later build of a dated tag, or a later patch in the same minor
 * branch. `current` itself when there is none, and for floating tags, where only the digest can move.
 */
export function candidateTag(current: string, tags: string[]): string {
  const dated = DATED.exec(current)
  if (dated) {
    let best = { tag: current, date: Number(dated[2]) }
    for (const tag of tags) {
      const m = DATED.exec(tag)
      if (m && m[1] === dated[1] && Number(m[2]) > best.date) best = { tag, date: Number(m[2]) }
    }
    return best.tag
  }
  const s = siblings(current, tags)
  if (!s || s.cur.parts.length < 3) return current
  let best = { tag: current, parts: s.cur.parts }
  for (const o of s.others) {
    if (compare(o.parts.slice(0, 2), s.cur.parts.slice(0, 2)) === 0 && compare(o.parts, best.parts) > 0) best = o
  }
  return best.tag
}

/** The highest tag of a later major or minor than `current`, which the bot reports and never takes by itself. */
export function newerBranch(current: string, tags: string[]): string | null {
  const s = DATED.test(current) ? null : siblings(current, tags)
  if (!s) return null
  const later = s.others.filter(o => compare(o.parts.slice(0, 2), s.cur.parts.slice(0, 2)) > 0)
  return later.sort((a, b) => compare(b.parts, a.parts))[0]?.tag ?? null
}

// `php` and `wodby/vinyl` are Docker Hub's: a first segment is a host only if it looks like one.
function locate(image: string): { host: string; repo: string } {
  const [first = '', ...rest] = image.split('/')
  const named = rest.length > 0 && (/[.:]/.test(first) || first === 'localhost')
  const host = named && first !== 'docker.io' ? first : 'registry-1.docker.io'
  const repo = named ? rest.join('/') : image
  return { host, repo: host === 'registry-1.docker.io' && !repo.includes('/') ? `library/${repo}` : repo }
}

/** A client for the registry HTTP API. A failure names the image and status only, never what the registry sent. */
export function registry(fetchImpl: typeof fetch = fetch) {
  // Requests for one image, getting a token the first time the registry asks for one.
  function client(image: string) {
    const { host, repo } = locate(image)
    const base = `https://${host}/v2/${repo}`
    const fail = (why: string) => new Error(`registry ${image}: ${why}`)
    let token: string | undefined

    async function anonymousToken(challenge: string): Promise<string | undefined> {
      const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]))
      if (!challenge.startsWith('Bearer ') || !params.realm?.startsWith('https://')) return undefined
      const url = new URL(params.realm)
      if (params.service) url.searchParams.set('service', params.service)
      url.searchParams.set('scope', params.scope ?? `repository:${repo}:pull`)
      const res = await fetchImpl(url.href, { signal: AbortSignal.timeout(60_000) })
      if (!res.ok) throw fail(`HTTP ${res.status}`)
      const body = (await res.json()) as { token?: string; access_token?: string }
      return body.token ?? body.access_token
    }

    async function request(url: string, method = 'GET', accept = 'application/json'): Promise<Response> {
      const send = () => {
        const headers: Record<string, string> = { Accept: accept }
        // A next page may be on the host a redirect led to, which the token is not for.
        if (token && new URL(url).host === host) headers.Authorization = `Bearer ${token}`
        return fetchImpl(url, { method, headers, signal: AbortSignal.timeout(60_000) })
      }
      let res = await send()
      if (res.status === 401 && !token) {
        token = await anonymousToken(res.headers.get('www-authenticate') ?? '')
        if (token) res = await send()
      }
      if (res.url.startsWith('http:')) throw fail('redirected to plain http')
      if (!res.ok) throw fail(`HTTP ${res.status}`)
      return res
    }

    return { base, fail, request }
  }

  return {
    async tags(image: string): Promise<string[]> {
      const { base, fail, request } = client(image)
      const out: string[] = []
      let url = `${base}/tags/list?n=${PAGE}`
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await request(url)
        const body = (await res.json()) as { tags?: string[] | null }
        out.push(...(body.tags ?? []))
        const link = /<([^>]*)>\s*;\s*rel="?next/.exec(res.headers.get('link') ?? '')
        if (!link) return out
        const from = new URL(res.url || url)
        const next = new URL(link[1]!, from)
        if (next.origin !== from.origin) throw fail('next page is elsewhere')
        url = next.href
      }
      throw fail(`more than ${MAX_PAGES} pages of tags`)
    },
    async digest(image: string, tag: string): Promise<string> {
      const { base, fail, request } = client(image)
      const res = await request(`${base}/manifests/${tag}`, 'HEAD', MANIFESTS)
      const digest = res.headers.get('docker-content-digest')
      if (!digest || !DIGEST.test(digest)) throw fail(`no digest in HTTP ${res.status}`)
      return digest
    },
  }
}
