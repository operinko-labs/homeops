import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// lib.test.ts never imports agy-review.ts, and `node --check` does not compile a .ts module: only loading it does. Run
// with no arguments, it loads, refuses the arguments, and touches nothing (the token is read only after them).
test('agy-review.ts loads: a module that does not compile fails every review', () => {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, 'agy-review.ts')], { encoding: 'utf8', timeout: 30_000 })
  assert.doesNotMatch(r.stderr, /SyntaxError|ReferenceError|TypeError/, r.stderr)
  assert.match(r.stderr, /^agy-review: /m)
  assert.equal(r.status, 1)
})
