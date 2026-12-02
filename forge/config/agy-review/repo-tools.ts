#!/usr/bin/env node
// repo-tools: a small MCP server (stdio) that gives agy the search tools its CLI lacks. agy 1.5's own tools are
// read_file and run_command, and the read-only policy refuses every command, so without these agy could only read files
// it already knew the names of. Run as `node repo-tools.ts <folder>` by antigravity-delegate (`--repo-tools`); agy
// names the tools mcp_repo_grep, mcp_repo_find_files and mcp_repo_list_dir, and the delegate's policy allows those
// three by name. Each one stays inside <folder> by itself: relative paths only, no `..`, no git pathspec magic, realpath
// checked, and git runs without a shell, hooks or fsmonitor.
import { spawnSync } from 'node:child_process'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const GIT = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=never', '-c', 'core.quotePath=false']
const MAX_LINE = 300
const DEFAULT_RESULTS = 100
const MAX_RESULTS = 500

const resultsOf = (value: unknown) => (Number.isInteger(value) && (value as number) > 0 ? Math.min(value as number, MAX_RESULTS) : DEFAULT_RESULTS)

export const TOOLS = [
  {
    name: 'grep',
    description:
      'Search the tracked files of the repository under review for a Perl-compatible regular expression (git grep -P). Returns path:line:text lines; with context, context lines read path-line-text.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Perl-compatible regular expression.' },
        path: { type: 'string', description: 'Folder or file to search, relative to the repository root. Default: the whole repository.' },
        glob: { type: 'string', description: 'Only files matching this glob: a file name glob such as *.ts, or a path glob such as server/**/*.ts.' },
        ignore_case: { type: 'boolean' },
        context: { type: 'integer', minimum: 0, maximum: 5, description: 'Lines of context around each match.' },
        max_results: { type: 'integer', minimum: 1, maximum: MAX_RESULTS, description: `Most output lines to return (default ${DEFAULT_RESULTS}).` },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'find_files',
    description: 'List the tracked files of the repository under review whose path matches a glob (*.ts matches in every folder; docs/*.md only in docs).',
    inputSchema: {
      type: 'object',
      properties: {
        glob: { type: 'string', description: 'A file name glob such as package.json or *.test.ts, or a path glob such as server/**/routes/*.ts.' },
        max_results: { type: 'integer', minimum: 1, maximum: MAX_RESULTS, description: `Most paths to return (default ${DEFAULT_RESULTS}).` },
      },
      required: ['glob'],
    },
  },
  {
    name: 'list_dir',
    description: 'List a folder of the repository under review; folders end in /.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Folder relative to the repository root. Default: the root.' } },
    },
  },
]

const outside = (what: string) => new Error(`${what} must be relative and inside the repository`)

/** A path or glob as given, relative to the root: no absolute path, no `..` segment, no git pathspec magic. */
function relOf(value: unknown, what: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' || value.includes('\0')) throw new Error(`${what} must be a string`)
  const text = value.trim()
  if (isAbsolute(text) || text.startsWith('/') || text.startsWith('\\') || text.startsWith(':') || /^[a-zA-Z]:/.test(text)) throw outside(what)
  if (text.split(/[\\/]/).includes('..')) throw outside(what)
  return text.replace(/^(\.\/)+/, '').replace(/^\.$/, '')
}

/** The real path of a path inside the root, refused when it leads out of it (a symlink, say) or does not exist. */
function realOf(root: string, rel: string, what: string): string {
  const base = realpathSync(root)
  let real: string
  try {
    real = realpathSync(join(base, rel))
  } catch {
    throw new Error(`no such ${what}: ${rel}`)
  }
  const back = relative(base, real)
  if (back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back)) throw outside(what)
  return real
}

/** git's pathspec for a glob, under a folder: a glob without a / matches in every folder. */
const globSpec = (glob: string, under = '') => `:(glob)${under ? `${under}/` : ''}${glob.includes('/') ? '' : '**/'}${glob}`

function git(root: string, args: string[]) {
  const r = spawnSync('git', [...GIT, ...args], { cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new Error(`${args[0]} timed out; narrow it with path or glob`)
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: (r.stderr ?? '').trim() }
}

/** Lines cut to a readable width, at most `max` of them, with a note on what was left out. */
function capped(lines: string[], max: number, hint: string): string {
  const shown = lines.slice(0, max).map(line => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line))
  if (lines.length > max) shown.push(`… ${lines.length - max} more lines cut; ${hint}`)
  return shown.join('\n')
}

const linesOf = (text: string) => text.split('\n').filter(line => line !== '')

export function grep(root: string, input: Record<string, unknown>): string {
  const pattern = input.pattern
  if (typeof pattern !== 'string' || pattern === '') throw new Error('pattern is required')
  const path = relOf(input.path, 'path')
  const glob = relOf(input.glob, 'glob')
  if (path) realOf(root, path, 'path')
  const spec = glob ? [globSpec(glob, path)] : path ? [`:(literal)${path}`] : []
  const context = Number.isInteger(input.context) ? Math.max(0, Math.min(5, input.context as number)) : 0
  const r = git(root, ['grep', '-n', '-I', '--no-color', '-P', ...(input.ignore_case === true ? ['-i'] : []), ...(context ? [`-C${context}`] : []), '-e', pattern, '--', ...spec])
  if (r.code === 1 && !r.stderr) return 'No matches.'
  if (r.code !== 0) throw new Error(`grep failed: ${r.stderr.split('\n')[0]}`)
  return capped(linesOf(r.stdout), resultsOf(input.max_results), 'narrow the search with path or glob, or a closer pattern')
}

export function findFiles(root: string, input: Record<string, unknown>): string {
  const glob = relOf(input.glob, 'glob')
  if (!glob) throw new Error('glob is required')
  const r = git(root, ['ls-files', '--', globSpec(glob)])
  if (r.code !== 0) throw new Error(`find_files failed: ${r.stderr.split('\n')[0]}`)
  const files = linesOf(r.stdout)
  return files.length ? capped(files, resultsOf(input.max_results), 'narrow the glob') : 'No files.'
}

export function listDir(root: string, input: Record<string, unknown>): string {
  const dir = realOf(root, relOf(input.path, 'path'), 'path')
  if (!statSync(dir).isDirectory()) throw new Error(`not a folder: ${String(input.path)}`)
  const names = readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.name !== '.git')
    .map(entry => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort()
  return names.length ? capped(names, MAX_RESULTS, 'list a subfolder') : '(empty)'
}

const RUN: Record<string, (root: string, input: Record<string, unknown>) => string> = { grep, find_files: findFiles, list_dir: listDir }

/** The reply to one MCP JSON-RPC message; none for a notification. */
export function handle(root: string, message: any): object | undefined {
  if (message?.id === undefined || message?.id === null) return undefined
  const reply = (result: object) => ({ jsonrpc: '2.0', id: message.id, result })
  switch (message.method) {
    case 'initialize':
      return reply({ protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'agy-review-repo-tools', version: '1' } })
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({ tools: TOOLS })
    case 'tools/call': {
      const name = message.params?.name
      const run = typeof name === 'string' && Object.hasOwn(RUN, name) ? RUN[name] : undefined
      const args = message.params?.arguments && typeof message.params.arguments === 'object' ? message.params.arguments : {}
      try {
        if (!run) throw new Error(`no tool ${String(name)}`)
        return reply({ content: [{ type: 'text', text: run(root, args) }] })
      } catch (error) {
        return reply({ content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true })
      }
    }
    default:
      return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `${String(message.method)} is not offered` } }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const root = process.argv[2] ?? ''
  if (!isAbsolute(root) || !statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write('usage: repo-tools.ts <absolute folder>\n')
    process.exit(2)
  }
  createInterface({ input: process.stdin }).on('line', line => {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`)
      return
    }
    const reply = handle(root, message)
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`)
  })
}
