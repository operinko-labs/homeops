import { execFileSync } from 'node:child_process'

const KUBECONFIG = '/etc/security-bot/kubeconfig'

/** The tag of an image reference: after the last `:` (past the last `/`), before any `@digest`. */
function tagOf(image: string): string {
  const ref = image.split('@')[0]
  const colon = ref.lastIndexOf(':')
  return colon > ref.lastIndexOf('/') ? ref.slice(colon + 1) : ''
}

/** True when the image tag ends in the whole token `sha-<shortSha>` (`sha-abc1234` or `main-<epoch>-sha-abc1234`). */
function runsSha(image: string | undefined, shortSha: string): boolean {
  const tag = tagOf(image ?? '')
  const token = `sha-${shortSha}`
  return tag === token || tag.endsWith(`-${token}`)
}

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
