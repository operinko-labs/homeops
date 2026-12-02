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

/** What agy says about the PR besides its findings, all optional. */
export interface ReviewMeta {
  verdict?: 'approve' | 'request_changes' | 'needs_human'
  reason?: string
  summary?: string
  changes?: string[]
  files?: { path: string; description: string }[]
}

export interface Review {
  /**
   * P0–P2 request changes; otherwise agy's "needs_human" gives a COMMENT (a person must look), else approve. Whether
   * these count for branch rules depends on the rule's approvals allowlist, not on the bot's read-only access.
   */
  event: 'APPROVED' | 'REQUEST_CHANGES' | 'COMMENT'
  body: string
  comments: { path: string; new_position: number; body: string }[]
  /** The body to post when Forgejo refuses the code comments: every finding detailed in it. */
  fallbackBody: string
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
    '',
    'Add these keys to the same JSON object, next to "findings":',
    '- "verdict": "approve", "request_changes" or "needs_human". Use "needs_human" when the change needs a person to',
    '  check something you cannot verify from the code: a new or changed secret, credential or key; access, network or',
    '  firewall rules; data migrations or deletions; behaviour of an outside service or of the running system.',
    '- "reason": one or two sentences explaining the verdict, for the person reading the review.',
    '- "summary": one or two sentences on what the pull request changes.',
    '- "changes": a short list of the changes, one sentence each.',
    '- "files": [{"path": "<changed file>", "description": "<what changed in it, one sentence>"}] for each changed file.',
  ].join('\n')
}

const VERDICTS = ['approve', 'request_changes', 'needs_human'] as const
const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** The verdict and change summary agy adds next to "findings"; anything malformed is left out. */
function metaOf(parsed: any): ReviewMeta {
  const meta: ReviewMeta = {}
  if ((VERDICTS as readonly string[]).includes(parsed?.verdict)) meta.verdict = parsed.verdict
  if (text(parsed?.reason)) meta.reason = text(parsed.reason)
  if (text(parsed?.summary)) meta.summary = text(parsed.summary)
  if (Array.isArray(parsed?.changes)) meta.changes = parsed.changes.map(text).filter(Boolean)
  if (Array.isArray(parsed?.files)) {
    meta.files = parsed.files.filter((f: any) => text(f?.path) && text(f?.description)).map((f: any) => ({ path: text(f.path)!, description: text(f.description)! }))
  }
  return meta
}

/** The findings in an answer's last ```json block, checked like antigravity-delegate does, keeping "suggestion". */
export function findingsOf(answer: string): { findings: Finding[]; invalid: number; meta: ReviewMeta } | { error: string } {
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
  return { findings: findings.sort((a, b) => a.priority.localeCompare(b.priority)), invalid, meta: metaOf(parsed) }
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
const SEVERITY = { P0: '🔴 **Critical**', P1: '🟠 **High**', P2: '🟡 **Medium**', P3: '⚪ **Low**' } as const
const cell = (s: string) => s.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|')

/** The heading and the default reason for each outcome. */
function verdictOf(findings: Finding[], meta: ReviewMeta): { event: Review['event']; heading: string; reason: string } {
  if (findings.some(f => f.priority === 'P0' || f.priority === 'P1')) return { event: 'REQUEST_CHANGES', heading: '🔴 Changes required', reason: 'Some findings need fixing before this merges.' }
  if (findings.some(f => f.priority === 'P2')) return { event: 'REQUEST_CHANGES', heading: '🟡 Changes recommended', reason: 'Some findings are worth fixing before this merges.' }
  if (meta.verdict === 'needs_human') return { event: 'COMMENT', heading: '🔵 Needs a closer look', reason: 'Parts of this change need a person to check them.' }
  return { event: 'APPROVED', heading: '🟢 Looks good', reason: 'No problems that need fixing.' }
}

function bodyOf(findings: Finding[], inline: Set<Finding>, meta: ReviewMeta & { range: string; model?: string }): string {
  const v = verdictOf(findings, meta)
  const out = [`### ${v.heading}`, '', meta.reason ?? v.reason, '']
  if (findings.length === 0) out.push('**No open issues 🎉**', '')
  else {
    out.push('<details open>', `<summary><b>${findings.length} open issue${findings.length === 1 ? '' : 's'}</b></summary>`, '')
    for (const f of findings) {
      out.push(`- ${SEVERITY[f.priority]} ${f.title} · \`${f.path}:${f.line}\``)
      // A finding with a code comment is detailed there; the others only here.
      if (!inline.has(f)) out.push('', `  ${f.detail}${suggestionOf(f)}`, '')
    }
    out.push('', '</details>', '')
  }
  if (meta.summary || meta.changes?.length || meta.files?.length) {
    out.push('<details>', '<summary><b>What changed in this PR</b></summary>', '')
    if (meta.summary) out.push(meta.summary, '')
    if (meta.changes?.length) out.push('**Changes:**', '', ...meta.changes.map(c => `- ${c}`), '')
    if (meta.files?.length) out.push('| File | Description |', '|---|---|', ...meta.files.map(f => `| \`${cell(f.path)}\` | ${cell(f.description)} |`), '')
    out.push('</details>', '')
  }
  out.push(`<sub>agy-reviewer${meta.model ? ` · ${meta.model}` : ''} · ${meta.range}</sub>`)
  return out.join('\n')
}

/** One review: code comments for findings on diff lines; the body holds the verdict, the open issues and what changed. */
export function reviewOf(findings: Finding[], lines: Map<string, Set<number>>, meta: ReviewMeta & { range: string; model?: string }): Review {
  const inline = new Set(findings.filter(f => lines.get(f.path)?.has(f.line)))
  const comments = [...inline].map(f => ({ path: f.path, new_position: f.line, body: `${SEVERITY[f.priority]} · **${f.title}**\n\n${f.detail}${suggestionOf(f)}` }))
  return { event: verdictOf(findings, meta).event, body: bodyOf(findings, inline, meta), comments, fallbackBody: bodyOf(findings, new Set(), meta) }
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
        // Forgejo would not place a code comment: post the body that details every finding instead.
        must(await post(path, { event: review.event, commit_id: ev.headSha, body: review.fallbackBody, comments: [] }), 'the review')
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
