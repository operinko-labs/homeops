// Which images exist upstream, and which of their tags a pin may move to. Everything is read anonymously: none of the
// bot's credentials goes to a registry.

const DATED = /^(.+)-(\d{12})$/
// A part with a leading zero or eight digits is a date or a build number, not a version.
const PART = '(?:0|[1-9]\\d{0,6})'
const VERSION = new RegExp(`^(v?)(${PART}(?:\\.${PART})+)(-.*)?$`)
const DIGEST = /^sha256:[a-f0-9]{64}$/
// Docker Hub's official php has some 17 000 tags.
const PAGE = 1000
const MAX_PAGES = 100
const REDIRECTS = [301, 302, 303, 307, 308]
const MAX_REDIRECTS = 5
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
 * A pin whose suffix carries a build revision (`-r1`) never moves, because the whole suffix must match.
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

/** A client for the registry HTTP API. A failure names the image and a status or fixed words only. */
export function registry(fetchImpl: typeof fetch = fetch) {
  // Requests for one image, getting a token the first time the registry asks for one.
  function client(image: string) {
    const { host, repo } = locate(image)
    const base = `https://${host}/v2/${repo}`
    const fail = (why: string) => new Error(`registry ${image}: ${why}`)
    let token: string | undefined

    function parseUrl(url: string, from?: string): URL {
      try {
        return new URL(url, from)
      } catch {
        throw fail('unreadable answer')
      }
    }

    // Redirects are followed here, so that a plain http one is refused before it is requested.
    async function send(url: string, method: string, accept: string): Promise<{ res: Response; url: string }> {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const headers: Record<string, string> = { Accept: accept }
        // A redirect or a next page may be on another host, which the token is not for.
        if (token && new URL(url).host === host) headers.Authorization = `Bearer ${token}`
        let res: Response
        try {
          res = await fetchImpl(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(60_000) })
        } catch {
          throw fail('unreachable')
        }
        const location = res.headers.get('location')
        if (!REDIRECTS.includes(res.status) || !location) return { res, url }
        const next = parseUrl(location, url)
        if (next.protocol !== 'https:') throw fail('redirected to plain http')
        url = next.href
      }
      throw fail('too many redirects')
    }

    async function json(res: Response): Promise<Record<string, unknown>> {
      const text = await res.text().catch(() => {
        throw fail('unreachable')
      })
      try {
        const body: unknown = JSON.parse(text)
        if (typeof body === 'object' && body !== null) return body as Record<string, unknown>
      } catch {
        // The parser's message quotes the text.
      }
      throw fail(`unreadable answer in HTTP ${res.status}`)
    }

    async function anonymousToken(challenge: string): Promise<string | undefined> {
      const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]))
      if (!challenge.startsWith('Bearer ') || !params.realm?.startsWith('https://')) return undefined
      const url = parseUrl(params.realm)
      if (params.service) url.searchParams.set('service', params.service)
      url.searchParams.set('scope', params.scope ?? `repository:${repo}:pull`)
      const { res } = await send(url.href, 'GET', 'application/json')
      if (!res.ok) throw fail(`HTTP ${res.status}`)
      const body = await json(res)
      const found = body.token ?? body.access_token
      return typeof found === 'string' ? found : undefined
    }

    async function request(url: string, method = 'GET', accept = 'application/json') {
      let answer = await send(url, method, accept)
      if (answer.res.status === 401 && !token) {
        token = await anonymousToken(answer.res.headers.get('www-authenticate') ?? '')
        if (token) answer = await send(url, method, accept)
      }
      if (!answer.res.ok) throw fail(`HTTP ${answer.res.status}`)
      return answer
    }

    return { base, fail, parseUrl, json, request }
  }

  return {
    async tags(image: string): Promise<string[]> {
      const { base, fail, parseUrl, json, request } = client(image)
      const out: string[] = []
      let url = `${base}/tags/list?n=${PAGE}`
      for (let page = 0; page < MAX_PAGES; page++) {
        const answer = await request(url)
        const { res } = answer
        const tags = (await json(res)).tags ?? []
        if (!Array.isArray(tags)) throw fail(`unreadable answer in HTTP ${res.status}`)
        out.push(...tags.map(String))
        const link = /<([^>]*)>\s*;\s*rel="?next/.exec(res.headers.get('link') ?? '')
        if (!link) return out
        const from = new URL(answer.url)
        const next = parseUrl(link[1]!, answer.url)
        if (next.origin !== from.origin) throw fail('next page is elsewhere')
        url = next.href
      }
      throw fail(`more than ${MAX_PAGES} pages of tags`)
    },
    async digest(image: string, tag: string): Promise<string> {
      const { base, fail, request } = client(image)
      const { res } = await request(`${base}/manifests/${tag}`, 'HEAD', MANIFESTS)
      const digest = res.headers.get('docker-content-digest')
      if (!digest || !DIGEST.test(digest)) throw fail(`no digest in HTTP ${res.status}`)
      return digest
    },
  }
}
