export interface RunReport { mode: 'scan' | 'advance' | 'dry-run'; merged: string[]; opened: string[]; waiting: string[]; flagged: string[]; handedOff: string[]; noFix: string[]; rebuilt: string[]; rolloutFailed: string[]; usageLimit: boolean; errors: string[] }

/** The run's ntfy message. Priority: 5 for a rollout failure, 4 for a flag, no-fix or errors alone, else 3. */
export function summaryOf(r: RunReport): { title: string; body: string; priority: 3 | 4 | 5 } {
  const lines: string[] = []
  const add = (label: string, items: string[]) => { if (items.length) lines.push(`${label}: ${items.join(', ')}`) }
  add('Merged', r.merged)
  add('Opened', r.opened)
  add('Rebuild', r.rebuilt)
  add('Waiting', r.waiting)
  add('Flagged for Olli', r.flagged)
  add('Handed off', r.handedOff)
  add('No fix', r.noFix)
  add('Rollout failed', r.rolloutFailed)
  add('Errors', r.errors)
  if (r.usageLimit) lines.push('Stopped at the Claude usage limit; resuming next run.')

  const priority = r.rolloutFailed.length ? 5 : r.flagged.length || r.noFix.length || r.errors.length ? 4 : 3
  const counts = [`${r.merged.length} merged`, `${r.opened.length} opened`, `${r.flagged.length} flagged`]
  const happened = r.merged.length || r.opened.length || r.flagged.length || r.handedOff.length || r.noFix.length || r.rebuilt.length || r.rolloutFailed.length || r.errors.length || r.waiting.length || r.usageLimit
  const title = `${r.mode === 'dry-run' ? '[dry-run] ' : ''}security-bot: ${happened ? counts.join(', ') : 'nothing to do'}`
  return { title, body: lines.join('\n'), priority }
}

/** Posts to ntfy. A refusal throws the status only, never the response body. */
export async function ntfy(url: string, token: string, msg: { title: string; body: string; priority: number; tags: string }, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Title: msg.title, Priority: String(msg.priority), Tags: msg.tags },
    body: msg.body,
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`ntfy refused: HTTP ${res.status}`)
}

/** Healthchecks ping. Never throws: a monitoring ping must not fail the run. */
export async function hcPing(url: string, suffix: '' | '/start' | '/fail', fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    await fetchImpl(url.replace(/\/+$/, '') + suffix, { signal: AbortSignal.timeout(10_000) })
  } catch { /* swallowed on purpose */ }
}
