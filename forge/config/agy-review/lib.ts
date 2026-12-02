// agy-review's logic: read the review_requested event, brief agy, turn its findings into one Forgejo review, and word
// every other outcome as a PR comment. agy-review.ts wires this to git, antigravity-delegate and the API.

export interface PrEvent {
  owner: string
  repo: string
  index: number
  base: string
  headSha: string
  title: string
  body: string
  /** The requested reviewer: the bot's own login. */
  reviewer: string
}

export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const
export interface Finding {
  priority: (typeof PRIORITIES)[number]
  title: string
  path: string
  line: number
  detail: string
  suggestion?: string
}

export interface Review {
  /** P0–P2 request changes; P3 only, or nothing, approves. The bot's read-only access keeps either unofficial. */
  event: 'APPROVED' | 'REQUEST_CHANGES'
  body: string
  comments: { path: string; new_position: number; body: string }[]
}

export interface Outcome {
  exit: number
  status?: string
  reason?: string
  message?: string
  refused?: { kind: string; title: string }[]
}

const RETRY = 'Re-request agy-reviewer to try again.'

function field(value: unknown, name: string): any {
  if (value === undefined || value === null) throw new Error(`The event has no ${name}.`)
  return value
}

/** The PR a review_requested event names. */
export function eventOf(payload: unknown): PrEvent {
  const p = payload as any
  const pr = field(p?.pull_request, 'pull_request')
  return {
    owner: String(field(p?.repository?.owner?.login, 'repository.owner.login')),
    repo: String(field(p?.repository?.name, 'repository.name')),
    index: Number(field(pr.number, 'pull_request.number')),
    base: String(field(pr.base?.ref, 'pull_request.base.ref')),
    headSha: String(field(pr.head?.sha, 'pull_request.head.sha')),
    title: String(pr.title ?? ''),
    body: String(pr.body ?? ''),
    reviewer: String(field(p?.requested_reviewer?.login, 'requested_reviewer.login')),
  }
}

/** The focus antigravity-delegate appends to its review prompt. */
export function briefOf(ev: PrEvent): string {
  return [
    `This is pull request #${ev.index} in ${ev.owner}/${ev.repo}, into ${ev.base}.`,
    `Title: ${ev.title}`,
    'Description:',
    ev.body.trim() || '(none)',
    '',
    'If the repository has AGENTS.md or CLAUDE.md at its root, read them first: they hold its conventions.',
    'For each finding, add a "suggestion" field: a unified diff against the reviewed code that fixes it, with',
    '--- a/<path> and +++ b/<path> headers and @@ hunks. Leave "suggestion" out when no local change would fix it.',
  ].join('\n')
}

/** The findings in an answer's last ```json block, checked like antigravity-delegate does, keeping "suggestion". */
export function findingsOf(answer: string): { findings: Finding[]; invalid: number } | { error: string } {
  const last = [...answer.matchAll(/```[ \t]*json[^\n]*\n([\s\S]*?)```/gi)].at(-1)?.[1]
  if (last === undefined) return { error: 'The answer has no ```json findings block.' }
  let parsed: any
  try {
    parsed = JSON.parse(last)
  } catch {
    return { error: 'The findings block is not valid JSON.' }
  }
  if (!Array.isArray(parsed?.findings)) return { error: 'The findings block has no findings list.' }
  const findings: Finding[] = []
  let invalid = 0
  for (const item of parsed.findings) {
    const line = typeof item?.line === 'string' && /^\d+$/.test(item.line.trim()) ? Number(item.line) : item?.line
    const priority = typeof item?.priority === 'string' ? item.priority.trim().toUpperCase() : ''
    const ok =
      (PRIORITIES as readonly string[]).includes(priority) &&
      typeof item.title === 'string' && item.title.trim() &&
      typeof item.path === 'string' && item.path.trim() && !item.path.startsWith('/') &&
      Number.isInteger(line) && line >= 0 &&
      typeof item.detail === 'string'
    if (!ok) {
      invalid++
      continue
    }
    const finding: Finding = { priority: priority as Finding['priority'], title: item.title.trim(), path: item.path.trim(), line, detail: item.detail.trim() }
    if (typeof item.suggestion === 'string' && item.suggestion.trim()) finding.suggestion = item.suggestion.replace(/\s+$/, '')
    findings.push(finding)
  }
  return { findings: findings.sort((a, b) => a.priority.localeCompare(b.priority)), invalid }
}

/** The new-side line numbers each file's hunks show (context included): where Forgejo can place a code comment. */
export function diffLinesOf(diff: string): Map<string, Set<number>> {
  const lines = new Map<string, Set<number>>()
  let current: Set<number> | undefined
  let next = 0
  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) {
      current = undefined
      continue
    }
    if (text.startsWith('+++ ')) {
      const path = text.slice(4)
      current = path.startsWith('b/') ? new Set() : undefined
      if (current) lines.set(path.slice(2), current)
      continue
    }
    const hunk = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      next = Number(hunk[1])
      continue
    }
    if (!current || text.startsWith('---')) continue
    if (text.startsWith('+') || text.startsWith(' ')) current.add(next++)
  }
  for (const [path, set] of lines) if (set.size === 0) lines.delete(path)
  return lines
}

/** A code fence longer than any backtick run in the text, at least three. */
export function fenceOf(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(m => m[0].length))
  return '`'.repeat(Math.max(3, longest + 1))
}

const suggestionOf = (f: Finding) => (f.suggestion ? `\n\n${fenceOf(f.suggestion)}diff\n${f.suggestion}\n${fenceOf(f.suggestion)}` : '')
const headOf = (f: Finding) => `**[${f.priority}] ${f.title}**`

/** One review: code comments for findings on diff lines, the rest listed in the body with their suggestions. */
export function reviewOf(findings: Finding[], lines: Map<string, Set<number>>, meta: { range: string; model?: string }): Review {
  const counts = PRIORITIES.map(p => [p, findings.filter(f => f.priority === p).length] as const).filter(([, n]) => n > 0)
  const event = findings.some(f => f.priority !== 'P3') ? 'REQUEST_CHANGES' : 'APPROVED'
  const body = [findings.length ? `agy-reviewer: ${counts.map(([p, n]) => `${n} × ${p}`).join(', ')} in ${meta.range}` : `agy-reviewer found no problems in ${meta.range}.`]
  if (meta.model) body.push(`Model: ${meta.model}`)
  const comments: Review['comments'] = []
  const elsewhere: Finding[] = []
  for (const f of findings) {
    if (lines.get(f.path)?.has(f.line)) comments.push({ path: f.path, new_position: f.line, body: `${headOf(f)}\n\n${f.detail}${suggestionOf(f)}` })
    else elsewhere.push(f)
  }
  if (elsewhere.length) {
    body.push('', 'Outside the changed lines:')
    for (const f of elsewhere) body.push(`- ${headOf(f)} — \`${f.path}:${f.line}\`: ${f.detail}${suggestionOf(f)}`, '')
  }
  return { event, body: body.join('\n'), comments }
}

/** The PR comment for every outcome that is not a review with findings. */
export function outcomeComment(o: Outcome, range: string): string {
  if (o.exit === 0) return `agy-reviewer found no problems in ${range}.`
  const message = (o.message ?? o.reason ?? o.status ?? 'no reason given').trim()
  if (o.exit === 1 && message.startsWith("Not started: agy's quota")) return `agy-reviewer skipped this review: ${message}\n\n${RETRY}`
  if (o.exit === 3) return `agy-reviewer could not run: agy is missing or signed out on the runner (${message}).\n\n${RETRY}`
  if (o.exit === 4) {
    const refused = (o.refused ?? []).map(r => `- ${r.kind}: ${r.title}`).join('\n')
    return `agy-reviewer stopped: agy asked for actions read-only review refuses and gave no answer.\n${refused}\n\n${RETRY}`
  }
  return `agy-reviewer failed: ${message}\n\n${RETRY}`
}

/** The two Forgejo calls agy-review makes, as the bot. */
export function forgejo(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch) {
  const api = `${baseUrl.replace(/\/+$/, '')}/api/v1`
  const post = async (path: string, body: unknown, method = 'POST') => {
    const res = await fetchImpl(`${api}${path}`, {
      method,
      headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, text: res.ok ? '' : await res.text() }
  }
  const must = (r: { status: number; text: string }, what: string) => {
    if (r.status < 200 || r.status >= 300) throw new Error(`Forgejo refused ${what}: HTTP ${r.status} ${r.text}`)
  }
  return {
    async postReview(ev: PrEvent, review: Review): Promise<void> {
      const path = `/repos/${ev.owner}/${ev.repo}/pulls/${ev.index}/reviews`
      const first = await post(path, { event: review.event, commit_id: ev.headSha, body: review.body, comments: review.comments })
      if (first.status === 422 && review.comments.length) {
        // Forgejo would not place a code comment: put every finding in the body instead.
        const all = review.comments.map(c => `- ${c.body.replace(/\n/, ` — \`${c.path}:${c.new_position}\`\n`).replace(/\n/g, '\n  ')}`)
        const body = `${review.body}\n\nOn the changed lines:\n${all.join('\n')}`
        must(await post(path, { event: review.event, commit_id: ev.headSha, body, comments: [] }), 'the review')
        return
      }
      must(first, 'the review')
    },
    /**
     * Removes the bot's own pending review request ("refused to review"), before a plain comment: a comment does not
     * replace the request the way an approve or request-changes review does, so a re-request would be a no-op.
     * Forgejo lets a reviewer do this only while its latest review is that request. A refusal is not fatal.
     */
    async clearRequest(ev: PrEvent): Promise<boolean> {
      const r = await post(`/repos/${ev.owner}/${ev.repo}/pulls/${ev.index}/requested_reviewers`, { reviewers: [ev.reviewer] }, 'DELETE')
      return r.status >= 200 && r.status < 300
    },
    async postComment(ev: PrEvent, body: string): Promise<void> {
      must(await post(`/repos/${ev.owner}/${ev.repo}/issues/${ev.index}/comments`, { body }), 'the comment')
    },
  }
}
