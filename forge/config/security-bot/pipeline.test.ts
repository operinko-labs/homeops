import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runPipeline, MODELS, type PipelineDeps, type Plan, type StageOutcome } from './pipeline.ts'

const ok: StageOutcome = { usageLimit: false, failed: null }
const pass = { ok: true, reasons: [] }
const clean = { verdict: 'clean' as const, findings: [] }
const changes = (...t: string[]) => ({ verdict: 'changes' as const, findings: t.map(text => ({ severity: 'high', text })) })

function fake(o: {
  plan?: Plan | Plan[]; result?: ReturnType<PipelineDeps['readResult']>[]; reviews?: ReturnType<PipelineDeps['readReview']>[]
  gates?: (ReturnType<PipelineDeps['gate']> | Error)[]; outcomes?: (StageOutcome | undefined)[]
}) {
  const calls: [string, string, string[]][] = []
  const q = <T>(a: T[] | undefined, d: T) => { let i = 0; return () => (a && a.length ? a[Math.min(i++, a.length - 1)] : d) }
  const plans = o.plan === undefined ? [{ complexity: 'simple' as const, cannotFix: null }] : Array.isArray(o.plan) ? o.plan : [o.plan]
  const nextPlan = q(plans, plans[0]), nextResult = q(o.result, { status: 'fixed' as const, reason: '', rationale: 'bumped it' })
  const nextReview = q(o.reviews, clean), nextGate = q(o.gates, pass)
  let n = 0
  const deps: PipelineDeps = {
    async stage(s, m, f) { calls.push([s, m, f]); return o.outcomes?.[n++] ?? ok },
    readPlan: nextPlan, readResult: nextResult, readReview: nextReview,
    gate: () => { const g = nextGate(); if (g instanceof Error) throw g; return g },
  }
  return { deps, calls }
}
const names = (c: [string, string, string[]][]) => c.map(([s, m]) => `${s}/${m}`)

test('simple, clean first time', async () => {
  const { deps, calls } = fake({})
  assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'bumped it', rounds: 0 })
  assert.deepEqual(names(calls), [`coordinator/${MODELS.opus}`, `implementer/${MODELS.sonnet}`, `reviewer/${MODELS.opus}`])
  assert.deepEqual(calls.map(c => c[2]), [[], [], []])
})

test("a passing gate's items for Olli come back with the fix", async () => {
  const { deps } = fake({ gates: [{ ok: true, reasons: [], review: ['"a/b" moved its source repository'] }] })
  assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'bumped it', rounds: 0, review: ['"a/b" moved its source repository'] })
})

test('complex plan implements on opus', async () => {
  const { deps, calls } = fake({ plan: { complexity: 'complex', cannotFix: null } })
  await runPipeline(deps)
  assert.equal(calls[1][1], MODELS.opus)
})

test('simple, gate fails once: opus retry with the reasons, same round', async () => {
  const { deps, calls } = fake({ gates: [{ ok: false, reasons: ['lock stale'] }, pass] })
  assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'bumped it', rounds: 0 })
  assert.deepEqual(names(calls), [`coordinator/${MODELS.opus}`, `implementer/${MODELS.sonnet}`, `implementer/${MODELS.opus}`, `reviewer/${MODELS.opus}`])
  assert.deepEqual(calls[2][2], ['lock stale'])
})

test('simple, gate fails after the retry: next round gets the gate reasons', async () => {
  const { deps, calls } = fake({ gates: [{ ok: false, reasons: ['a'] }, { ok: false, reasons: ['b'] }, pass] })
  assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'bumped it', rounds: 1 })
  assert.deepEqual(calls[3][2], ['b'])
  assert.equal(calls[3][0], 'coordinator')
})

test('complex, gate fails: no retry, straight to the next round', async () => {
  const { deps, calls } = fake({ plan: { complexity: 'complex', cannotFix: null }, gates: [{ ok: false, reasons: ['x'] }, pass] })
  assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'bumped it', rounds: 1 })
  assert.deepEqual(names(calls).slice(0, 3), [`coordinator/${MODELS.opus}`, `implementer/${MODELS.opus}`, `coordinator/${MODELS.opus}`])
  assert.deepEqual(calls[2][2], ['x'])
})

test('gate throwing counts as a failure; the error goes to stderr, never into a brief', async t => {
  const err = t.mock.method(process.stderr, 'write', () => true)
  const { deps, calls } = fake({ gates: [new Error('boom'), pass] })
  assert.equal((await runPipeline(deps)).kind, 'fixed')
  assert.deepEqual(calls[2][2], ['the gate could not run'])
  assert.deepEqual(err.mock.calls.map(c => c.arguments[0]), ['security-bot: the gate could not run: boom\n'])
})

test('review changes twice, then clean', async () => {
  const { deps, calls } = fake({ reviews: [changes('f1', 'f2'), changes('f3'), clean] })
  assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'bumped it', rounds: 2 })
  const coord = calls.filter(c => c[0] === 'coordinator')
  assert.deepEqual(coord.map(c => c[2]), [[], ['f1', 'f2'], ['f3']])
})

test('review changes three times: cannot-fix with the last findings', async () => {
  const { deps } = fake({ reviews: [changes('a'), changes('b'), changes('last one')] })
  const r = await runPipeline(deps)
  assert.equal(r.kind, 'cannot-fix')
  assert.match((r as { reason: string }).reason, /last one/)
  assert.doesNotMatch((r as { reason: string }).reason, /\ba\b/)
})

test('plan cannotFix: no implementer call', async () => {
  const { deps, calls } = fake({ plan: { complexity: 'simple', cannotFix: 'no fixed version' } })
  assert.deepEqual(await runPipeline(deps), { kind: 'cannot-fix', reason: 'no fixed version' })
  assert.deepEqual(calls.map(c => c[0]), ['coordinator'])
})

test('implementer cannot-fix', async () => {
  const { deps, calls } = fake({ result: [{ status: 'cannot-fix', reason: 'conflicts', rationale: '' }] })
  assert.deepEqual(await runPipeline(deps), { kind: 'cannot-fix', reason: 'conflicts' })
  assert.deepEqual(calls.map(c => c[0]), ['coordinator', 'implementer'])
})

for (const [i, stage] of ['coordinator', 'implementer', 'reviewer'].entries()) {
  test(`usage limit in ${stage} stops at once`, async () => {
    const outcomes: StageOutcome[] = [ok, ok, ok]; outcomes[i] = { usageLimit: true, failed: null }
    const { deps, calls } = fake({ outcomes })
    assert.deepEqual(await runPipeline(deps), { kind: 'usage-limit' })
    assert.equal(calls.length, i + 1)
  })
}

test('a failed stage becomes a finding for the next round', async () => {
  const { deps, calls } = fake({ outcomes: [ok, { usageLimit: false, failed: 'timeout' }] })
  assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'bumped it', rounds: 1 })
  assert.deepEqual(calls[2], ['coordinator', MODELS.opus, ['implementer did not finish: timeout']])
})

test('failures in every round end in cannot-fix', async () => {
  const f = { usageLimit: false, failed: 'crash' }
  const { deps } = fake({ outcomes: [f, f, f] })
  const r = await runPipeline(deps)
  assert.equal(r.kind, 'cannot-fix')
  assert.match((r as { reason: string }).reason, /coordinator did not finish: crash/)
})

test('rationale comes from the round that passed', async () => {
  const mk = (rationale: string) => ({ status: 'fixed' as const, reason: '', rationale })
  const { deps } = fake({ reviews: [changes('x'), clean], result: [mk('first'), mk('second')] })
  assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'second', rounds: 1 })
})

for (const [reader, stage] of [['readPlan', 'coordinator'], ['readResult', 'implementer'], ['readReview', 'reviewer']] as const) {
  test(`${reader} throwing ends the round with a fixed finding`, async () => {
    const { deps, calls } = fake({})
    let first = true
    const real = deps[reader] as () => unknown
    ;(deps as any)[reader] = () => { if (first) { first = false; throw new Error('model said: secret') } return real() }
    assert.deepEqual(await runPipeline(deps), { kind: 'fixed', rationale: 'bumped it', rounds: 1 })
    const next = calls.find((c, i) => i > 0 && c[0] === 'coordinator')!
    assert.deepEqual(next[2], [`${stage} output unreadable`])
  })
}

test('readResult throwing on the opus retry also ends the round', async () => {
  const { deps, calls } = fake({ gates: [{ ok: false, reasons: ['a'] }, pass] })
  let n = 0
  const real = deps.readResult
  deps.readResult = () => { if (++n === 2) throw new Error('x'); return real() }
  assert.equal((await runPipeline(deps)).kind, 'fixed')
  assert.deepEqual(calls.find((c, i) => i > 2 && c[0] === 'coordinator')![2], ['implementer output unreadable'])
})

test('readers always throwing end in cannot-fix', async () => {
  const { deps } = fake({})
  deps.readPlan = () => { throw new Error('x') }
  const r = await runPipeline(deps)
  assert.equal(r.kind, 'cannot-fix')
  assert.match((r as { reason: string }).reason, /coordinator output unreadable/)
})

test('changes verdict with no findings gets a substitute finding', async () => {
  const { deps, calls } = fake({ reviews: [changes(), clean] })
  assert.equal((await runPipeline(deps)).kind, 'fixed')
  assert.deepEqual(calls.filter(c => c[0] === 'coordinator')[1][2], ['the reviewer asked for changes without saying what'])
})
