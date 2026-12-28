// What the image lane remembers, in tables of its own in the bot's state database.
import { DatabaseSync } from 'node:sqlite'

export interface ImagePr {
  pin: string; repo: string; number: number; branch: string; state: 'pr-open' | 'flagged' | 'merged' | 'closed'
  pushedHead: string; pushedAt: string; openedAt: string; agyRerequestedFor: string | null; mergeRefusedFor?: string
  ref: string; keys: string[] // the new image ref, and the findings it is meant to clear
  mergedSha: string | null; mergedAt: string | null; verifiedAt: string | null
}
/** A pushed branch whose pull request isn't recorded yet: enough to open or adopt it. */
export interface PendingImagePush { branch: string; head: string; pin: string; ref: string; keys: string[] }
export interface Hold { namespace: string; why: string }
export type ToldKind = 'no-fix' | 'ask-olli'

export class ImageState {
  private db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    // SeenLog has the same file open: wait for its writes rather than fail on them.
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS image_prs (repo TEXT NOT NULL, number INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (repo, number));
      CREATE TABLE IF NOT EXISTS image_pending (repo TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS image_rebuilds (pin TEXT PRIMARY KEY, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS image_holds (namespace TEXT PRIMARY KEY, why TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS image_told (key TEXT NOT NULL, kind TEXT NOT NULL, why TEXT NOT NULL, PRIMARY KEY (key, kind, why));
    `)
  }

  close(): void { this.db.close() }

  private prs(): ImagePr[] {
    return (this.db.prepare('SELECT json FROM image_prs').all() as { json: string }[]).map((r) => JSON.parse(r.json) as ImagePr)
  }

  openPr(repo: string): ImagePr | undefined {
    return this.prs()
      .filter((p) => p.repo === repo && (p.state === 'pr-open' || p.state === 'flagged'))
      .sort((a, b) => b.openedAt.localeCompare(a.openedAt))[0]
  }

  savePr(rec: ImagePr): void {
    this.db.prepare('INSERT OR REPLACE INTO image_prs (repo, number, json) VALUES (?, ?, ?)').run(rec.repo, rec.number, JSON.stringify(rec))
  }

  unverified(): ImagePr[] { return this.prs().filter((p) => p.state === 'merged' && p.verifiedAt === null) }

  pending(repo: string): PendingImagePush | undefined {
    const row = this.db.prepare('SELECT json FROM image_pending WHERE repo = ?').get(repo) as { json: string } | undefined
    return row ? JSON.parse(row.json) : undefined
  }

  setPending(repo: string, p: PendingImagePush | null): void {
    if (p === null) this.db.prepare('DELETE FROM image_pending WHERE repo = ?').run(repo)
    else this.db.prepare('INSERT OR REPLACE INTO image_pending (repo, json) VALUES (?, ?)').run(repo, JSON.stringify(p))
  }

  rebuiltAt(pinId: string): string | undefined {
    return (this.db.prepare('SELECT at FROM image_rebuilds WHERE pin = ?').get(pinId) as { at: string } | undefined)?.at
  }

  saveRebuild(pinId: string, at: Date): void {
    this.db.prepare('INSERT OR REPLACE INTO image_rebuilds (pin, at) VALUES (?, ?)').run(pinId, at.toISOString())
  }

  hold(namespaces: string[], why: string): void {
    const put = this.db.prepare('INSERT OR REPLACE INTO image_holds (namespace, why) VALUES (?, ?)')
    for (const namespace of namespaces) put.run(namespace, why)
  }

  /** The holds among `namespaces`: a change that reaches any of them waits. */
  held(namespaces: string[]): Hold[] {
    const get = this.db.prepare('SELECT why FROM image_holds WHERE namespace = ?')
    return namespaces.flatMap((namespace) => {
      const row = get.get(namespace) as { why: string } | undefined
      return row ? [{ namespace, why: row.why }] : []
    })
  }

  release(namespace: string): void { this.db.prepare('DELETE FROM image_holds WHERE namespace = ?').run(namespace) }

  /** True once per key, kind and reason, until `forgetGone` drops the key. */
  firstTime(key: string, kind: ToldKind, why: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO image_told (key, kind, why) VALUES (?, ?, ?)').run(key, kind, why).changes === 1
  }

  /**
   * Forgets what was said about findings that went away, so one that comes back is named again. `covers` says which
   * keys `open` speaks for: one it can't judge (a stale source, the other lane's) is kept.
   */
  forgetGone(open: Iterable<string>, covers: (key: string) => boolean): void {
    const still = new Set(open)
    const drop = this.db.prepare('DELETE FROM image_told WHERE key = ?')
    for (const { key } of this.db.prepare('SELECT DISTINCT key FROM image_told').all() as { key: string }[]) {
      if (covers(key) && !still.has(key)) drop.run(key)
    }
  }
}
