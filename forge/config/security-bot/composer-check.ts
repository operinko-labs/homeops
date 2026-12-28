// Composer advisories that site-overview reports and the bot's own `composer audit` doesn't. The audit decides what gets
// fixed; the rest is probably a false positive in site-overview, which Olli is told once.
import type { Advisory } from './audit.ts'
import { parseComposer } from './findings.ts'
import { DAY, type ImageCtx } from './image-run.ts'

/** Judges only sites audited in this run whose data in site-overview is fresh. */
export function checkComposer(ctx: ImageCtx, json: string): void {
  const { deps, dry, report, audits } = ctx
  const { findings, fresh } = parseComposer(json, [...audits.keys()], deps.now())
  for (const site of audits.keys()) if (!fresh.includes(site)) deps.log(`${site}: site-overview's Composer findings are stale; not compared with the audit`)
  ctx.covers.push(key => {
    const [what, site] = key.split('|')
    return what === 'unconfirmed' && fresh.includes(site)
  })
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
      const known = deps.images.state.wasTold(key, 'unconfirmed')
      deps.log(`${line}${known ? ' (already told)' : ''}`)
      if (known && !dry) continue
      ctx.told.push({ key, what: 'unconfirmed' })
      report.flagged.push(`${line}: probably a false positive in site-overview${known ? ' (already told)' : ''}`)
    }
  }
}
