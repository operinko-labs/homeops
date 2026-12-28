import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hcPing, ntfy, summaryOf, type RunReport } from './notify.ts'

const empty = (over: Partial<RunReport> = {}): RunReport => ({ mode: 'scan', merged: [], opened: [], waiting: [], flagged: [], handedOff: [], noFix: [], rebuilt: [], rolloutFailed: [], usageLimit: false, errors: [], ...over })

test('nothing happened', () => {
  assert.deepEqual(summaryOf(empty()), { title: 'security-bot: nothing to do', body: '', priority: 3 })
})
test('lines per non-empty list, usage limit line', () => {
  const s = summaryOf(empty({ merged: ['ruoka-admin#4'], opened: ['leo_cal#2', 'x#1'], waiting: ['a#1'], usageLimit: true }))
  assert.equal(s.priority, 3)
  assert.equal(s.title, 'security-bot: 1 merged, 2 opened, 0 flagged')
  assert.equal(s.body, 'Merged: ruoka-admin#4\nOpened: leo_cal#2, x#1\nWaiting: a#1\nStopped at the Claude usage limit; resuming next run.')
})
test('flag, no-fix and errors alone give priority 4; rollout failure 5', () => {
  assert.equal(summaryOf(empty({ flagged: ['a#1'] })).priority, 4)
  assert.equal(summaryOf(empty({ noFix: ['a'] })).priority, 4)
  const e = summaryOf(empty({ errors: ['boom'] }))
  assert.equal(e.priority, 4)
  assert.equal(e.body, 'Errors: boom')
  assert.equal(summaryOf(empty({ flagged: ['a#1'], rolloutFailed: ['b'] })).priority, 5)
  assert.match(summaryOf(empty({ flagged: ['a#1'] })).body, /^Flagged for Olli: a#1$/)
  assert.match(summaryOf(empty({ noFix: ['a'], rolloutFailed: ['b'] })).body, /No fix: a\nRollout failed: b/)
})
test('handed-off PRs get their own line and leave the priority alone', () => {
  const s = summaryOf(empty({ handedOff: ['leo_cal#7'] }))
  assert.equal(s.body, 'Handed off: leo_cal#7')
  assert.equal(s.priority, 3)
  assert.equal(s.title, 'security-bot: 0 merged, 0 opened, 0 flagged')
  assert.match(summaryOf(empty({ flagged: ['a#1'], handedOff: ['b#2'] })).body, /^Flagged for Olli: a#1\nHanded off: b#2$/)
})
test('dry-run prefix', () => {
  assert.match(summaryOf(empty({ mode: 'dry-run' })).title, /^\[dry-run\] security-bot: /)
})
test('ntfy posts the headers and body', async () => {
  let seen: any
  const f = (async (url: any, init: any) => { seen = { url, init }; return new Response('', { status: 200 }) }) as typeof fetch
  await ntfy('https://ntfy.example/alerts', 'tok', { title: 'T', body: 'B', priority: 4, tags: 'warning,drupal' }, f)
  assert.equal(seen.url, 'https://ntfy.example/alerts')
  assert.equal(seen.init.method, 'POST')
  assert.deepEqual(seen.init.headers, { Authorization: 'Bearer tok', Title: 'T', Priority: '4', Tags: 'warning,drupal' })
  assert.equal(seen.init.body, 'B')
})
test('ntfy refusal throws status only', async () => {
  const f = (async () => new Response('secret body', { status: 403 })) as typeof fetch
  await assert.rejects(ntfy('u', 't', { title: 'T', body: 'B', priority: 3, tags: '' }, f), (e: Error) => e.message === 'ntfy refused: HTTP 403')
})
test('hcPing appends the suffix and never throws', async () => {
  const urls: string[] = []
  await hcPing('https://hc.example/ping/abc', '/start', (async (u: any) => { urls.push(u); return new Response('') }) as typeof fetch)
  await hcPing('https://hc.example/ping/abc/', '', (async (u: any) => { urls.push(u); return new Response('') }) as typeof fetch)
  assert.deepEqual(urls, ['https://hc.example/ping/abc/start', 'https://hc.example/ping/abc'])
  await hcPing('u', '/fail', (async () => { throw new Error('down') }) as typeof fetch)
})
test('a started rebuild gets its own line', () => {
  const s = summaryOf(empty({ rebuilt: ['lab-images/dragonfly: started dragonfly.yml'] }))
  assert.equal(s.body, 'Rebuild: lab-images/dragonfly: started dragonfly.yml')
  assert.notEqual(s.title, 'security-bot: nothing to do')
})
