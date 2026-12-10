import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TOOLS, findFiles, grep, handle, listDir } from './repo-tools.ts'
import { decide } from './vendor/antigravity/cli/policy.ts'
import { rulesOf } from './vendor/antigravity/cli/run.ts'

// A small repository: what agy's review worktree looks like.
function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-tools-')))
  const files: Record<string, string> = {
    'src/a.ts': "import { x } from './b.js'\nexport const Foo = x + 1\n",
    'src/b.js': 'export const x = 41\n',
    'README.md': '# Readme\nSee docs.\n',
    'docs/guide.md': '# Guide\nimport nothing here\n',
    'many.txt': Array.from({ length: 300 }, (_, i) => `line ${i} match`).join('\n') + '\n',
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const git = (...args: string[]) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, `git ${args.join(' ')}`)
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init')
  return root
}
const root = repo()

test('grep finds a regular expression, as path:line:text', () => {
  assert.match(grep(root, { pattern: 'export const \\w+ = x' }), /^src\/a\.ts:2:export const Foo = x \+ 1$/m)
})

test('grep narrows by glob and by path', () => {
  const ts = grep(root, { pattern: 'import', glob: '*.ts' })
  assert.match(ts, /src\/a\.ts:1:/)
  assert.doesNotMatch(ts, /docs\/guide\.md/)
  const docs = grep(root, { pattern: 'import', path: 'docs' })
  assert.match(docs, /docs\/guide\.md:2:/)
  assert.doesNotMatch(docs, /src\/a\.ts/)
})

test('grep ignores case on request, and says when nothing matches', () => {
  assert.match(grep(root, { pattern: 'readme', ignore_case: true }), /README\.md:1:/)
  assert.equal(grep(root, { pattern: 'no-such-text-anywhere' }), 'No matches.')
})

test('grep cuts long results and says how to narrow them', () => {
  const out = grep(root, { pattern: 'match', max_results: 20 })
  assert.equal(out.split('\n').filter(line => line.startsWith('many.txt:')).length, 20)
  assert.match(out, /more lines cut/)
})

test('grep refuses paths outside the repository and pathspec magic', () => {
  for (const path of ['..', '../x', '/etc', 'src/../..', ':(top)src', 'C:\\Windows']) {
    assert.throws(() => grep(root, { pattern: 'x', path }), /inside the repository|relative/, path)
  }
  assert.throws(() => grep(root, { pattern: 'x', glob: '../*.ts' }), /inside the repository|relative/)
})

test('grep reports a bad regular expression', () => {
  assert.throws(() => grep(root, { pattern: '(' }), /grep failed/)
})

test('find_files lists tracked files matching a glob', () => {
  assert.deepEqual(findFiles(root, { glob: '*.md' }).split('\n'), ['README.md', 'docs/guide.md'])
  assert.equal(findFiles(root, { glob: 'docs/*.md' }), 'docs/guide.md')
  assert.equal(findFiles(root, { glob: '*.rs' }), 'No files.')
})

test('list_dir lists a folder, folders marked with /, without .git', () => {
  assert.deepEqual(listDir(root, {}).split('\n'), ['README.md', 'docs/', 'many.txt', 'src/'])
  assert.deepEqual(listDir(root, { path: 'src' }).split('\n'), ['a.ts', 'b.js'])
  assert.throws(() => listDir(root, { path: '..' }), /inside the repository|relative/)
})

test('list_dir does not follow a symlink out of the repository', t => {
  try {
    symlinkSync(tmpdir(), join(root, 'out'), 'dir')
  } catch {
    t.skip('no symlinks here')
    return
  }
  assert.throws(() => listDir(root, { path: 'out' }), /inside the repository/)
})

test('handle answers MCP initialize, tools/list and tools/call', () => {
  const init: any = handle(root, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })
  assert.equal(init.result.protocolVersion, '2025-11-25')
  assert.ok(init.result.capabilities.tools)
  const list: any = handle(root, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.deepEqual(list.result.tools.map((tool: any) => tool.name), ['grep', 'find_files', 'list_dir'])
  const call: any = handle(root, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'find_files', arguments: { glob: '*.js' } } })
  assert.deepEqual(call.result, { content: [{ type: 'text', text: 'src/b.js' }] })
})

test('handle returns tool errors as isError results, and unknown methods as errors', () => {
  const bad: any = handle(root, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_dir', arguments: { path: '..' } } })
  assert.equal(bad.result.isError, true)
  const unknown: any = handle(root, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'run', arguments: {} } })
  assert.equal(unknown.result.isError, true)
  assert.equal((handle(root, { jsonrpc: '2.0', id: 6, method: 'resources/list' }) as any).error.code, -32601)
  assert.equal(handle(root, { jsonrpc: '2.0', method: 'notifications/initialized' }), undefined)
})

test('every tool declares an object input schema', () => {
  for (const tool of TOOLS) assert.equal(tool.inputSchema.type, 'object', tool.name)
})

test('the read-only policy allows only the repo tools, and only when they are on', () => {
  const scope = { cwd: root, readRoots: [root], writeRoots: [] }
  const call = (name: string) => ({ kind: 'other', name, title: `Run ${name}` })
  for (const name of ['mcp_repo_grep', 'mcp_repo_find_files', 'mcp_repo_list_dir']) {
    assert.equal(decide('read-only', { ...scope, repoTools: true }, call(name)).allow, true, name)
    assert.equal(decide('read-only', scope, call(name)).allow, false, `${name} without repo tools`)
  }
  for (const name of ['mcp_repo_run', 'mcp_other_grep', 'run_command']) assert.equal(decide('read-only', { ...scope, repoTools: true }, call(name)).allow, false, name)
  assert.equal(decide('read-only', { ...scope, repoTools: true }, { kind: 'execute', name: 'mcp_repo_grep' }).allow, false)
})

test('the read-only policy allows agy’s call_mcp_tool for the repo tools, and nothing else through it', () => {
  // As agy asked for it on 2026-12-10 (Gemini 4 Neon and Claude Sonnet 5.5 alike): MCP tools are lazy-loaded and
  // called through call_mcp_tool, as an "execute" action, with the server and tool in rawInput.
  const scope = { cwd: root, readRoots: [root], writeRoots: [] }
  const lazy = (server: unknown, tool: unknown) => ({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'call_mcp_tool', args: { Arguments: { pattern: 'x' }, ServerName: server, ToolName: tool }, status: 'pending', kind: 'execute', title: `MCP Tool ${tool}`, rawInput: { Arguments: { pattern: 'x' }, ServerName: server, ToolName: tool } })
  for (const tool of ['grep', 'find_files', 'list_dir']) {
    assert.equal(decide('read-only', { ...scope, repoTools: true }, lazy('repo', tool)).allow, true, tool)
    assert.equal(decide('read-only', scope, lazy('repo', tool)).allow, false, `${tool} without repo tools`)
  }
  for (const [server, tool] of [['repo', 'run'], ['other', 'grep'], ['repo', undefined], [undefined, 'grep']]) {
    assert.equal(decide('read-only', { ...scope, repoTools: true }, lazy(server, tool)).allow, false, `${server}/${tool}`)
  }
  assert.equal(decide('read-only', { ...scope, repoTools: true }, { kind: 'execute', name: 'call_mcp_tool', title: 'MCP Tool grep' }).allow, false, 'no rawInput')
  assert.equal(decide('read-only', { ...scope, repoTools: true }, { ...lazy('repo', 'grep'), name: 'run_command' }).allow, false, 'not call_mcp_tool')
})

test('the read-only rules name the repo tools only when they are on', () => {
  assert.match(rulesOf('read-only', '/w', true), /use the mcp_repo_grep, mcp_repo_find_files and mcp_repo_list_dir tools/)
  assert.doesNotMatch(rulesOf('read-only', '/w'), /mcp_repo/)
})
