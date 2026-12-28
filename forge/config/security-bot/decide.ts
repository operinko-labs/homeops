export type Step =
  | { do: 'bump'; next: string; clears: string[]; stays: string[] } // ids of deployed findings
  | { do: 'rebuild'; why: string }
  | { do: 'wait'; why: string } // someone else's fix, or one already made, has yet to arrive
  | { do: 'ask-olli'; why: string }
  | { do: 'no-fix' }

export interface Facts {
  deployed: Set<string> // ids the findings name, without a package
  // Every finding of that image from both sources, as `package|id`: a Scan's `os` and `lang`, and `<product>|<id>` for
  // each of its runtimes' NVD answers. With one source left out, a bump could add a CVE that nobody sees.
  pinned: Set<string>
  candidate: Set<string> | null // null: no other image to move to
  next: string
  rebuildable: boolean // a lab-images pin: always; a site: only when no deployed CVE is in `pinned`; else never
  lastRebuild: string | null // ISO time
  rebuildsTried: number // the bot's rebuilds for this finding that rolled out while the CVE stayed
  builtElsewhere: boolean // the pinned image is one of ours, so its own lab-images finding drives the fix
  fixedUpstream: boolean // some finding has a fixed version
  newerBranch: string | null
  langOnly: boolean // every remaining finding is in an app's own packages
  composerOnly?: boolean // and all of those are Composer's
}

const DAY_MS = 24 * 3600 * 1000
const MAX_REBUILDS = 2

const idOf = (member: string) => member.slice(member.lastIndexOf('|') + 1)
const idsIn = (members: Set<string>) => new Set([...members].map(idOf))
const named = (member: string) => `${idOf(member)} in ${member.slice(0, member.lastIndexOf('|'))}`

// `8.6` of `8.6.1-fpm-alpine`: a patch release is no news about the branch.
const branchOf = (tag: string) => tag.match(/^v?\d+\.\d+/)?.[0] ?? tag

/**
 * The first step that helps with an image's findings. Later runs look again and take the next one. A `why` tells
 * whether Olli has heard it already, so it holds nothing that changes by itself: no date, digest or count.
 */
export function decide(f: Facts, now: Date): Step {
  if (f.deployed.size === 0) throw new Error('decide: no deployed findings')
  const rebuiltAt = f.lastRebuild === null ? null : Date.parse(f.lastRebuild)
  if (Number.isNaN(rebuiltAt)) throw new Error('decide: lastRebuild is not a time')

  const pinnedIds = idsIn(f.pinned)
  const inPin = [...f.deployed].filter((id) => pinnedIds.has(id)).sort()

  if (f.candidate) {
    // Only what the pinned image has can be cleared by replacing it: the rest comes from a layer on top.
    const next = idsIn(f.candidate)
    const clears = inPin.filter((id) => !next.has(id))
    if (clears.length > 0) {
      // Per package, so a CVE that spreads to another package counts too.
      const added = [...f.candidate].filter((m) => !f.pinned.has(m)).sort()
      if (added.length > 0) return { do: 'ask-olli', why: `a newer image clears ${clears.join(', ')} but adds ${added.map(named).join(', ')}` }
      return { do: 'bump', next: f.next, clears, stays: [...f.deployed].filter((id) => next.has(id)).sort() }
    }
  }

  if (inPin.length === 0 && !f.rebuildable) return { do: 'wait', why: 'the pinned image is already fixed, its rollout is not done' }

  const ownImageDrives = f.builtElsewhere && inPin.length > 0
  // Before the rebuild, which doesn't change a lock file.
  if (f.composerOnly && !ownImageDrives) return { do: 'wait', why: "it is in the site's own Composer packages, which the Composer lane looks after" }
  if (f.langOnly && !ownImageDrives) return { do: 'ask-olli', why: 'waiting for lock-file support' }

  const rebuildsFailed = f.rebuildsTried >= MAX_REBUILDS
  if (f.fixedUpstream && f.rebuildable && !rebuildsFailed) {
    return rebuiltAt !== null && now.getTime() - rebuiltAt < DAY_MS
      ? { do: 'wait', why: 'rebuilt less than a day ago' }
      : { do: 'rebuild', why: 'fixed upstream, and no newer image has the fix' }
  }
  if (ownImageDrives) return { do: 'wait', why: 'the fix comes with a new build of our own base image' }
  if (f.newerBranch) return { do: 'ask-olli', why: `nothing on this branch fixes it; a newer branch exists: ${branchOf(f.newerBranch)}` }
  if (f.fixedUpstream && rebuildsFailed) return { do: 'ask-olli', why: 'a fix exists upstream, but rebuilding did not clear it' }
  return { do: 'no-fix' }
}
