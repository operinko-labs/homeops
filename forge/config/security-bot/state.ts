import { DatabaseSync } from 'node:sqlite'
import { keyOf, type Advisory } from './audit.ts'

export type FindingState = 'pr-open' | 'flagged' | 'merged' | 'handed-off' | 'no-fix'
export interface PrRecord {
  site: string; number: number; branch: string; state: 'pr-open' | 'flagged' | 'merged' | 'closed'
  fixRounds: number; agyRerequestedFor: string | null; pushedHead: string; pushedAt: string; openedAt: string
  mergedSha: string | null; rolloutChecked: boolean
  mergedAt?: string
  packages?: string[] // what the PR moves in the lock file
  merging?: string // when a merge was asked for whose outcome isn't known yet
}

// A finding handed off to a person stays quiet for 30 days. One with no fix is tried again at the next scan after 12
// hours: a patched release can come out any day, and the summary names it again each time it still has none.
const HANDED_OFF_QUIET_MS = 30 * 86400000
const NO_FIX_QUIET_MS = 12 * 3600000

export class SeenLog {
  private db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS findings (key TEXT PRIMARY KEY, site TEXT NOT NULL, state TEXT NOT NULL, at TEXT NOT NULL, pr INTEGER, reason TEXT);
      CREATE TABLE IF NOT EXISTS prs (site TEXT NOT NULL, number INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (site, number));
      CREATE TABLE IF NOT EXISTS runs (day TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pending (site TEXT PRIMARY KEY, json TEXT NOT NULL);
    `)
  }

  close(): void { this.db.close() }

  due(advisories: Advisory[], now: Date): Advisory[] {
    const get = this.db.prepare('SELECT state, at FROM findings WHERE key = ?')
    return advisories.filter(a => {
      const row = get.get(keyOf(a)) as { state: FindingState; at: string } | undefined
      if (!row) return true
      if (row.state === 'merged') return true
      if (row.state === 'handed-off') return now.getTime() - Date.parse(row.at) > HANDED_OFF_QUIET_MS
      if (row.state === 'no-fix') return now.getTime() - Date.parse(row.at) > NO_FIX_QUIET_MS
      return false
    })
  }

  mark(keys: string[], state: FindingState, now: Date, detail: { pr?: number; reason?: string } = {}): void {
    const put = this.db.prepare('INSERT OR REPLACE INTO findings (key, site, state, at, pr, reason) VALUES (?, ?, ?, ?, ?, ?)')
    this.db.exec('BEGIN')
    try {
      for (const key of keys) put.run(key, key.split('|')[0], state, now.toISOString(), detail.pr ?? null, detail.reason ?? null)
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }

  /** The keys a PR still carries: its findings that are pr-open or flagged. */
  openKeysOf(site: string, pr: number): string[] {
    const rows = this.db.prepare("SELECT key FROM findings WHERE site = ? AND pr = ? AND state IN ('pr-open', 'flagged')").all(site, pr) as { key: string }[]
    return rows.map(r => r.key)
  }

  openPr(site: string): PrRecord | undefined {
    const rows = this.db.prepare('SELECT json FROM prs WHERE site = ?').all(site) as { json: string }[]
    return rows.map(r => JSON.parse(r.json) as PrRecord)
      .filter(p => p.state === 'pr-open' || p.state === 'flagged')
      .sort((a, b) => b.openedAt.localeCompare(a.openedAt))[0]
  }

  savePr(rec: PrRecord): void {
    this.db.prepare('INSERT OR REPLACE INTO prs (site, number, json) VALUES (?, ?, ?)').run(rec.site, rec.number, JSON.stringify(rec))
  }

  private allPrs(): PrRecord[] {
    return (this.db.prepare('SELECT json FROM prs').all() as { json: string }[]).map(r => JSON.parse(r.json) as PrRecord)
  }

  unverifiedMerges(): PrRecord[] { return this.allPrs().filter(p => p.state === 'merged' && !p.rolloutChecked) }

  /** Merges that may have landed: only reading the pull request again tells. */
  merging(): PrRecord[] { return this.allPrs().filter(p => (p.state === 'pr-open' || p.state === 'flagged') && p.merging) }

  /** The packages an open PR of the site moves, or one merged after `since` or not rolled out yet. */
  packagesTouched(site: string, since: Date): Set<string> {
    const recent = this.allPrs().filter(p => p.site === site && (p.state === 'pr-open' || p.state === 'flagged'
      || (p.state === 'merged' && (!p.rolloutChecked || !p.mergedAt || Date.parse(p.mergedAt) > since.getTime()))))
    const keys = this.db.prepare('SELECT key FROM findings WHERE site = ? AND pr = ?')
    // The advisories' packages too: an adopted PR has no list of its own.
    return new Set(recent.flatMap(p => [...(p.packages ?? []), ...(keys.all(site, p.number) as { key: string }[]).map(r => r.key.split('|')[2])]))
  }

  pendingPush(site: string): { branch: string; head: string } | undefined {
    const row = this.db.prepare('SELECT json FROM pending WHERE site = ?').get(site) as { json: string } | undefined
    return row ? JSON.parse(row.json) : undefined
  }

  setPendingPush(site: string, p: { branch: string; head: string } | null): void {
    if (p === null) this.db.prepare('DELETE FROM pending WHERE site = ?').run(site)
    else this.db.prepare('INSERT OR REPLACE INTO pending (site, json) VALUES (?, ?)').run(site, JSON.stringify(p))
  }

  scannedOn(dayUtc: string): boolean { return this.db.prepare('SELECT 1 FROM runs WHERE day = ?').get(dayUtc) !== undefined }

  markScanned(dayUtc: string): void { this.db.prepare('INSERT OR IGNORE INTO runs (day) VALUES (?)').run(dayUtc) }

  newPrsOn(site: string, dayUtc: string): number { return this.allPrs().filter(p => p.site === site && p.openedAt.startsWith(dayUtc)).length }
}
