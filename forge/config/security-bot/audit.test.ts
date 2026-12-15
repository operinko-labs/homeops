import { test } from 'node:test'
import assert from 'node:assert/strict'
import { advisoriesOf, keyOf } from './audit.ts'
import { SITES } from './sites.ts'

const audit = JSON.stringify({
  advisories: {
    'composer/installers': [
      { advisoryId: 'PKSA-34nn-8jjm-w4x3', packageName: 'composer/installers', affectedVersions: '<2.4.0', title: 'Arbitrary file write', cve: 'CVE-2025-0001', link: 'https://example.test/a', reportedAt: '2025-01-01T00:00:00+00:00', sources: [] },
    ],
  },
  abandoned: {},
})
const lock = JSON.stringify({ packages: [{ name: 'composer/installers', version: 'v2.3.0' }], 'packages-dev': [{ name: 'phpunit/phpunit', version: '10.0.0' }] })

test('advisoriesOf maps an advisory and takes installed from the lock', () => {
  assert.deepEqual(advisoriesOf('ruoka-admin', audit, lock), [
    { site: 'ruoka-admin', advisoryId: 'PKSA-34nn-8jjm-w4x3', package: 'composer/installers', installed: 'v2.3.0', affected: '<2.4.0', title: 'Arbitrary file write', cve: 'CVE-2025-0001', link: 'https://example.test/a' },
  ])
})

test('cve and link default to null when absent or empty', () => {
  const a = JSON.stringify({ advisories: { 'composer/installers': [{ advisoryId: 'X', packageName: 'composer/installers', affectedVersions: '<2.4.0', title: 't', cve: '' }] } })
  const [adv] = advisoriesOf('ruoka-admin', a, lock)
  assert.equal(adv!.cve, null)
  assert.equal(adv!.link, null)
})

test('a package missing from packages (even if in packages-dev) throws', () => {
  const dev = JSON.stringify({ advisories: { 'phpunit/phpunit': [{ advisoryId: 'Y', packageName: 'phpunit/phpunit', affectedVersions: '<11', title: 't' }] } })
  assert.throws(() => advisoriesOf('ruoka-admin', dev, lock), /not in composer.lock/)
  assert.throws(() => advisoriesOf('ruoka-admin', audit, JSON.stringify({ packages: [] })), /not in composer.lock/)
})

test('an empty advisories object or array gives []', () => {
  assert.deepEqual(advisoriesOf('ruoka-admin', '{"advisories": []}', lock), [])
  assert.deepEqual(advisoriesOf('ruoka-admin', '{"advisories": {}}', lock), [])
})

test('audit output that is not JSON throws', () => {
  assert.throws(() => advisoriesOf('ruoka-admin', 'Composer could not run', lock))
})

test('keyOf joins site, advisory, package and installed version', () => {
  const [a] = advisoriesOf('ruoka-admin', audit, lock)
  assert.equal(keyOf(a!), 'ruoka-admin|PKSA-34nn-8jjm-w4x3|composer/installers|v2.3.0')
})

test('SITES lists the five sites in order', () => {
  assert.deepEqual(SITES.map(s => `${s.repo} ${s.namespace}/${s.deployment}`), [
    'kyronautopalvelu kyronautopalvelu/kyronautopalvelu',
    'medikabalans medikabalans/medikabalans-admin',
    'ruoka-admin ruoka/ruoka-admin',
    'leo_cal leo-cal/leo-cal',
    'ruskonkesateatteri ruskonkesateatteri/ruskonkesateatteri',
  ])
})
