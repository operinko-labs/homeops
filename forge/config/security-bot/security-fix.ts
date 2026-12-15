// Runs one sandboxed `claude -p` stage: security-fix <stage> <model> <workdir>. Exit 0 done, 2 usage limit, 1 other failure.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MODELS, type Stage } from './pipeline.ts'

export const LIMITS: Record<Stage, { minutes: number; turns: number }> = {
  coordinator: { minutes: 10, turns: 30 },
  implementer: { minutes: 20, turns: 40 },
  reviewer: { minutes: 10, turns: 30 },
}
const WORK_ROOT = '/var/lib/security-bot/work/'
const OUTPUT: Record<Stage, string> = {
  coordinator: 'out/plan.json and out/plan.md',
  implementer: 'out/result.json',
  reviewer: 'out/review.json',
}

export function argsOf(argv: string[]): { stage: Stage; model: string; workdir: string } {
  const [stage, model, workdir, ...rest] = argv
  if (rest.length || !stage || !model || !workdir) throw new Error('usage: security-fix <stage> <model> <workdir>')
  if (!Object.hasOwn(LIMITS, stage)) throw new Error(`unknown stage: ${stage}`)
  if (!(Object.values(MODELS) as string[]).includes(model)) throw new Error(`unknown model: ${model}`)
  if (!workdir.startsWith(WORK_ROOT) || workdir.length === WORK_ROOT.length || workdir.split('/').includes('..')) {
    throw new Error(`workdir must be inside ${WORK_ROOT} and free of '..'`)
  }
  return { stage: stage as Stage, model, workdir }
}

export function claudeArgsOf(stage: Stage, model: string, workdir: string): string[] {
  // Scoped rules only (`//` = absolute path): a bare Read/Grep/Glob/Edit/Write is not confined to the work directory.
  const at = (tool: string, p: string) => `${tool}(/${workdir}${p})`
  const allowed = stage === 'implementer'
    ? [at('Read', '/**'), at('Edit', '/repo/composer.json'), at('Edit', '/repo/composer.lock'), at('Edit', '/out/**'), 'Bash(sbx:*)']
    : [at('Read', '/**'), at('Edit', '/out/**'), 'Bash(sbx --ro:*)']
  return [
    '-p', '--max-turns', String(LIMITS[stage].turns), '--model', model, '--output-format', 'json',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--permission-mode', 'dontAsk',
    '--append-system-prompt-file', join(import.meta.dirname, 'prompts', `${stage}.md`),
    '--allowed-tools', allowed.join(','),
    '--disallowed-tools', 'WebFetch,WebSearch,Task,Agent',
  ]
}

/** The CLI exits 0 on some errors, so the limit is read from the JSON's result text, or the raw output when it isn't JSON. */
export function usageLimitHit(output: string): boolean {
  let text = output
  try {
    const r = JSON.parse(output)?.result
    if (typeof r === 'string') text = r
  } catch { /* not JSON: match the raw output */ }
  return /usage limit|hit your limit/i.test(text)
}

/** Exit code for a finished CLI run, judged from stdout alone. */
export function exitCodeOf(stdout: string): 0 | 1 | 2 {
  let ok = false
  try { const r = JSON.parse(stdout); ok = r?.is_error === false && r?.subtype === 'success' } catch { /* not JSON */ }
  if (ok) return 0
  return usageLimitHit(stdout) ? 2 : 1
}

export function stdinOf(stage: Stage, workdir: string): string {
  const read = (f: string) => (existsSync(join(workdir, f)) ? readFileSync(join(workdir, f), 'utf8') : null)
  const parts = [read('brief.md') ?? '', read('findings.md')].filter((p): p is string => !!p)
  parts.push(`Do your stage's work now. Write your result to ${OUTPUT[stage]} in ${workdir}.`)
  return parts.join('\n\n')
}

async function main(): Promise<number> {
  if (userInfo().username !== 'claude') throw new Error('security-fix must run as the claude user')
  const { stage, model, workdir } = argsOf(process.argv.slice(2))
  const token = readFileSync('/etc/security-bot/claude-token', 'utf8').trim()
  const { homedir, uid } = userInfo()
  const proxy = 'http://192.168.7.34:3128'
  const env = {
    CLAUDE_CODE_OAUTH_TOKEN: token, HTTPS_PROXY: proxy, HTTP_PROXY: proxy,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    SBX_WORKDIR: workdir, HOME: homedir, XDG_RUNTIME_DIR: `/run/user/${uid}`, PATH: '/usr/local/bin:/usr/bin:/bin',
  }
  const child = spawn('claude', claudeArgsOf(stage, model, workdir), { cwd: workdir, env, stdio: ['pipe', 'pipe', 'inherit'] })
  const timer = setTimeout(() => child.kill('SIGKILL'), LIMITS[stage].minutes * 60_000)
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d })
  child.stdin.on('error', () => {})
  child.stdin.end(stdinOf(stage, workdir))
  const code = await new Promise<number | null>(resolve => { child.on('error', () => resolve(null)); child.on('close', resolve) })
  clearTimeout(timer)
  if (code === null || child.signalCode) return 1
  const exit = exitCodeOf(stdout)
  if (exit !== 0) process.stderr.write(`security-fix: ${stage} ended without a result (exit ${exit})\n`)
  return exit
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().then(c => process.exit(c), e => { process.stderr.write(`security-fix: ${e instanceof Error ? e.message : e}\n`); process.exit(1) })
}
