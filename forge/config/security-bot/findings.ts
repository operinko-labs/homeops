export interface ImageFinding { site: string; source: 'trivy' | 'nvd'; id: string; component: string; container: string; product: string; image: string; fixed: string | null }

// What an image lane needs polled: without either, "no findings" means nothing.
const SOURCES = ['images', 'runtimes']
// Ids and image references end up in branch names, pull request text and lookups.
const SAFE = /^[A-Za-z0-9._:/@+-]+$/

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`findings JSON: bad ${what}`)
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== ''
const isSafe = (v: unknown): v is string => typeof v === 'string' && SAFE.test(v)

function rows(doc: any, key: string): any[] {
  const list = doc?.[key]
  check(Array.isArray(list) && list.every((r) => typeof r === 'object' && r !== null), key)
  return list
}

/**
 * site-overview's `/api/findings`, narrowed to the image findings on `sites`. `stale` names what can't be trusted to
 * be clean: `<site>/<source>` not polled lately, `<site>/images:<container>` not scanned.
 */
export function parseFindings(json: string, sites: string[], now: Date): { findings: ImageFinding[]; stale: string[] } {
  const doc = JSON.parse(json)
  const stale = new Set<string>()

  const sources = rows(doc, 'sources')
  for (const site of sites) {
    for (const name of SOURCES) {
      const s = sources.find((r) => r.site === site && r.source === name)
      if (!s || s.last_success === null) {
        stale.add(`${site}/${name}`)
        continue
      }
      const last = Date.parse(s.last_success)
      check(!Number.isNaN(last) && typeof s.interval === 'number', `source ${site}/${name}`)
      if (now.getTime() - last > (2 * s.interval + 3600) * 1000) stale.add(`${site}/${name}`)
    }
  }

  for (const u of rows(doc, 'unscanned')) {
    check(isText(u.site) && isText(u.container), 'unscanned entry')
    if (sites.includes(u.site)) stale.add(`${u.site}/images:${u.container}`)
  }

  const findings: ImageFinding[] = []
  for (const f of rows(doc, 'findings')) {
    check(isText(f.site) && isText(f.source), 'finding')
    const { site, source, id, component, image, fixed } = f
    if (!sites.includes(site) || (source !== 'trivy' && source !== 'nvd')) continue
    if (image === null) {
      stale.add(`${site}/images`)
      continue
    }
    check(isSafe(id), `id on ${site}`)
    check(isSafe(image), `image of ${id}`)
    const colon = isText(component) ? component.indexOf(':') : -1
    check(colon > 0 && colon < component.length - 1, `component of ${id}`)
    check(fixed === null || typeof fixed === 'string', `fixed version of ${id}`)
    findings.push({ site, source, id, component, container: component.slice(0, colon), product: component.slice(colon + 1), image, fixed })
  }

  return { findings, stale: [...stale] }
}

export const imageKeyOf = (f: ImageFinding): string => `${f.site}|${f.container}|${f.product}|${f.id}`
