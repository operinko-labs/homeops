import { execFileSync } from 'node:child_process'

const KUBECONFIG = '/etc/security-bot/kubeconfig'

/** The tag of an image reference: after the last `:` (past the last `/`), before any `@digest`. */
export function tagOf(image: string): string {
  const ref = image.split('@')[0]
  const colon = ref.lastIndexOf(':')
  return colon > ref.lastIndexOf('/') ? ref.slice(colon + 1) : ''
}

/**
 * True when the image tag ends in the whole token `sha-<shortSha>` (`sha-abc1234` or `main-<epoch>-sha-abc1234`),
 * or that and the digits a started rebuild adds.
 */
function runsSha(image: string | undefined, shortSha: string): boolean {
  return new RegExp(`(^|-)sha-${shortSha}(-\\d+)?$`).test(tagOf(image ?? ''))
}

// A pod spec may spell Docker Hub out or leave it off.
export const repositoryOf = (image: string): string => {
  const ref = image.split('@')[0]
  const tag = tagOf(ref)
  return (tag ? ref.slice(0, -tag.length - 1) : ref).replace(/^(?:(?:index\.)?docker\.io\/)?(?:library\/)?/, '')
}

// Everything after the repository: `tag`, `tag@sha256:…` or `@sha256:…`.
const refOf = (image: string): string => {
  const at = image.indexOf('@')
  const tag = tagOf(image)
  return tag + (at < 0 ? '' : image.slice(at))
}

const finished = (p: any): boolean => Boolean(p.metadata?.deletionTimestamp) || p.status?.phase === 'Succeeded' || p.status?.phase === 'Failed'
const imagesOf = (p: any): string[] => [...(p.spec?.initContainers ?? []), ...(p.spec?.containers ?? [])].map((c: any) => c.image)

/** Does any live pod among these use the image, at whatever tag? */
export const runsImage = (pods: any[], image: string): boolean =>
  pods.some((p) => !finished(p) && imagesOf(p).some((i) => repositoryOf(i) === repositoryOf(image)))

/**
 * Has the new `ref` (`tag@sha256:…`, or a bare tag) of the image reached the pods of one namespace? Judged on the pod
 * specs: a container's status names the image by its id. Finished and terminating pods are leftovers. `failed` wins:
 * a pod on the new ref with a crash-looping container or a failed `drupal-init`. `done` needs no pod left on another
 * ref, and every pod on the new one Ready, at least one of them. A Job's pod doesn't have to be, and doesn't count.
 * With `ref` null every ref counts as the new one.
 */
export function imageRolloutOf(pods: any[], image: string, ref: string | null): 'done' | 'pending' | 'failed' {
  const repository = repositoryOf(image)
  let ready = 0, unready = 0, old = false
  for (const p of pods) {
    if (finished(p)) continue
    const refs = imagesOf(p).filter((i) => repositoryOf(i) === repository).map(refOf)
    if (!refs.length) continue
    if (ref !== null && refs.some((r) => r !== ref)) {
      old = true
      continue
    }
    const init: any[] = p.status?.initContainerStatuses ?? []
    const exit = init.find((s) => s.name === 'drupal-init')?.state?.terminated?.exitCode
    const looping = [...init, ...(p.status?.containerStatuses ?? [])].some((s: any) => s.state?.waiting?.reason === 'CrashLoopBackOff')
    if (looping || (exit !== undefined && exit !== 0)) return 'failed'
    if (p.metadata?.ownerReferences?.some((o: any) => o.kind === 'Job')) continue
    if (p.status?.conditions?.some((c: any) => c.type === 'Ready' && c.status === 'True')) ready++
    else unready++
  }
  return ready && !unready && !old ? 'done' : 'pending'
}

/** Is every live pod with the image well, on whichever ref it runs? */
export const healthyOn = (pods: any[], image: string): boolean => imageRolloutOf(pods, image, null) === 'done'

const phpFpmImage = (containers: any[] | undefined) => containers?.find((c) => c.name === 'php-fpm')?.image

/**
 * Has the merged fix reached the site? `failed` wins over `pending`: a pod on the new image whose `drupal-init`
 * exited non-zero or is in CrashLoopBackOff. Pods on other images are ignored. `done` also needs the Deployment
 * rolled out completely and a new-image pod whose `drupal-init` exited 0.
 */
export function rolloutStateOf(deploy: any, pods: any[], shortSha: string): 'done' | 'pending' | 'failed' {
  if (!/^[0-9a-f]{7}$/.test(shortSha)) throw new Error('shortSha must be 7 lowercase hex characters')
  const newPods = pods.filter((p) => runsSha(phpFpmImage(p.spec?.containers), shortSha))
  const initOf = (p: any) => p.status?.initContainerStatuses?.find((s: any) => s.name === 'drupal-init')
  const failed = newPods.some((p) => {
    const st = initOf(p)?.state
    return (st?.terminated && st.terminated.exitCode !== 0) || st?.waiting?.reason === 'CrashLoopBackOff'
  })
  if (failed) return 'failed'

  const s = deploy?.status ?? {}
  const replicas = s.replicas ?? 0
  const rolledOut = runsSha(phpFpmImage(deploy?.spec?.template?.spec?.containers), shortSha)
    && (s.observedGeneration ?? 0) >= (deploy?.metadata?.generation ?? 0)
    && replicas > 0 && (s.updatedReplicas ?? 0) === replicas && (s.availableReplicas ?? 0) === replicas
  const initDone = newPods.some((p) => initOf(p)?.state?.terminated?.exitCode === 0)
  return rolledOut && initDone ? 'done' : 'pending'
}

/** The php-fpm image a site's Deployment names now. */
export function siteImageOf(deploy: any): string {
  const image = phpFpmImage(deploy?.spec?.template?.spec?.containers)
  if (!image) throw new Error('the Deployment has no php-fpm container')
  return image
}

export function kubectlArgs(args: string[]): string[] {
  return ['--kubeconfig', KUBECONFIG, ...args, '-o', 'json']
}

function kubectl(args: string[]): string {
  return execFileSync('kubectl', args, { timeout: 30_000, maxBuffer: 10 * 1024 * 1024, encoding: 'utf8' })
}

/** Runs kubectl (no shell) and parses its JSON output. */
export function kubectlJson(args: string[]): any {
  return JSON.parse(kubectl(kubectlArgs(args)))
}

/** `kubectl get --raw <path>`: the response body as is, for the API server's service proxy. */
export function kubectlRaw(path: string): string {
  return kubectl(['--kubeconfig', KUBECONFIG, 'get', '--raw', path])
}
