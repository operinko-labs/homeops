// What the image lane remembers, in tables of its own in the bot's state database.
import { DatabaseSync } from 'node:sqlite'

export interface ImagePr {
  pin: string; repo: string; number: number; branch: string; state: 'pr-open' | 'flagged' | 'merged' | 'closed'
  pushedHead: string; pushedAt: string; openedAt: string; agyRerequestedFor: string | null; mergeRefusedFor?: string
  ref: string; keys: string[] // the new image ref, and the findings it is meant to clear
  critical?: boolean // it clears a critical CVE, so it doesn't wait for another site to go first
  from: string // the ref it replaces
  namespaces: string[] // where the image ran before the merge: only there can a rollout be seen
  mergedSha: string | null; mergedAt: string | null
  verifiedAt: string | null // when the rollout was judged in every namespace, well or badly
  failedSince?: Record<string, string> // per namespace, since when its rollout has looked failed: failing pods, or its time is up
  settled?: string[] // the namespaces already judged
  failures?: Record<string, string> // what went wrong, per namespace; '' for a build that gave no image
  chart?: string // a chart pin's Chart.yaml on main when the pull request was made
  closedAt?: string // closed by a person while it was still current: declined
  outdated?: string // why main has overtaken it, once the bot said so there
  merging?: string // when a merge was asked for whose outcome isn't known yet
}
/**
 * A branch whose pull request isn't recorded yet: enough to open or adopt it. Written before the commit, so that a run
 * that dies in between leaves no branch nobody knows of; `head` is '' until the commit's answer is in.
 */
export interface PendingImagePush { branch: string; head: string; pin: string; ref: string; keys: string[]; critical?: boolean; from: string; chart?: string; title: string; body: string }
/** An image that left a namespace unhealthy, and the ref that did. */
export interface Hold { namespace: string; image: string; ref: string; why: string }
/** The newest rebuild the bot started for a pin. */
export interface Rebuild {
  pin: string; keys: string[] // the findings it is meant to clear
  at: string; run: number | null // null: Forgejo hasn't confirmed the start
  before: string // for a site: the tag that ran before
  state: 'started' | 'built' | 'done' | 'failed' // built: a site's image exists, its rollout isn't judged yet
  builtAt?: string; failedSince?: string
  why?: string; rollout?: true // a failure's reason, and whether it broke a site
}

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
      CREATE TABLE IF NOT EXISTS image_rebuild_runs (pin TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS image_tries (key TEXT PRIMARY KEY, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS image_waits (key TEXT PRIMARY KEY, why TEXT NOT NULL, since TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS image_holds (namespace TEXT NOT NULL, image TEXT NOT NULL, ref TEXT NOT NULL, why TEXT NOT NULL, PRIMARY KEY (namespace, image));
      CREATE TABLE IF NOT EXISTS image_told (key TEXT PRIMARY KEY, what TEXT NOT NULL);
    `)
  }

  close(): void { this.db.close() }

  private atOnce(write: () => void): void {
    this.db.exec('BEGIN')
    try {
      write()
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }

  prs(): ImagePr[] {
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

  /** Merges that may have landed: only reading the pull request again tells. */
  merging(): ImagePr[] { return this.prs().filter((p) => (p.state === 'pr-open' || p.state === 'flagged') && p.merging) }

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

  /** For before Forgejo is asked: a run that dies in between must not start a second one the same day. */
  startRebuild(r: Rebuild): void {
    this.atOnce(() => {
      this.db.prepare('INSERT OR REPLACE INTO image_rebuilds (pin, at) VALUES (?, ?)').run(r.pin, r.at)
      this.saveRebuild(r)
    })
  }

  saveRebuild(r: Rebuild): void {
    this.db.prepare('INSERT OR REPLACE INTO image_rebuild_runs (pin, json) VALUES (?, ?)').run(r.pin, JSON.stringify(r))
  }

  rebuilds(): Rebuild[] {
    return (this.db.prepare('SELECT json FROM image_rebuild_runs ORDER BY pin').all() as { json: string }[]).map((r) => JSON.parse(r.json) as Rebuild)
  }

  rebuild(pinId: string): Rebuild | undefined { return this.rebuilds().find((r) => r.pin === pinId) }

  /** Counts the rebuild for the findings it didn't clear, and saves `r` or, when there is nothing left to tell, drops it. */
  settleRebuild(r: Rebuild | null, uncleared: string[], pinId = r!.pin): void {
    const count = this.db.prepare('INSERT INTO image_tries (key, n) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET n = n + 1')
    this.atOnce(() => {
      for (const key of uncleared) count.run(key)
      if (r) this.saveRebuild(r)
      else this.db.prepare('DELETE FROM image_rebuild_runs WHERE pin = ?').run(pinId)
    })
  }

  /** The bot's rebuilds that didn't clear the finding. */
  rebuildsTried(key: string): number {
    return (this.db.prepare('SELECT n FROM image_tries WHERE key = ?').get(key) as { n: number } | undefined)?.n ?? 0
  }

  /** Since when the finding has waited for this same reason; undefined when it hasn't. */
  waitedSince(key: string, why: string): string | undefined {
    return (this.db.prepare('SELECT since FROM image_waits WHERE key = ? AND why = ?').get(key, why) as { since: string } | undefined)?.since
  }

  saveWait(key: string, why: string, now: Date): void {
    if (this.waitedSince(key, why) === undefined) this.db.prepare('INSERT OR REPLACE INTO image_waits (key, why, since) VALUES (?, ?, ?)').run(key, why, now.toISOString())
  }

  clearWait(key: string): void { this.db.prepare('DELETE FROM image_waits WHERE key = ?').run(key) }

  /** All the namespaces or none: a half-written hold would let a chart change through. */
  hold(namespaces: string[], image: string, ref: string, why: string): void {
    const put = this.db.prepare('INSERT OR REPLACE INTO image_holds (namespace, image, ref, why) VALUES (?, ?, ?, ?)')
    this.atOnce(() => { for (const namespace of namespaces) put.run(namespace, image, ref, why) })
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
   * Forgets what was said about findings that went away, so one that comes back is named again, and drops their waits
   * and rebuild counts. `covers` says which keys `open` speaks for: one it can't judge (a stale source, the other
   * lane's) is kept.
   */
  forgetGone(open: Iterable<string>, covers: (key: string) => boolean): void {
    const still = new Set(open)
    for (const table of ['image_told', 'image_waits', 'image_tries']) {
      const drop = this.db.prepare(`DELETE FROM ${table} WHERE key = ?`)
      for (const { key } of this.db.prepare(`SELECT key FROM ${table}`).all() as { key: string }[]) {
        if (covers(key) && !still.has(key)) drop.run(key)
      }
    }
  }
}
