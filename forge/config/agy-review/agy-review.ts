#!/usr/bin/env node
// agy-review: run in a PR checkout by the agy runner on a review_requested event. Reviews origin/<base>...HEAD
// read-only through antigravity-delegate and posts the result as agy-reviewer: a review that requests changes (any
// P0–P2), asks for a closer look (a COMMENT, when agy says a person must check something it cannot verify) or approves.
// Exit 0 when a review or a "skipped" comment was posted; 1 when a
// failure comment was posted or nothing could be posted.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { briefOf, diffLinesOf, eventOf, findingsOf, forgejo, outcomeComment, reviewOf, type Outcome } from './lib.ts'

const env = process.env
// Node resolves the /usr/local/bin symlink for the main module, so this is /opt/agy-review on the runner.
const delegate = env.AGY_DELEGATE ?? join(import.meta.dirname, 'vendor/antigravity/bin/antigravity-delegate')
const GIT_SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']

function run(cmd: string, args: string[], timeoutMs: number) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs })
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') || (r.error ? String(r.error) : '') }
}

function git(args: string[]) {
  const r = run('git', [...GIT_SAFE, ...args], 300_000)
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().split('\n')[0]}`)
  return r.stdout
}

const posted = () => writeFileSync(join(tmpdir(), `agy-review-posted-${env.GITHUB_RUN_ID ?? 'local'}`), '')

async function main(): Promise<number> {
  const ev = eventOf(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8')))
  const token = readFileSync(env.AGY_REVIEW_TOKEN_FILE ?? '/etc/agy-review/token', 'utf8').trim()
  const api = forgejo(env.GITHUB_SERVER_URL ?? '', token)
  const range = `origin/${ev.base}...${ev.headSha.slice(0, 7)}`
  // An approve or request-changes review replaces the bot's pending request on its own, so a plain re-request works
  // after it. A COMMENT review ("needs a closer look") or a plain comment (failure, quota skip) does not: there the bot
  // removes its own request first ("refused to review"), which Forgejo allows only before it posts. That also leaves
  // no official request holding the merge: the PR waits for a person's approval instead.
  const clear = async () => {
    if (!(await api.clearRequest(ev))) process.stderr.write('agy-review: could not clear its own review request; re-review will need remove + add\n')
  }
  const say = async (o: Outcome, code: number) => {
    await clear()
    await api.postComment(ev, outcomeComment(o, range))
    posted()
    return code
  }
  // Every error from here on ends like any other failure: request removed, comment posted, exit 1, so a plain
  // re-request works and no pending official request holds the merge. If even that fails, the workflow's
  // failure() step does the same.
  try {
    return await review(ev, api, range, clear, say)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`agy-review: ${message}\n`)
    return say({ exit: 1, message }, 1)
  }
}

async function review(
  ev: ReturnType<typeof eventOf>,
  api: ReturnType<typeof forgejo>,
  range: string,
  clear: () => Promise<void>,
  say: (o: Outcome, code: number) => Promise<number>,
): Promise<number> {
  git(['fetch', '--no-tags', 'origin', `${ev.base}:refs/remotes/origin/${ev.base}`])
  const briefFile = join(mkdtempSync(join(tmpdir(), 'agy-review-')), 'brief.md')
  writeFileSync(briefFile, briefOf(ev), { mode: 0o600 })

  // Stream agy's thinking and tool calls into the job log while the delegate runs (it only prints at the end). The
  // watcher writes straight to this process's stdout and is stopped, with its whole process group, once agy is done.
  const watchScript = join(import.meta.dirname, 'agy-watch.sh')
  const watcher = existsSync(watchScript) && !env.AGY_REVIEW_NO_STREAM
    ? spawn(watchScript, ['--next', '--compact'], { stdio: ['ignore', 'inherit', 'ignore'], detached: true })
    : undefined
  const stopWatcher = () => {
    try {
      if (watcher?.pid) process.kill(-watcher.pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
  // A watcher left running would hold the job's output open and hang the job until its timeout.
  process.on('exit', stopWatcher)
  if (watcher) process.stdout.write('agy-review: agy is reviewing; its steps follow.\n')
  const r = run(
    process.execPath,
    [
      delegate, 'run', '--mode', 'read-only', '--role', 'review', '--base', `origin/${ev.base}`, '--brief-file', briefFile, '--minutes', '35', '--json',
      ...(env.AGY_PATH ? ['--agy-path', env.AGY_PATH] : []),
    ],
    40 * 60_000,
  )
  // Let the watcher print the transcript's last lines (it polls once a second) before stopping it.
  if (watcher) await new Promise(resolve => setTimeout(resolve, 2500))
  stopWatcher()
  let task: any
  try {
    task = JSON.parse(r.stdout)
  } catch {
    task = undefined
  }
  const message = task?.error ?? (r.stderr.trim() || r.stdout.trim() || undefined)
  if (r.code !== 0) {
    const o: Outcome = { exit: r.code, status: task?.status, reason: task?.reason, message, refused: task?.refused }
    const skipped = r.code === 1 && String(message ?? '').startsWith("Not started: agy's quota")
    return say(o, skipped ? 0 : 1)
  }

  if (!task?.files?.answer) return say({ exit: 1, message: 'agy finished without an answer.' }, 1)
  const checked = findingsOf(readFileSync(task.files.answer, 'utf8'))
  if ('error' in checked) return say({ exit: 1, message: checked.error }, 1)

  const diff = git(['diff', '-U3', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', `origin/${ev.base}...HEAD`, '--'])
  const result = reviewOf(checked.findings, diffLinesOf(diff), { ...checked.meta, invalid: checked.invalid, range, model: task.executedModel ?? task.model })
  if (result.event === 'COMMENT') await clear()
  await api.postReview(ev, result)
  posted()
  return 0
}

main().then(
  code => (process.exitCode = code),
  error => {
    process.stderr.write(`agy-review: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  },
)
