import { REQUIRED_CHECK } from './sites.ts'
import type { CommentView, PrView, ReviewView } from './rules.ts'

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const PAGE = 50
const MAX_PAGES = 40
const LOG_LINES = 300

/**
 * The bot's Forgejo REST client. A refusal throws status and path only: the response body can echo text an attacker
 * wrote (a PR comment, a branch name) into logs and briefs.
 */
export function forgejo(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch) {
  const api = `${baseUrl.replace(/\/+$/, '')}/api/v1`
  const repoPath = (repo: string) => {
    if (!REPO.test(repo)) throw new Error(`not a repository: ${repo}`)
    return `/repos/${repo}`
  }
  const call = async (method: string, path: string, what: string, body?: unknown, accept = 'application/json'): Promise<Response> => {
    const headers: Record<string, string> = { Authorization: `token ${token}`, Accept: accept }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetchImpl(`${api}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) })
    if (!res.ok) throw new Error(`Forgejo refused ${what}: HTTP ${res.status}`)
    return res
  }
  const getJson = async (path: string, what: string): Promise<unknown> => (await call('GET', path, what)).json()
  const send = async (method: string, path: string, what: string, body: unknown): Promise<void> => {
    await call(method, path, what, body)
  }
  // Every page of a list, keeping on while a page is full; `stop` ends early.
  async function paged(path: string, what: string, stop?: (item: any) => boolean): Promise<any[]> {
    const out: any[] = []
    const sep = path.includes('?') ? '&' : '?'
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await getJson(`${path}${sep}limit=${PAGE}&page=${page}`, what)
      if (!Array.isArray(batch)) throw new Error(`Forgejo did not list ${what}`)
      for (const item of batch) {
        out.push(item)
        if (stop?.(item)) return out
      }
      if (batch.length < PAGE) return out
    }
    throw new Error(`Forgejo listed more than ${MAX_PAGES * PAGE} items for ${what}`)
  }

  async function failedJobLog(repo: string, sha: string): Promise<string> {
    const base = repoPath(repo)
    const unavailable = (why: string) => `CI log unavailable: ${why}`
    try {
      // The status's target_url uses the web route's run index and job position, not API ids, so go through the Actions API.
      const runs = (await getJson(`${base}/actions/runs?head_sha=${encodeURIComponent(sha)}&limit=${PAGE}`, 'the CI runs')) as any
      const list: any[] = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : []
      const forSha = list.filter(r => r?.commit_sha === undefined || r.commit_sha === sha)
      if (!forSha.length) return unavailable(`no CI run for ${sha}`)
      for (const run of forSha) {
        const jobs = (await getJson(`${base}/actions/runs/${Number(run.id)}/jobs`, 'the CI jobs')) as any
        const job = (Array.isArray(jobs) ? jobs : jobs?.jobs ?? []).find((j: any) => j?.status === 'failure')
        if (!job) continue
        const log = await (await call('GET', `${base}/actions/jobs/${Number(job.id)}/logs`, 'the CI job log', undefined, 'text/plain')).text()
        const lines = log.replace(/\n+$/, '').split('\n')
        return lines.slice(-LOG_LINES).join('\n')
      }
      return unavailable(`no failed job for ${sha}`)
    } catch (e) {
      return unavailable(e instanceof Error ? e.message : String(e))
    }
  }

  return {
    /** A file's content at a ref. */
    async raw(repo: string, path: string, ref: string): Promise<string> {
      const encoded = path.split('/').map(encodeURIComponent).join('/')
      return (await call('GET', `${repoPath(repo)}/raw/${encoded}?ref=${encodeURIComponent(ref)}`, `the file ${path}`, undefined, 'text/plain')).text()
    },
    async openPulls(repo: string, author: string): Promise<{ number: number; headSha: string; branch: string }[]> {
      const pulls = await paged(`${repoPath(repo)}/pulls?state=open`, 'the open pull requests')
      return pulls
        .filter(p => p?.user?.login === author)
        .map(p => ({ number: Number(p.number), headSha: String(p.head?.sha), branch: String(p.head?.ref) }))
    },
    async pull(repo: string, n: number): Promise<{ state: 'open' | 'closed' | 'merged'; headSha: string; mergeSha: string | null }> {
      const p = (await getJson(`${repoPath(repo)}/pulls/${n}`, 'the pull request')) as any
      return { state: p.merged ? 'merged' : p.state === 'open' ? 'open' : 'closed', headSha: String(p.head?.sha), mergeSha: p.merge_commit_sha ?? null }
    },
    async reviews(repo: string, n: number): Promise<ReviewView[]> {
      const reviews = await paged(`${repoPath(repo)}/pulls/${n}/reviews`, 'the reviews')
      return reviews.map(r => ({ id: Number(r.id), user: String(r.user?.login), state: r.state, commitId: String(r.commit_id), body: String(r.body ?? ''), submittedAt: r.submitted_at, dismissed: Boolean(r.dismissed) }))
    },
    /** A review's inline comments. Forgejo has no `line`: `position` is the new side's line, `original_position` an outdated one's. */
    async reviewComments(repo: string, n: number, reviewId: number): Promise<{ path: string; line: number; body: string }[]> {
      const comments = await paged(`${repoPath(repo)}/pulls/${n}/reviews/${Number(reviewId)}/comments`, 'the review comments')
      return comments.map(c => ({ path: String(c.path ?? ''), line: Number(c.position) || Number(c.original_position) || 0, body: String(c.body ?? '') }))
    },
    async comments(repo: string, n: number): Promise<CommentView[]> {
      const comments = await paged(`${repoPath(repo)}/issues/${n}/comments`, 'the comments')
      return comments.map(c => ({ user: String(c.user?.login), body: String(c.body ?? ''), createdAt: c.created_at }))
    },
    /** The newest status for the required check's context. */
    async check(repo: string, sha: string): Promise<PrView['check']> {
      const found = (await paged(`${repoPath(repo)}/commits/${encodeURIComponent(sha)}/statuses?sort=recentupdate`, 'the commit statuses', s => s?.context === REQUIRED_CHECK)).find(s => s?.context === REQUIRED_CHECK)
      if (!found) return 'missing'
      return found.status === 'success' || found.status === 'failure' || found.status === 'error' ? found.status : 'pending'
    },
    /** The last 300 lines of the failing job's log, or a note on why there is none. */
    failedJobLog,
    async createPull(repo: string, branch: string, title: string, body: string): Promise<number> {
      const res = await call('POST', `${repoPath(repo)}/pulls`, 'the new pull request', { base: 'main', head: branch, title, body })
      return Number(((await res.json()) as any).number)
    },
    async merge(repo: string, n: number, headSha: string): Promise<void> {
      await send('POST', `${repoPath(repo)}/pulls/${n}/merge`, 'the merge', { Do: 'rebase', delete_branch_after_merge: true, head_commit_id: headSha })
    },
    async requestReview(repo: string, n: number, login: string): Promise<void> {
      await send('POST', `${repoPath(repo)}/pulls/${n}/requested_reviewers`, 'the review request', { reviewers: [login] })
    },
    async comment(repo: string, n: number, body: string): Promise<void> {
      await send('POST', `${repoPath(repo)}/issues/${n}/comments`, 'the comment', { body })
    },
    async close(repo: string, n: number): Promise<void> {
      await send('PATCH', `${repoPath(repo)}/pulls/${n}`, 'closing the pull request', { state: 'closed' })
    },
  }
}
