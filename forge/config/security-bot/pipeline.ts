import type { GateResult } from './gate.ts'

export type Stage = 'coordinator' | 'implementer' | 'reviewer'
export const MODELS = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' } as const
export const MAX_INTERNAL_ROUNDS = 2
export interface Plan { complexity: 'simple' | 'complex'; cannotFix: string | null }
export interface StageOutcome { usageLimit: boolean; failed: string | null }
export interface PipelineDeps {
  stage(stage: Stage, model: string, findings: string[]): Promise<StageOutcome> // writes out/<stage>.* files
  readPlan(): Plan
  readResult(): { status: 'fixed' | 'cannot-fix'; reason: string; rationale: string }
  readReview(): { verdict: 'clean' | 'changes'; findings: { severity: string; text: string }[] }
  gate(): GateResult
}
export type PipelineResult =
  | { kind: 'fixed'; rationale: string; rounds: number; review?: string[] } // review: the gate's items for Olli
  | { kind: 'cannot-fix'; reason: string }
  | { kind: 'usage-limit' }

type Round = { done: PipelineResult } | { findings: string[] }

export async function runPipeline(deps: PipelineDeps): Promise<PipelineResult> {
  // A stage that hit the usage limit ends the run; one that failed becomes a finding that ends the round.
  const run = async (stage: Stage, model: string, findings: string[]): Promise<Round | null> => {
    const o = await deps.stage(stage, model, findings)
    if (o.usageLimit) return { done: { kind: 'usage-limit' } }
    return o.failed === null ? null : { findings: [`${stage} did not finish: ${o.failed}`] }
  }
  // The readers parse files a model wrote; a throw is a finding with fixed text (the error may echo model output).
  const read = <T>(stage: Stage, f: () => T): { v: T } | { findings: string[] } => {
    try { return { v: f() } } catch { return { findings: [`${stage} output unreadable`] } }
  }
  // The same for the gate; its error goes to stderr (the job log) for a person.
  const gate = async (): Promise<GateResult> => {
    try {
      return await deps.gate()
    } catch (e) {
      process.stderr.write(`security-bot: the gate could not run: ${e instanceof Error ? e.message : String(e)}\n`)
      return { ok: false, reasons: ['the gate could not run'] }
    }
  }

  const round = async (findings: string[], n: number): Promise<Round> => {
    let stop = await run('coordinator', MODELS.opus, findings)
    if (stop) return stop
    const p = read('coordinator', () => deps.readPlan())
    if ('findings' in p) return p
    const plan = p.v
    if (plan.cannotFix !== null) return { done: { kind: 'cannot-fix', reason: plan.cannotFix } }

    stop = await run('implementer', plan.complexity === 'simple' ? MODELS.sonnet : MODELS.opus, [])
    if (stop) return stop
    let r = read('implementer', () => deps.readResult())
    if ('findings' in r) return r
    let result = r.v
    if (result.status === 'cannot-fix') return { done: { kind: 'cannot-fix', reason: result.reason } }

    let g = await gate()
    if (!g.ok && plan.complexity === 'simple') {
      stop = await run('implementer', MODELS.opus, g.reasons)
      if (stop) return stop
      r = read('implementer', () => deps.readResult())
      if ('findings' in r) return r
      result = r.v
      if (result.status === 'cannot-fix') return { done: { kind: 'cannot-fix', reason: result.reason } }
      g = await gate()
    }
    if (!g.ok) return { findings: g.reasons }

    stop = await run('reviewer', MODELS.opus, [])
    if (stop) return stop
    const rv = read('reviewer', () => deps.readReview())
    if ('findings' in rv) return rv
    const review = rv.v
    if (review.verdict === 'clean') return { done: { kind: 'fixed', rationale: result.rationale, rounds: n, ...(g.review?.length ? { review: g.review } : {}) } }
    const texts = review.findings.map(f => f.text)
    return { findings: texts.length ? texts : ['the reviewer asked for changes without saying what'] }
  }

  let findings: string[] = []
  for (let n = 0; n <= MAX_INTERNAL_ROUNDS; n++) {
    const r = await round(findings, n)
    if ('done' in r) return r.done
    findings = r.findings
  }
  return { kind: 'cannot-fix', reason: `still failing after ${MAX_INTERNAL_ROUNDS + 1} rounds: ${findings.join('; ')}` }
}
