// Composer advisories that site-overview reports and the bot's own `composer audit` doesn't. The audit decides what gets
// fixed; the rest is probably a false positive in site-overview, which Olli is told once.
import type { Advisory } from './audit.ts'
import { parseComposer } from './findings.ts'
import { DAY, commitOf, messageOf, type ImageCtx } from './image-run.ts'
import { tagOf } from './rollout.ts'
import { OWNER } from './sites.ts'

/** Judges only sites audited in this run whose data in site-overview is fresh. */
export async function checkComposer(ctx: ImageCtx, json: string): Promise<void> {
  const { deps, dry, report, audits } = ctx
  const { findings, fresh } = parseComposer(json, [...audits.keys()], deps.now())
  for (const site of audits.keys()) if (!fresh.includes(site)) deps.log(`${site}: site-overview's Composer findings are stale; not compared with the audit`)
  ctx.covers.push(key => {
    const [what, site] = key.split('|')
    return what === 'unconfirmed' && fresh.includes(site)
  })
  const differs = new Map<string, string | null>()
  for (const { site, package: name, id } of findings.filter(f => fresh.includes(f.site))) {
    const found = audits.get(site)!.filter(a => a.package === name)
    // `unparsed:` marks one whose version range site-overview couldn't read.
    if (found.some(a => [a.advisoryId, a.cve].includes(id.replace(/^unparsed:/, '')))) continue
    const key = `unconfirmed|${site}|${name}|${id}`
    ctx.open.add(key)
    const line = `${site}: site-overview reports ${id} in ${name}, but composer audit doesn't`
    // drupal.org and Packagist number the same advisory differently, so this may be one the audit does report.
    if (found.length) deps.log(`${line}; it does report ${found.map(a => a.advisoryId).join(', ')} there, which may be the same`)
    // site-overview reads the deployed commit, so its data may be from before the bot's own change.
    else if (deps.seen.packagesTouched(site, new Date(deps.now().getTime() - DAY)).has(name)) deps.log(`${line}; the bot changed that package lately, so it may be old data`)
    else {
      if (!differs.has(site)) differs.set(site, await lockDiffers(ctx, site))
      const other = differs.get(site)
      if (other) {
        deps.log(`${line}; ${other}, so the finding may be right`)
        continue
      }
      const known = deps.images.state.wasTold(key, 'unconfirmed')
      deps.log(`${line}${known ? ' (already told)' : ''}`)
      if (known && !dry) continue
      ctx.told.push({ key, what: 'unconfirmed' })
      report.flagged.push(`${line}: probably a false positive in site-overview${known ? ' (already told)' : ''}`)
    }
  }
}

/**
 * Why the audit of main says nothing about what the site runs; null when both have the same lock file. The files are
 * compared, since CI's own commit after each build makes main's head differ from the running one all the time.
 */
async function lockDiffers(ctx: ImageCtx, repo: string): Promise<string | null> {
  const { sites, forgejo, images } = ctx.deps
  try {
    const sha = commitOf(tagOf(images.siteImage(sites.find(s => s.repo === repo)!)))
    if (!sha) return "the site's image names no commit"
    const [running, main] = await Promise.all([sha, 'main'].map(ref => forgejo.file(`${OWNER}/${repo}`, 'composer.lock', ref)))
    return running === main ? null : 'the site runs another composer.lock than main has'
  } catch (e) {
    return `what the site runs can't be read (${messageOf(e)})`
  }
}
