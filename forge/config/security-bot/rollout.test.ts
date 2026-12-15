import { test } from 'node:test'
import assert from 'node:assert/strict'
import { kubectlArgs, rolloutStateOf } from './rollout.ts'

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
