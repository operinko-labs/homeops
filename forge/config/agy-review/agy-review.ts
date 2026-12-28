#!/usr/bin/env node
// agy-review: a job on the agy runner runs `sudo -u agy /usr/local/bin/agy-review [--job-failed|--drop-request]
// <owner>/<repo> <pr> <run id>`. Only the agy user can read the bot token and the Google sign-in, so jobs (whatever a PR
// branch puts in them) never see either. The job only names the PR: its base and head come from Forgejo's API, and the
// code from a fetch of refs/pull/<n>/head into agy's own repository cache, so nothing the job writes reaches the review.
//
// Review mode reviews origin/<base>...<head> read-only through antigravity-delegate and posts the result as
// agy-reviewer: request changes (any P0–P2, or agy's "request_changes"), a closer look (COMMENT, or an approval that
// says so when the bot's earlier "Changes required" would hold the merge again), or approve (only on agy's explicit
// "approve"). Exit 0 when a review or a "skipped" comment was posted; 1 when a failure comment was posted
// or nothing could be posted.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { FALLBACK_MODEL, REVIEWER, ownRulesIn, delegateResultOf, argsOf, briefOf, diffLinesOf, fetchUntil, findingsOf, forgejo, outcomeComment, prOf, reviewOf, type Outcome, type PrEvent } from './lib.ts'

const FORGEJO = 'https://forgejo.vaderrp.com'
const TOKEN_FILE = '/etc/agy-review/token'
// sudo resets the environment: take HOME from the password database, and give it to every child (git, the delegate,
// agy), so agy and its sign-in are found under agy's own home.
const HOME = userInfo().homedir
process.env.HOME = HOME
const delegate = join(import.meta.dirname, 'vendor/antigravity/bin/antigravity-delegate')
const GIT_SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=never']

function run(cmd: string, args: string[], timeoutMs: number, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs, cwd: opts.cwd, env: opts.env ?? process.env })
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') || (r.error ? String(r.error) : '') }
}

/** git in `cwd`; with a token, it authenticates through GIT_CONFIG_* variables, never on a command line others can read. */
function git(cwd: string, args: string[], token?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  if (token) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: token ${token}` })
  const r = run('git', [...GIT_SAFE, ...args], 600_000, { cwd, env })
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().split('\n')[0]}`)
  return r.stdout
}

/** agy's own checkout of the PR head, from Forgejo: the job's files are never read. */
async function checkoutOf(ev: PrEvent, token: string): Promise<string> {
  const dir = join(HOME, 'repos', ev.owner, ev.repo)
  if (!existsSync(join(dir, '.git'))) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    git(dir, ['init', '-q'])
    git(dir, ['remote', 'add', 'origin', `${FORGEJO}/${ev.owner}/${ev.repo}.git`])
  }
  const fetch = () => git(dir, ['fetch', '-q', '--no-tags', '--force', 'origin', `+refs/heads/${ev.base}:refs/remotes/origin/${ev.base}`, `+refs/pull/${ev.index}/head:refs/remotes/origin/pr/${ev.index}`], token)
  const has = () => run('git', [...GIT_SAFE, 'cat-file', '-e', `${ev.headSha}^{commit}`], 60_000, { cwd: dir }).code === 0
  if (!(await fetchUntil(fetch, has, 12, () => new Promise(resolve => setTimeout(resolve, 5000))))) {
    throw new Error(`refs/pull/${ev.index}/head still lacks the pull request's head ${ev.headSha} after a minute`)
  }
  git(dir, ['checkout', '-q', '--detach', '--force', ev.headSha])
  git(dir, ['clean', '-q', '-ffdx'])
  const head = git(dir, ['rev-parse', 'HEAD']).trim()
  if (head !== ev.headSha) throw new Error(`the checkout is at ${head}, not the pull request's head ${ev.headSha}`)
  return dir
}

/** Marks that this run posted its outcome, in agy's own home (a job cannot plant it), for the workflow's fallback. */
const markerOf = (runId: string) => join(HOME, '.agy-review-posted', runId)
const markPosted = (runId: string) => {
  if (!runId) return
  mkdirSync(join(HOME, '.agy-review-posted'), { recursive: true, mode: 0o700 })
  writeFileSync(markerOf(runId), '')
}

async function main(argv: string[]): Promise<number> {
  const args = argsOf(argv)
  const token = readFileSync(TOKEN_FILE, 'utf8').trim()
  const api = forgejo(FORGEJO, token)
  // Enough to address the PR before its details are known (the request and the comment need nothing more).
  const target: PrEvent = { owner: args.owner, repo: args.repo, index: args.index, base: '', headSha: '', title: '', body: '', author: '', reviewer: REVIEWER }
  // An approve or request-changes review replaces the bot's pending request on its own, so a plain re-request works
  // after it. A COMMENT review ("needs a closer look") or a plain comment does not: there the bot removes its own
  // request first ("refused to review"), which Forgejo allows only before it posts. That also leaves no official
  // request holding the merge: the PR waits for a person's approval instead.
  const clear = async () => {
    if (!(await api.clearRequest(target))) process.stderr.write('agy-review: could not clear its own review request; re-review will need remove + add\n')
  }
  const say = async (o: Outcome, range: string, code: number) => {
    await clear()
    await api.postComment(target, outcomeComment(o, range))
    markPosted(args.runId)
    return code
  }

  if (args.mode === 'drop-request') {
    await clear()
    return 0
  }
  if (args.mode === 'job-failed') {
    // The workflow's failure() step: agy-review itself posted nothing for this run, so say the job broke.
    if (existsSync(markerOf(args.runId))) return 0
    return say({ exit: 1, message: 'the job broke before agy-review could report' }, `#${args.index}`, 0)
  }

  // Every error from here on ends like any other failure: request removed, comment posted, exit 1, so a plain
  // re-request works and no pending official request holds the merge.
  try {
    const ev = prOf(args.owner, args.repo, await api.getPull(args.owner, args.repo, args.index))
    return await review(ev, token, api, clear, (o, code) => say(o, `origin/${ev.base}...${ev.headSha.slice(0, 7)}`, code), args.runId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`agy-review: ${message}\n`)
    return say({ exit: 1, message }, `#${args.index}`, 1)
  }
}

async function review(
  ev: PrEvent,
  token: string,
  api: ReturnType<typeof forgejo>,
  clear: () => Promise<void>,
  say: (o: Outcome, code: number) => Promise<number>,
  runId: string,
): Promise<number> {
  const dir = await checkoutOf(ev, token)
  const range = `origin/${ev.base}...${ev.headSha.slice(0, 7)}`
  // On a re-review, agy sees its earlier findings with the replies and resolutions people gave them.
  const threads = await api.getThreads(ev).catch(error => {
    process.stderr.write(`agy-review: earlier findings not read (${error instanceof Error ? error.message : String(error)}); reviewing without them\n`)
    return []
  })
  if (threads.length) process.stdout.write(`agy-review: ${threads.length} earlier finding(s), ${threads.filter(t => t.resolvedBy).length} resolved by a person.\n`)
  const briefFile = join(mkdtempSync(join(tmpdir(), 'agy-review-')), 'brief.md')
  const files = git(dir, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', `origin/${ev.base}...HEAD`, '--']).split('\0').filter(Boolean)
  const diff = git(dir, ['diff', '-U3', '--no-ext-diff', '--ignore-submodules=none', '--no-textconv', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', `origin/${ev.base}...HEAD`, '--'])
  writeFileSync(briefFile, briefOf(ev, threads, files, diff), { mode: 0o600 })

  // Stream agy's thinking and tool calls into the job log while the delegate runs (it only prints at the end). The
  // watcher writes straight to this process's stdout and is stopped, with its whole process group, once agy is done.
  const watcher = spawn(join(import.meta.dirname, 'agy-watch.sh'), ['--next', '--compact'], { stdio: ['ignore', 'inherit', 'ignore'], detached: true })
  const stopWatcher = () => {
    try {
      if (watcher.pid) process.kill(-watcher.pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
  // A watcher left running would hold the job's output open and hang the job until its timeout.
  process.on('exit', stopWatcher)
  process.stdout.write(`agy-review: agy is reviewing ${ev.owner}/${ev.repo}#${ev.index} (${range}); its steps follow.\n`)
  const delegateRun = (model?: string) =>
    run(
      process.execPath,
      // --repo-tools: agy's CLI has no search tools of its own (only read_file, and commands, which read-only refuses).
      [delegate, 'run', '--mode', 'read-only', '--role', 'review', '--base', `origin/${ev.base}`, '--brief-file', briefFile, '--minutes', '35', ...(model ? ['--model', model] : []), '--repo-tools', join(import.meta.dirname, 'repo-tools.ts'), '--json'],
      40 * 60_000,
      { cwd: dir },
    )
  let r = delegateRun()
  let ran = delegateResultOf(r)
  const quota: string[] = []
  // Gemini's quota spent: the third-party models have their own, so review with one of them rather than skip.
  if (ran.quotaRefused) {
    quota.push(String(ran.message))
    process.stdout.write(`agy-review: ${ran.message}\nagy-review: reviewing with ${FALLBACK_MODEL} instead, on agy's quota for third-party models.\n`)
    r = delegateRun(FALLBACK_MODEL)
    ran = delegateResultOf(r)
  }
  // Let the watcher print the transcript's last lines (it polls once a second) before stopping it.
  await new Promise(resolve => setTimeout(resolve, 2500))
  stopWatcher()

  const { task, message } = ran
  if (r.code !== 0) {
    const o: Outcome = { exit: r.code, status: task?.status, reason: task?.reason, message, refused: task?.refused, ...(ran.quotaRefused ? { quota: [...quota, String(message)] } : {}) }
    return say(o, ran.quotaRefused ? 0 : 1)
  }

  if (!task?.files?.answer) return say({ exit: 1, message: 'agy finished without an answer.' }, 1)
  const checked = findingsOf(readFileSync(task.files.answer, 'utf8'))
  if ('error' in checked) return say({ exit: 1, message: checked.error }, 1)

  // A closer look approves instead when removing the request would bring the bot's earlier "Changes required" back.
  const rejectionStands = await api.rejectionStands(ev).catch(error => {
    process.stderr.write(`agy-review: earlier verdicts not read (${error instanceof Error ? error.message : String(error)}); a closer look stays a comment\n`)
    return false
  })
  const result = reviewOf(checked.findings, diffLinesOf(diff), { ...checked.meta, invalid: checked.invalid, earlier: threads, rejectionStands, ownRules: ownRulesIn(files), range, model: task.executedModel ?? task.model })
  if (result.event === 'COMMENT') await clear()
  await api.postReview(ev, result)
  markPosted(runId)
  return 0
}

main(process.argv.slice(2)).then(
  code => (process.exitCode = code),
  error => {
    process.stderr.write(`agy-review: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  },
)
