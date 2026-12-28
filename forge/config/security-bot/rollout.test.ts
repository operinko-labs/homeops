import { test } from 'node:test'
import assert from 'node:assert/strict'
import { healthyOn, imageRolloutOf, kubectlArgs, rolloutStateOf, runsImage, siteImageOf } from './rollout.ts'

const IMG = (tag: string) => `harbor.vaderrp.com/operinko-labs/ruoka-admin:${tag}`
const deploy = (tag: string, over: any = {}) => ({
  metadata: { generation: 3 },
  spec: { template: { spec: { containers: [{ name: 'nginx', image: 'nginx:1' }, { name: 'php-fpm', image: IMG(tag) }] } } },
  status: { observedGeneration: 3, replicas: 2, updatedReplicas: 2, availableReplicas: 2, ...over },
})
const pod = (tag: string, state: any) => ({
  spec: { containers: [{ name: 'php-fpm', image: IMG(tag) }] },
  status: { initContainerStatuses: [{ name: 'copy-drupal', state: { terminated: { exitCode: 0 } } }, { name: 'drupal-init', state }] },
})
const ok = { terminated: { exitCode: 0 } }

test('done: new image, rolled out, drupal-init exited 0', () => {
  assert.equal(rolloutStateOf(deploy('sha-abc1234'), [pod('sha-abc1234', ok)], 'abc1234'), 'done')
})
test('main-<epoch>-sha-<short> tags match', () => {
  assert.equal(rolloutStateOf(deploy('main-1765900000-sha-abc1234'), [pod('main-1765900000-sha-abc1234', ok)], 'abc1234'), 'done')
})
test('digest after the tag is ignored', () => {
  assert.equal(rolloutStateOf(deploy('sha-abc1234@sha256:' + 'f'.repeat(64)), [pod('sha-abc1234', ok)], 'abc1234'), 'done')
})
test('pending: older image tag', () => {
  assert.equal(rolloutStateOf(deploy('sha-1111111'), [pod('sha-1111111', ok)], 'abc1234'), 'pending')
})
test('pending: not fully rolled out, stale generation, zero replicas, missing counts', () => {
  const pods = [pod('sha-abc1234', ok)]
  assert.equal(rolloutStateOf(deploy('sha-abc1234', { updatedReplicas: 1 }), pods, 'abc1234'), 'pending')
  assert.equal(rolloutStateOf(deploy('sha-abc1234', { availableReplicas: 1 }), pods, 'abc1234'), 'pending')
  assert.equal(rolloutStateOf(deploy('sha-abc1234', { observedGeneration: 2 }), pods, 'abc1234'), 'pending')
  assert.equal(rolloutStateOf(deploy('sha-abc1234', { replicas: 0, updatedReplicas: 0, availableReplicas: 0 }), pods, 'abc1234'), 'pending')
  assert.equal(rolloutStateOf(deploy('sha-abc1234', { updatedReplicas: undefined }), pods, 'abc1234'), 'pending')
})
test('pending: no new pod has finished drupal-init yet', () => {
  assert.equal(rolloutStateOf(deploy('sha-abc1234'), [pod('sha-abc1234', { running: {} })], 'abc1234'), 'pending')
})
test('failed: drupal-init exit 1', () => {
  assert.equal(rolloutStateOf(deploy('sha-abc1234'), [pod('sha-abc1234', { terminated: { exitCode: 1 } })], 'abc1234'), 'failed')
})
test('failed: drupal-init in CrashLoopBackOff, and failed wins over pending', () => {
  const d = deploy('sha-abc1234', { updatedReplicas: 1 })
  assert.equal(rolloutStateOf(d, [pod('sha-abc1234', { waiting: { reason: 'CrashLoopBackOff' } })], 'abc1234'), 'failed')
})
test('pods on other images are ignored', () => {
  const pods = [pod('sha-1111111', { terminated: { exitCode: 1 } }), pod('sha-abc1234', ok)]
  assert.equal(rolloutStateOf(deploy('sha-abc1234'), pods, 'abc1234'), 'done')
})
test('the sha must be a whole token at the tag end, in the tag only', () => {
  assert.equal(rolloutStateOf(deploy('sha-abc12345'), [pod('sha-abc12345', ok)], 'abc1234'), 'pending')
  assert.equal(rolloutStateOf(deploy('xsha-abc1234'), [pod('xsha-abc1234', ok)], 'abc1234'), 'pending')
  assert.equal(rolloutStateOf(deploy('sha-abc1234-dirty'), [pod('sha-abc1234-dirty', ok)], 'abc1234'), 'pending')
  const d = deploy('latest'); d.spec.template.spec.containers[1].image = 'host/sha-abc1234/app:latest'
  assert.equal(rolloutStateOf(d, [], 'abc1234'), 'pending')
})
test('an invalid shortSha throws', () => {
  for (const s of ['ABC1234', 'abc123', 'abc12345', 'abc123g', '']) assert.throws(() => rolloutStateOf(deploy('x'), [], s))
})
test('kubectlArgs puts the kubeconfig first and -o json last', () => {
  assert.deepEqual(kubectlArgs(['get', 'deploy', 'x', '-n', 'ruoka']), ['--kubeconfig', '/etc/security-bot/kubeconfig', 'get', 'deploy', 'x', '-n', 'ruoka', '-o', 'json'])
})

test('a rebuild tag adds digits after the sha', () => {
  for (const tag of ['sha-abc1234-1798470571', 'main-1765900000-sha-abc1234-7']) {
    assert.equal(rolloutStateOf(deploy(tag), [pod(tag, ok)], 'abc1234'), 'done', tag)
  }
})

const D = (c: string) => '@sha256:' + c.repeat(64)
const NGINX = 'harbor.vaderrp.com/operinko-labs/nginx-brotli'
const OLD = `alpine-202612070300${D('a')}`
const NEW = `alpine-202612280300${D('b')}`
const running = { running: {} }
const crash = { waiting: { reason: 'CrashLoopBackOff' } }
const status = (name: string, state: any) => ({ name, state, image: `sha256:${'c'.repeat(64)}` })
const workload = (image: string, o: { ready?: boolean; phase?: string; state?: any; init?: any; terminating?: boolean } = {}) => ({
  metadata: o.terminating ? { deletionTimestamp: '2026-12-28T00:00:00Z' } : {},
  spec: { initContainers: [{ name: 'drupal-init', image: 'site:sha-abc1234' }], containers: [{ name: 'php-fpm', image: 'site:sha-abc1234' }, { name: 'nginx', image }] },
  status: {
    phase: o.phase ?? 'Running',
    conditions: [{ type: 'Ready', status: o.ready === false ? 'False' : 'True' }],
    initContainerStatuses: [status('drupal-init', o.init ?? ok)],
    containerStatuses: [status('php-fpm', running), status('nginx', o.state ?? running)],
  },
})
const of = (...pods: any[]) => imageRolloutOf(pods, NGINX, NEW)
const nu = `${NGINX}:${NEW}`
const old = `${NGINX}:${OLD}`

test('image done: a Ready pod on the new ref and none on another', () => {
  assert.equal(of(workload(nu)), 'done')
})
test('image pending: no pod, another image only, not Ready, or another ref still live', () => {
  assert.equal(of(), 'pending')
  assert.equal(of(workload('harbor.vaderrp.com/operinko-labs/dragonfly:x')), 'pending')
  assert.equal(of(workload(nu, { ready: false, phase: 'Pending' })), 'pending')
  assert.equal(of(workload(nu), workload(old)), 'pending')
  assert.equal(of(workload(nu), workload(old, { ready: false, phase: 'Pending' })), 'pending')
})
test('image ref matches whole: the tag or the digest alone is not enough', () => {
  assert.equal(of(workload(`${NGINX}:alpine-202612280300${D('a')}`)), 'pending')
  assert.equal(of(workload(`${NGINX}:alpine-202612280300`)), 'pending')
  assert.equal(of(workload(`${NGINX}:alpine-other${D('b')}`)), 'pending')
  assert.equal(of(workload(`harbor.vaderrp.com/operinko-labs/nginx-brotli-extra:${NEW}`)), 'pending')
})
test('image pending while any other pod on the new ref is not Ready yet', () => {
  assert.equal(of(workload(nu), workload(nu, { ready: false, phase: 'Pending' })), 'pending')
  assert.equal(of(workload(nu), workload(nu, { ready: false })), 'pending')
})
test('a Job pod on the new ref need not be Ready, and alone does not make it done', () => {
  const job: any = workload(nu, { ready: false })
  job.metadata.ownerReferences = [{ kind: 'Job' }]
  assert.equal(of(workload(nu), job), 'done')
  assert.equal(of(job), 'pending')
  job.status.conditions[0].status = 'True'
  assert.equal(of(job), 'pending')
})
test('the docker.io prefix does not matter, on either side', () => {
  const ref = `9.1${D('b')}`
  assert.equal(imageRolloutOf([workload(`wodby/vinyl:${ref}`)], 'docker.io/wodby/vinyl', ref), 'done')
  assert.equal(imageRolloutOf([workload(`docker.io/library/nginx:${ref}`)], 'nginx', ref), 'done')
  assert.equal(imageRolloutOf([workload(`registry.k8s.io/git-sync/git-sync:v4.8.1`)], 'registry.k8s.io/git-sync/git-sync', 'v4.8.1'), 'done')
})
test('finished and terminating pods are ignored', () => {
  const cron = (phase: string) => workload(old, { phase, ready: false, state: { terminated: { exitCode: 0 } } })
  assert.equal(of(workload(nu), cron('Succeeded'), cron('Failed'), workload(old, { terminating: true })), 'done')
  assert.equal(of(workload(nu, { terminating: true })), 'pending')
  assert.equal(of(workload(nu, { phase: 'Succeeded' })), 'pending')
})
test('an image used only by an init container counts', () => {
  const p = workload(nu)
  p.spec.initContainers[0].image = old
  assert.equal(of(p), 'pending')
  p.spec.initContainers[0].image = nu
  p.spec.containers.pop()
  assert.equal(of(p), 'done')
})
test('image failed: a crash loop or a failed drupal-init in a pod on the new ref, and it wins', () => {
  assert.equal(of(workload(nu, { state: crash, ready: false })), 'failed')
  assert.equal(of(workload(nu), workload(old), workload(nu, { init: { terminated: { exitCode: 1 } }, ready: false, phase: 'Pending' })), 'failed')
  assert.equal(of(workload(nu, { init: crash, ready: false, phase: 'Pending' })), 'failed')
  const other = workload(nu)
  other.status.containerStatuses[0] = status('php-fpm', crash) // another container of the same pod
  assert.equal(of(other), 'failed')
})
test('crash loops on another ref, or a drupal-init that succeeded after restarts, do not fail it', () => {
  assert.equal(of(workload(old, { state: crash })), 'pending')
  const p: any = workload(nu)
  p.status.initContainerStatuses[0].restartCount = 2
  assert.equal(of(p), 'done')
})

test('runsImage: any tag of the image on a live pod counts, a finished pod or another image does not', () => {
  const pod = (image: string, phase = 'Running') => ({ status: { phase }, spec: { initContainers: [{ image: 'busybox:1' }], containers: [{ image }] } })
  assert.equal(runsImage([pod('docker.io/wodby/vinyl:9.1')], 'wodby/vinyl'), true)
  assert.equal(runsImage([pod('wodby/vinyl:9.1', 'Succeeded'), pod('wodby/vinyl-extra:9.1')], 'wodby/vinyl'), false)
  assert.equal(runsImage([], 'wodby/vinyl'), false)
})

test("siteImageOf: the Deployment's php-fpm image, and an error without one", () => {
  const deploy = (name: string) => ({ spec: { template: { spec: { containers: [{ name: 'nginx', image: 'n:1' }, { name, image: 'site:sha-abc1234' }] } } } })
  assert.equal(siteImageOf(deploy('php-fpm')), 'site:sha-abc1234')
  assert.throws(() => siteImageOf(deploy('other')), /no php-fpm/)
})

test('healthyOn: every live pod Ready, on whichever ref', () => {
  const pod = (tag: string, ready = true) => ({ status: { phase: 'Running', conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] }, spec: { containers: [{ image: `wodby/vinyl:${tag}` }] } })
  assert.equal(healthyOn([pod('1'), pod('1')], 'wodby/vinyl'), true)
  assert.equal(healthyOn([pod('1'), pod('2', false)], 'wodby/vinyl'), false)
  assert.equal(healthyOn([pod('1'), pod('2')], 'wodby/vinyl'), true)
  assert.equal(healthyOn([pod('1', false)], 'wodby/vinyl'), false)
  assert.equal(healthyOn([], 'wodby/vinyl'), false)
})
