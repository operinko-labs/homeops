export interface Advisory { site: string; advisoryId: string; package: string; installed: string; affected: string; title: string; cve: string | null; link: string | null }

interface RawAdvisory { advisoryId: string; packageName: string; affectedVersions: string; title: string; cve?: string | null; link?: string | null }

// `composer audit --no-dev`: installed versions come from `packages` only. An empty result is `[]` or `{}`, so both pass.
export function advisoriesOf(site: string, auditJson: string, lockJson: string): Advisory[] {
  const audit = JSON.parse(auditJson) as { advisories?: Record<string, RawAdvisory[]> | [] }
  const lock = JSON.parse(lockJson) as { packages?: { name: string; version: string }[] }
  const installed = new Map((lock.packages ?? []).map(p => [p.name, p.version]))
  const out: Advisory[] = []
  for (const list of Object.values(audit.advisories ?? {})) {
    for (const a of list) {
      const version = installed.get(a.packageName)
      if (version === undefined) throw new Error(`${site}: ${a.packageName} is not in composer.lock packages`)
      out.push({ site, advisoryId: a.advisoryId, package: a.packageName, installed: version, affected: a.affectedVersions, title: a.title, cve: a.cve || null, link: a.link || null })
    }
  }
  return out
}

export const keyOf = (a: Advisory): string => `${a.site}|${a.advisoryId}|${a.package}|${a.installed}`
