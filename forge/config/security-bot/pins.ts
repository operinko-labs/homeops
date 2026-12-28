import type { ImageFinding } from './findings.ts'
import { OWNER, SITES } from './sites.ts'

export interface Pin {
  id: string // names the pin in branches and summaries: 'charts/nginx'
  repo: string
  path: string
  image: string // repository, no tag
  form: 'from' | 'values' | 'helmrelease'
  chart?: string // Chart.yaml whose patch version moves too
  serves: { site: string; container: string }[] // site-overview's names
  builtBy?: string // the lab-images pin this image is built from
  workflow?: string // for lab-images pins: the workflow that rebuilds it
}

export const HARBOR = `harbor.vaderrp.com/${OWNER}`
// site-overview names each Drupal site after its repo.
const DRUPAL_SITES = SITES.map((s) => s.repo)

const sitePin = (site: string): Pin => ({
  id: `${site}/php-fpm`, repo: `${OWNER}/${site}`, path: 'Dockerfile', image: `${HARBOR}/drupal-php-fpm`, form: 'from',
  serves: [{ site, container: 'php-fpm' }], builtBy: 'lab-images/drupal-php-fpm',
})
const chartPin = (container: string, image: string, builtBy?: string): Pin => ({
  id: `charts/${container}`, repo: `${OWNER}/charts`, path: 'drupal/values.yaml', image, form: 'values', chart: 'drupal/Chart.yaml',
  serves: [...DRUPAL_SITES, 'charts'].map((site) => ({ site, container })), ...(builtBy && { builtBy }),
})
const ruokaPin = (name: string, container: string, image: string, builtBy?: string): Pin => ({
  id: `homeops/ruoka-${name}`, repo: `${OWNER}/homeops`, path: 'kubernetes/apps/ruoka/ruoka/app/helmrelease.yaml', image, form: 'helmrelease',
  serves: [{ site: 'ruoka-admin', container }], ...(builtBy && { builtBy }),
})
const labPin = (name: string, variant: string, image: string): Pin => ({
  id: `lab-images/${name}`, repo: `${OWNER}/lab-images`, path: `${name}/${variant}/Dockerfile`, image, form: 'from',
  serves: [{ site: 'lab-images', container: name }], workflow: `${name}.yml`,
})

export const PINS: Pin[] = [
  ...DRUPAL_SITES.map(sitePin),
  chartPin('nginx', `${HARBOR}/nginx-brotli`, 'lab-images/nginx-brotli'),
  chartPin('dragonfly', `${HARBOR}/dragonfly`, 'lab-images/dragonfly'),
  chartPin('varnish', 'wodby/vinyl'),
  ruokaPin('nginx', 'app', `${HARBOR}/nginx-unprivileged`, 'lab-images/nginx-unprivileged'),
  ruokaPin('git-sync', 'git-sync', 'registry.k8s.io/git-sync/git-sync'),
  labPin('dragonfly', 'ubuntu', 'ghcr.io/dragonflydb/dragonfly'),
  labPin('drupal-php-fpm', '8.5-fpm-alpine', 'php'),
  labPin('nginx-brotli', 'alpine', 'docker.io/library/nginx'),
  labPin('nginx-unprivileged', '1.31-alpine', 'docker.io/nginxinc/nginx-unprivileged'),
]

export function pinFor(f: ImageFinding): Pin | null {
  return PINS.find((p) => p.serves.some((s) => s.site === f.site && s.container === f.container)) ?? null
}

const TAG = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}'
const DIGEST = '@sha256:[0-9a-f]{64}'
const FULL_REF = new RegExp(`^${TAG}${DIGEST}$`)

interface Use { line: number; start: number; ref: string }

/**
 * Where `text` pins the image. Lines split on \n alone, so a CR stays in its line and fails the match. A line that uses
 * the image in any other form throws: rewriting the rest would leave that use behind.
 */
function usesOf(pin: Pin, lines: string[]): Use[] {
  const image = pin.image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const mention = new RegExp(`(?:^|[\\s='"])${image}(?:[:@\\s'"]|$)`)
  const ref = `(?<ref>${TAG}(?:${DIGEST})?)`
  const exact = {
    from: new RegExp(`^FROM ${image}:${ref}(?: AS [A-Za-z0-9_.-]+)?$`, 'd'),
    values: new RegExp(`^ +image: ${image}:${ref}$`, 'd'),
    helmrelease: new RegExp(`^(?<indent> +)repository: ${image}$`),
  }[pin.form]

  const uses: Use[] = []
  lines.forEach((text, i) => {
    if (/^\s*#/.test(text) || !mention.test(text)) return
    // A short name like `php` is also a word in a Dockerfile's commands.
    if (pin.form === 'from' && !/^\s*FROM\s|--from=/i.test(text)) return
    let line = i
    let m = exact.exec(text)
    if (m && pin.form === 'helmrelease') {
      line = i + 1
      m = new RegExp(`^${m.groups!.indent}tag: ${ref}$`, 'd').exec(lines[line] ?? '')
    }
    if (!m) throw new Error(`${pin.id}: line ${i + 1} of ${pin.path} uses the image in a form the bot can't change`)
    uses.push({ line, start: m.indices!.groups!.ref[0], ref: m.groups!.ref })
  })
  if (!uses.length) throw new Error(`${pin.id}: ${pin.path} doesn't pin the image`)
  if (uses.some((u) => u.ref !== uses[0].ref)) throw new Error(`${pin.id}: the uses in ${pin.path} disagree`)
  return uses
}

/** The pinned `tag@sha256:…`, or a bare tag where the file has no digest yet. Throws unless all uses agree. */
export function refIn(pin: Pin, text: string): string {
  return usesOf(pin, text.split('\n'))[0].ref
}

function nextPatch(pin: Pin, text: string): string {
  const lines = text.split('\n')
  const at = lines.flatMap((l, i) => (/^version:/.test(l) ? [i] : []))
  const m = at.length === 1 ? /^version: (\d+\.\d+)\.(\d+)$/.exec(lines[at[0]]) : null
  if (!m) throw new Error(`${pin.id}: can't read the version in ${pin.chart}`)
  lines[at[0]] = `version: ${m[1]}.${Number(m[2]) + 1}`
  return lines.join('\n')
}

/** The files a pull request for the pin changes, all of them. */
export const pathsOf = (pin: Pin): string[] => (pin.chart ? [pin.path, pin.chart] : [pin.path])

/** `files` with the pin at `next` and, for a chart, the next patch version. */
export function applyPin(pin: Pin, files: Record<string, string>, next: string): Record<string, string> {
  if (!FULL_REF.test(next)) throw new Error(`${pin.id}: the new ref is not a tag and digest`)
  for (const path of pathsOf(pin)) if (typeof files[path] !== 'string') throw new Error(`${pin.id}: ${path} is missing`)
  const lines = files[pin.path].split('\n')
  for (const { line, start, ref } of usesOf(pin, lines)) {
    if (ref === next) throw new Error(`${pin.id}: ${pin.path} already has the new ref`)
    lines[line] = lines[line].slice(0, start) + next + lines[line].slice(start + ref.length)
  }
  const out = { ...files, [pin.path]: lines.join('\n') }
  if (pin.chart) out[pin.chart] = nextPatch(pin, files[pin.chart])
  return out
}

/**
 * Why a pull request is more, or less, than this pin moving to another ref; null when it's exactly that. `before` is the
 * merge base, `after` the head, `changed` every path the pull request touches. The new ref read from `after` is the only
 * thing taken from it: the rest must equal what applyPin makes of `before`. Whether that ref is the one the bot chose
 * is the caller's check.
 */
export function pinDiffProblem(pin: Pin, before: Record<string, string>, after: Record<string, string>, changed: string[]): string | null {
  const paths = pathsOf(pin)
  if (changed.some((p) => !paths.includes(p))) return `${pin.id}: the pull request changes other files than ${paths.join(' and ')}`
  for (const path of paths) {
    if (!changed.includes(path)) return `${pin.id}: the pull request doesn't change ${path}`
    if (typeof after[path] !== 'string') return `${pin.id}: ${path} is missing after the change`
  }
  let want: Record<string, string>
  try {
    want = applyPin(pin, before, refIn(pin, after[pin.path]))
  } catch (e) {
    return (e as Error).message
  }
  for (const path of new Set([...Object.keys(want), ...Object.keys(after)])) {
    if (after[path] !== want[path]) return `${pin.id}: ${paths.includes(path) ? path : 'another file'} has changes beyond the pin`
  }
  return null
}
