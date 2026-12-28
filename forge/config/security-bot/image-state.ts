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
/** An image that failed to roll out in a namespace, at the ref that failed. */
export interface Hold { namespace: string; image: string; ref: string; why: string }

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
      CREATE TABLE IF NOT EXISTS image_holds (namespace TEXT NOT NULL, image TEXT NOT NULL, ref TEXT NOT NULL, why TEXT NOT NULL, PRIMARY KEY (namespace, image));
      CREATE TABLE IF NOT EXISTS image_told (key TEXT PRIMARY KEY, what TEXT NOT NULL);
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

  /** All the namespaces or none: a half-written hold would let a chart change through. */
  hold(namespaces: string[], image: string, ref: string, why: string): void {
    const put = this.db.prepare('INSERT OR REPLACE INTO image_holds (namespace, image, ref, why) VALUES (?, ?, ?, ?)')
    this.db.exec('BEGIN')
    try {
      for (const namespace of namespaces) put.run(namespace, image, ref, why)
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }

  /** The open holds, one per namespace and image. */
  holds(): Hold[] {
    const rows = this.db.prepare('SELECT namespace, image, ref, why FROM image_holds ORDER BY namespace, image').all()
    return rows.map((r) => ({ ...r }) as unknown as Hold)
  }

  /** The holds among `namespaces`: a change that reaches any of them waits. */
  held(namespaces: string[]): Hold[] { return this.holds().filter((h) => namespaces.includes(h.namespace)) }

  release(namespace: string, image: string): void {
    this.db.prepare('DELETE FROM image_holds WHERE namespace = ? AND image = ?').run(namespace, image)
  }

  /**
   * `what` is the outcome's kind and reason. It has to read the same from run to run (no dates, no counters), or the
   * finding is named in every summary.
   */
  wasTold(key: string, what: string): boolean {
    return this.db.prepare('SELECT 1 FROM image_told WHERE key = ? AND what = ?').get(key, what) !== undefined
  }

  /** For after the summary has gone out: marked before, a failed send would silence the finding for good. */
  markTold(entries: { key: string; what: string }[]): void {
    const put = this.db.prepare('INSERT OR REPLACE INTO image_told (key, what) VALUES (?, ?)')
    for (const { key, what } of entries) put.run(key, what)
  }

  /**
   * Forgets what was said about findings that went away, so one that comes back is named again. `covers` says which
   * keys `open` speaks for: one it can't judge (a stale source, the other lane's) is kept.
   */
  forgetGone(open: Iterable<string>, covers: (key: string) => boolean): void {
    const still = new Set(open)
    const drop = this.db.prepare('DELETE FROM image_told WHERE key = ?')
    for (const { key } of this.db.prepare('SELECT key FROM image_told').all() as { key: string }[]) {
      if (covers(key) && !still.has(key)) drop.run(key)
    }
  }
}
