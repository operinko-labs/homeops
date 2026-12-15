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
  | { kind: 'fixed'; rationale: string; rounds: number }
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
  const gate = async (): Promise<GateResult> => {
    try { return await deps.gate() } catch { return { ok: false, reasons: ['the gate could not run'] } }
  }

  const round = async (findings: string[], n: number): Promise<Round> => {
    let stop = await run('coordinator', MODELS.opus, findings)
    if (stop) return stop
    const plan = deps.readPlan()
    if (plan.cannotFix !== null) return { done: { kind: 'cannot-fix', reason: plan.cannotFix } }

    stop = await run('implementer', plan.complexity === 'simple' ? MODELS.sonnet : MODELS.opus, [])
    if (stop) return stop
    let result = deps.readResult()
    if (result.status === 'cannot-fix') return { done: { kind: 'cannot-fix', reason: result.reason } }

    let g = await gate()
    if (!g.ok && plan.complexity === 'simple') {
      stop = await run('implementer', MODELS.opus, g.reasons)
      if (stop) return stop
      result = deps.readResult()
      if (result.status === 'cannot-fix') return { done: { kind: 'cannot-fix', reason: result.reason } }
      g = await gate()
    }
    if (!g.ok) return { findings: g.reasons }

    stop = await run('reviewer', MODELS.opus, [])
    if (stop) return stop
    const review = deps.readReview()
    if (review.verdict === 'clean') return { done: { kind: 'fixed', rationale: result.rationale, rounds: n } }
    return { findings: review.findings.map(f => f.text) }
  }

  let findings: string[] = []
  for (let n = 0; n <= MAX_INTERNAL_ROUNDS; n++) {
    const r = await round(findings, n)
    if ('done' in r) return r.done
    findings = r.findings
  }
  return { kind: 'cannot-fix', reason: `still failing after ${MAX_INTERNAL_ROUNDS + 1} rounds: ${findings.join('; ')}` }
}
