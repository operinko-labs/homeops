import type { CommentView, Gate, PrView, ReviewView } from './rules.ts'

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const PAGE = 50
const MAX_PAGES = 40
const LOG_LINES = 300
const SHA = /^[0-9a-f]{40}$/
// Where Forgejo looks for workflows: the first of these that exists on main, and no other.
const WORKFLOW_DIRS = ['.forgejo/workflows', '.gitea/workflows', '.github/workflows']
const AGY_WORKFLOWS = ['agy-review.yaml', 'agy-review.yml']
const RUN_NOT_DONE = ['unknown', 'waiting', 'blocked', 'running']

/** A required context as Forgejo matches it: `*` stands for any text. Its other glob characters are taken literally. */
const contextPattern = (context: string) => new RegExp(`^${context.split('*').map(s => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('.*')}$`, 's')

class Refusal extends Error {
  status: number
  constructor(what: string, status: number) {
    super(`Forgejo refused ${what}: HTTP ${status}`)
    this.status = status
  }
}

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
    if (!res.ok) throw new Refusal(what, res.status)
    return res
  }
  const getJson = async (path: string, what: string): Promise<unknown> => (await call('GET', path, what)).json()
  const send = async (method: string, path: string, what: string, body: unknown): Promise<void> => {
    await call(method, path, what, body)
  }
  // Every page of a list, keeping on while a page is full.
  async function paged(path: string, what: string): Promise<any[]> {
    const out: any[] = []
    const sep = path.includes('?') ? '&' : '?'
    for (let page = 1; page <= MAX_PAGES; page++) {
      // Past the last item, a pull request's file list answers null instead of [].
      const batch = (await getJson(`${path}${sep}limit=${PAGE}&page=${page}`, what)) ?? (page > 1 ? [] : null)
      if (!Array.isArray(batch)) throw new Error(`Forgejo did not list ${what}`)
      out.push(...batch)
      if (batch.length < PAGE) return out
    }
    throw new Error(`Forgejo listed more than ${MAX_PAGES * PAGE} items for ${what}`)
  }

  const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

  async function rawFile(repo: string, path: string, ref: string): Promise<Response> {
    if (!ref) throw new Error(`no ref to read ${path} at`) // Forgejo would answer with main's
    return call('GET', `${repoPath(repo)}/raw/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, `the file ${path}`, undefined, 'text/plain')
  }

  async function runsAgy(repo: string): Promise<boolean> {
    for (const dir of WORKFLOW_DIRS) {
      let entries: unknown
      try {
        entries = await getJson(`${repoPath(repo)}/contents/${dir}?ref=main`, 'the workflows')
      } catch (e) {
        if (e instanceof Refusal && e.status === 404) continue
        throw e
      }
      if (!Array.isArray(entries)) throw new Error('Forgejo did not list the workflows')
      return entries.some(f => f?.type === 'file' && AGY_WORKFLOWS.includes(f.name))
    }
    return false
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
      return (await rawFile(repo, path, ref)).text()
    },
    /** `raw`, for a file that is written back or judged byte by byte: nothing is replaced or left out in decoding. */
    async file(repo: string, path: string, ref: string): Promise<string> {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await (await rawFile(repo, path, ref)).arrayBuffer())
    },
    /** The branch's head, or null when there is no such branch. */
    async branchHead(repo: string, branch: string): Promise<string | null> {
      let found: any
      try {
        found = await getJson(`${repoPath(repo)}/branches/${encodePath(branch)}`, 'the branch')
      } catch (e) {
        if (e instanceof Refusal && e.status === 404) return null
        throw e
      }
      if (!SHA.test(found?.commit?.id)) throw new Error('Forgejo returned no head for the branch')
      return found.commit.id
    },
    async openPulls(repo: string, author: string): Promise<{ number: number; headSha: string; branch: string }[]> {
      const pulls = await paged(`${repoPath(repo)}/pulls?state=open`, 'the open pull requests')
      return pulls
        .filter(p => p?.user?.login === author)
        .map(p => ({ number: Number(p.number), headSha: String(p.head?.sha), branch: String(p.head?.ref) }))
    },
    async pull(repo: string, n: number): Promise<{ state: 'open' | 'closed' | 'merged'; headSha: string; mergeSha: string | null; mergedAt: string | null; mergedBy: string | null; mergeBase: string; base: string }> {
      const p = (await getJson(`${repoPath(repo)}/pulls/${n}`, 'the pull request')) as any
      return { state: p.merged ? 'merged' : p.state === 'open' ? 'open' : 'closed', headSha: String(p.head?.sha), mergeSha: p.merge_commit_sha ?? null, mergedAt: p.merged_at ?? null, mergedBy: p.merged_by?.login ?? null, mergeBase: String(p.merge_base ?? ''), base: String(p.base?.ref) }
    },
    /** Every path the PR touches. */
    async changedFiles(repo: string, n: number): Promise<string[]> {
      const files = await paged(`${repoPath(repo)}/pulls/${n}/files`, 'the changed files')
      return files.flatMap(f => (f.previous_filename ? [String(f.filename), String(f.previous_filename)] : [String(f.filename)]))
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
    /** What `main` asks of a merge. An answer that can't be read throws: only a gate that is known to be there merges. */
    async gate(repo: string): Promise<Gate> {
      const [main, agy] = await Promise.all([getJson(`${repoPath(repo)}/branches/main`, 'the branch main') as Promise<any>, runsAgy(repo)])
      const contexts = main?.protected === true && main.enable_status_check === true ? main.status_check_contexts ?? [] : []
      if (!Array.isArray(contexts) || contexts.some(c => typeof c !== 'string')) throw new Error("Forgejo did not list main's required checks")
      return { contexts, agy }
    },
    /**
     * The worst newest status among the required contexts: `success` only when each has one and all of them passed.
     * A skipped check counts as pending, though Forgejo would merge on it: it tested nothing. A cancelled run reports
     * `failure`.
     */
    async check(repo: string, sha: string, contexts: string[]): Promise<PrView['check']> {
      // Forgejo keeps every status a context ever had. A status's id counts up per commit, unlike its time, which ties.
      const newest = new Map<string, { id: number; status: string }>()
      for (const s of await paged(`${repoPath(repo)}/commits/${encodeURIComponent(sha)}/statuses?sort=highestindex`, 'the commit statuses')) {
        const seen = newest.get(s.context)
        if (!seen || s.id > seen.id) newest.set(s.context, s)
      }
      const states = contexts.flatMap((context): PrView['check'][] => {
        const pattern = contextPattern(context)
        const found = [...newest].filter(([name]) => pattern.test(name)).map(([, s]) => s.status)
        return found.length ? found.map(s => (s === 'success' || s === 'failure' || s === 'error' ? s : 'pending')) : ['missing']
      })
      return (['error', 'failure', 'missing', 'pending'] as const).find(s => states.includes(s)) ?? (states.length ? 'success' : 'missing')
    },
    /** The last 300 lines of the failing job's log, or a note on why there is none. */
    failedJobLog,
    /**
     * One commit on a new branch from main, replacing files main already has, whole; returns its sha. An existing
     * branch is refused (HTTP 422). A file that changed on main since it was read is overwritten, so the PR's diff
     * still has to be checked.
     */
    async commitFiles(repo: string, branch: string, message: string, files: Record<string, string>): Promise<string> {
      if (!branch || branch === 'main') throw new Error(`not a new branch: ${branch}`) // Forgejo commits to main for either
      if (!Object.keys(files).length) throw new Error('no files to commit')
      const res = await call('POST', `${repoPath(repo)}/contents`, 'the commit', {
        branch: 'main', new_branch: branch, message,
        files: Object.entries(files).map(([path, content]) => ({ operation: 'update', path, content: Buffer.from(content).toString('base64') })),
      })
      const sha = ((await res.json()) as any)?.commit?.sha
      if (!SHA.test(sha)) throw new Error('Forgejo returned no commit')
      return sha
    },
    /** Starts a workflow on main and returns the run's id (not its number in the repo, which the web pages use). */
    async dispatch(repo: string, workflow: string): Promise<number> {
      const res = await call('POST', `${repoPath(repo)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, 'the workflow start', { ref: 'main', return_run_info: true })
      const id = ((await res.json()) as any)?.id
      if (!Number.isInteger(id)) throw new Error('Forgejo returned no run id')
      return id
    },
    /** A cancelled or skipped run is a failure: it built nothing. */
    async runState(repo: string, id: number): Promise<'running' | 'success' | 'failure'> {
      const run = (await getJson(`${repoPath(repo)}/actions/runs/${id}`, 'the CI run')) as any
      return run?.status === 'success' ? 'success' : RUN_NOT_DONE.includes(run?.status) ? 'running' : 'failure'
    },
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
