#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// try-fix: one fix attempt end to end, by hand. As root on the bot's LXC:
//   sudo -u secbot node --disable-warning=ExperimentalWarning /opt/security-bot/try-fix.ts <site> <git-ref>
// It clones the site at <git-ref> (a commit or a branch), audits it, runs the pipeline and the gate, and prints the
// diff, the PR title and the body. It writes nothing to Forgejo or the seen log, and its checkout cannot push.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { prBodyOf, prTitleOf, scanBrief } from './brief.ts'
import { SITES } from './sites.ts'
import { CWD, assertUser, attemptFix, secret, tryFixDeps } from './workspace.ts'

async function main(argv: string[]): Promise<number> {
  process.chdir(CWD) // sudo keeps the caller's working directory, which secbot (so its podman) may not enter
  const [repo, ref, ...rest] = argv
  const site = SITES.find(s => s.repo === repo)
  if (!site || !ref || rest.length) throw new Error(`usage: try-fix <site> <git-ref>; sites: ${SITES.map(s => s.repo).join(', ')}`)
  assertUser('secbot')
  const deps = tryFixDeps(secret('forgejo-token'))
  const advisories = await deps.audit(site, ref)
  if (!advisories.length) {
    process.stdout.write(`${site.repo} at ${ref}: composer audit is clean, nothing to fix.\n`)
    return 0
  }
  const r = await attemptFix(site, ref, scanBrief(site, advisories), deps)
  if (r.kind !== 'fixed') {
    process.stdout.write(r.kind === 'usage-limit' ? 'Stopped at the Claude usage limit.\n' : `cannot-fix: ${r.reason}\n`)
    return 1
  }
  process.stdout.write(`${r.checkout.diff()}\n--- title\n${prTitleOf(r.moves, advisories)}\n--- body\n${prBodyOf(advisories, r.moves, r.rationale)}\n`)
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(c => process.exit(c), e => { process.stderr.write(`try-fix: ${e instanceof Error ? e.message : String(e)}\n`); process.exit(1) })
}
