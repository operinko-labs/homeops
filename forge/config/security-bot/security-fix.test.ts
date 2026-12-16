import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { argsOf, claudeArgsOf, exitCodeOf, LIMITS, runBounded, stdinOf, usageLimitHit } from './security-fix.ts'

const W = '/var/lib/security-bot/work/x'
const flag = (a: string[], name: string) => a[a.indexOf(name) + 1]
const tools = (a: string[], name: string) => flag(a, name).split(',')
const rule = (tool: string, p: string) => `${tool}(/${W}${p})` // `//` = absolute path in a permission rule

test('argsOf accepts a stage, a known model and a workdir under the work root', () => {
  assert.deepEqual(argsOf(['coordinator', 'claude-opus-5-5', W]), { stage: 'coordinator', model: 'claude-opus-5-5', workdir: W })
})

test('argsOf rejects anything else', () => {
  assert.throws(() => argsOf(['planner', 'claude-opus-5-5', W]))
  assert.throws(() => argsOf(['toString', 'claude-opus-5-5', W]))
  assert.throws(() => argsOf(['coordinator', 'claude-haiku-1', W]))
  assert.throws(() => argsOf(['coordinator', 'claude-opus-5-5', '/tmp/x']))
  assert.throws(() => argsOf(['coordinator', 'claude-opus-5-5', '/var/lib/security-bot/work']))
  assert.throws(() => argsOf(['coordinator', 'claude-opus-5-5', '/var/lib/security-bot/work/../../x']))
  assert.throws(() => argsOf(['coordinator', 'claude-opus-5-5']))
  assert.throws(() => argsOf(['coordinator', 'claude-opus-5-5', W, 'extra']))
})

const readOnly = [rule('Read', '/**'), rule('Edit', '/out/**'), 'Bash(sbx --ro:*)']
const expected = {
  coordinator: readOnly,
  reviewer: readOnly,
  implementer: [rule('Read', '/**'), rule('Edit', '/repo/composer.json'), rule('Edit', '/repo/composer.lock'), rule('Edit', '/out/**'), 'Bash(sbx:*)'],
}

test('each stage has exactly its allow list and its flags', () => {
  for (const [s, model, turns] of [['coordinator', 'claude-opus-5-5', '30'], ['reviewer', 'claude-opus-5-5', '30'], ['implementer', 'claude-sonnet-5-5', '40']] as const) {
    const a = claudeArgsOf(s, model, W)
    assert.deepEqual(tools(a, '--allowed-tools'), expected[s], s)
    assert.equal(flag(a, '--model'), model)
    assert.equal(flag(a, '--max-turns'), turns)
    assert.ok(a.includes('--strict-mcp-config') && a.includes('-p'))
    assert.equal(flag(a, '--mcp-config'), '{"mcpServers":{}}')
    assert.equal(flag(a, '--permission-mode'), 'dontAsk')
    assert.equal(flag(a, '--output-format'), 'json')
  }
})

test('no stage has a bare file tool or any host git, and only the implementer edits the manifest', () => {
  for (const s of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const allowed = tools(claudeArgsOf(s, 'claude-opus-5-5', W), '--allowed-tools')
    for (const t of ['Read', 'Grep', 'Glob', 'Edit', 'Write']) assert.ok(!allowed.includes(t), `${s} has bare ${t}`)
    assert.ok(!allowed.some(t => /git|^Write/.test(t)), s)
    assert.equal(allowed.some(t => /composer\.(json|lock)/.test(t)), s === 'implementer', s)
  }
})

test('every stage disallows web and subagent tools and appends its own prompt', () => {
  for (const s of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const a = claudeArgsOf(s, 'claude-opus-5-5', W)
    assert.deepEqual(tools(a, '--disallowed-tools'), ['WebFetch', 'WebSearch', 'Task', 'Agent'])
    assert.match(flag(a, '--append-system-prompt-file'), new RegExp(`prompts[\\\\/]${s}\\.md$`))
  }
})

test('usageLimitHit matches the limit messages and not ordinary errors', () => {
  assert.equal(usageLimitHit('{"type":"result","is_error":true,"result":"Claude AI usage limit reached|1765900800"}'), true)
  assert.equal(usageLimitHit('{"type":"result","is_error":true,"result":"You\'ve hit your limit · resets 3pm"}'), true)
  assert.equal(usageLimitHit('Claude AI usage limit reached'), true)
  assert.equal(usageLimitHit('{"is_error":true,"result":"API Error: 500"}'), false)
})

test('usageLimitHit reads JSON output only through is_error and a string result', () => {
  assert.equal(usageLimitHit('{"is_error":false,"subtype":"success","result":"Bumped it; the docs mention a usage limit"}'), false)
  assert.equal(usageLimitHit('{"is_error":true,"result":{"message":"usage limit reached"}}'), false)
  assert.equal(usageLimitHit('{"is_error":true,"error":"Claude AI usage limit reached"}'), false)
  assert.equal(usageLimitHit('{"result":"Claude AI usage limit reached"}'), false)
  assert.equal(usageLimitHit('"Claude AI usage limit reached"'), false)
  assert.equal(usageLimitHit('Error: Claude AI usage limit reached\n'), true)
})

test('exitCodeOf judges success from the JSON alone: is_error false and subtype success', () => {
  assert.equal(exitCodeOf('{"type":"result","subtype":"success","is_error":false,"result":"done"}'), 0)
  assert.equal(exitCodeOf('{"type":"result","subtype":"error_max_turns","is_error":false}'), 1)
  assert.equal(exitCodeOf('{"is_error":false,"result":"no subtype"}'), 1)
  assert.equal(exitCodeOf('{"is_error":true,"result":"API Error: 500"}'), 1)
  assert.equal(exitCodeOf('{"is_error":true,"result":"hit your limit"}'), 2)
  assert.equal(exitCodeOf(''), 1)
  assert.equal(exitCodeOf('Error: something'), 1)
  assert.equal(exitCodeOf('{"result":"no is_error field"}'), 1)
})

test('stdinOf orders brief, findings, instruction and names each stage output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-'))
  mkdirSync(join(dir, 'out'))
  writeFileSync(join(dir, 'brief.md'), 'BRIEF')
  const without = stdinOf('coordinator', dir)
  assert.ok(without.startsWith('BRIEF\n\n') && !without.includes('FINDINGS'))
  writeFileSync(join(dir, 'findings.md'), 'FINDINGS')
  const s = stdinOf('coordinator', dir)
  assert.ok(s.indexOf('BRIEF') < s.indexOf('FINDINGS') && s.indexOf('FINDINGS') < s.indexOf('out/plan.json'))
  assert.match(s, /out\/plan\.md/)
  assert.match(stdinOf('implementer', dir), /out\/result\.json/)
  assert.match(stdinOf('reviewer', dir), /out\/review\.json/)
})

test('runBounded: a timeout kills the whole process group, not only the child', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-'))
  // The shell backgrounds a grandchild (as claude's tool calls would), prints its pid, then waits on it.
  const t0 = Date.now()
  const r = await runBounded('sh', ['-c', 'sleep 30 & echo $!; wait'], { cwd: dir, env: { PATH: process.env.PATH }, input: '', ms: 300 })
  assert.ok(Date.now() - t0 < 5000, `returned after ${Date.now() - t0} ms: the grandchild held stdout open`)
  assert.equal(r.finished, false)
  const pid = Number(r.stdout.trim())
  assert.ok(pid > 0)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the backgrounded grandchild outlived the timeout')
})

test('runBounded: a command that finishes returns its stdout', { skip: process.platform === 'win32' }, async () => {
  const r = await runBounded('sh', ['-c', 'cat'], { cwd: tmpdir(), env: { PATH: process.env.PATH }, input: 'hello', ms: 5000 })
  assert.deepEqual(r, { finished: true, stdout: 'hello' })
})
