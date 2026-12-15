import { test } from 'node:test'
import assert from 'node:assert/strict'
import { argsOf, claudeArgsOf, exitCodeOf, LIMITS, usageLimitHit } from './security-fix.ts'

const W = '/var/lib/security-bot/work/x'
const flag = (a: string[], name: string) => a[a.indexOf(name) + 1]
const tools = (a: string[], name: string) => flag(a, name).split(',')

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

test('the reviewer reads and inspects but has no Edit and no unscoped Write', () => {
  const a = claudeArgsOf('reviewer', 'claude-opus-5-5', W)
  assert.equal(flag(a, '--model'), 'claude-opus-5-5')
  assert.equal(flag(a, '--max-turns'), '30')
  assert.ok(a.includes('--strict-mcp-config'))
  assert.equal(flag(a, '--mcp-config'), '{"mcpServers":{}}')
  assert.equal(flag(a, '--permission-mode'), 'dontAsk')
  assert.equal(flag(a, '--output-format'), 'json')
  assert.ok(a.includes('-p'))
  const allowed = tools(a, '--allowed-tools')
  for (const t of ['Read', 'Grep', 'Glob', 'Bash(sbx --ro:*)']) assert.ok(allowed.includes(t), t)
  assert.ok(!allowed.includes('Edit') && !allowed.includes('Write'))
  assert.ok(!allowed.some(t => t.startsWith('Edit') || t === 'Bash(sbx:*)'))
  assert.ok(allowed.includes(`Write(/${W}/out/**)`))
})

test('the implementer adds edits and the full sandbox', () => {
  const allowed = tools(claudeArgsOf('implementer', 'claude-sonnet-5-5', W), '--allowed-tools')
  for (const t of ['Edit', 'Write', 'Bash(sbx:*)', 'Bash(git diff:*)', 'Bash(git status:*)']) assert.ok(allowed.includes(t), t)
  assert.equal(flag(claudeArgsOf('implementer', 'claude-sonnet-5-5', W), '--max-turns'), '40')
})

test('every stage disallows web and subagent tools and appends its own prompt', () => {
  for (const s of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const a = claudeArgsOf(s, 'claude-opus-5-5', W)
    assert.deepEqual(tools(a, '--disallowed-tools'), ['WebFetch', 'WebSearch', 'Task'])
    assert.match(flag(a, '--append-system-prompt-file'), new RegExp(`prompts[\\\\/]${s}\\.md$`))
  }
})

test('usageLimitHit matches the limit messages and not ordinary errors', () => {
  assert.equal(usageLimitHit('{"type":"result","is_error":true,"result":"Claude AI usage limit reached|1765900800"}'), true)
  assert.equal(usageLimitHit('{"type":"result","is_error":true,"result":"You\'ve hit your limit · resets 3pm"}'), true)
  assert.equal(usageLimitHit('Claude AI usage limit reached'), true)
  assert.equal(usageLimitHit('{"is_error":true,"result":"API Error: 500"}'), false)
})

test('exitCodeOf judges success from the JSON alone', () => {
  assert.equal(exitCodeOf('{"type":"result","is_error":false,"result":"done"}'), 0)
  assert.equal(exitCodeOf('{"is_error":true,"result":"API Error: 500"}'), 1)
  assert.equal(exitCodeOf('{"is_error":true,"result":"hit your limit"}'), 2)
  assert.equal(exitCodeOf(''), 1)
  assert.equal(exitCodeOf('Error: something'), 1)
  assert.equal(exitCodeOf('{"result":"no is_error field"}'), 1)
})
