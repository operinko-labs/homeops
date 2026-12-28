export type Step =
  | { do: 'bump'; next: string; clears: string[]; stays: string[] } // ids of deployed findings
  | { do: 'rebuild'; why: string }
  | { do: 'wait'; why: string } // someone else's fix, or one already made, has yet to arrive
  | { do: 'ask-olli'; why: string }
  | { do: 'no-fix' }

export interface Facts {
  deployed: Set<string> // ids the findings name, without a package
  // `package|id` members: a Scan's `os` and `lang` together, or `<product>|<id>` for a runtime's NVD answers.
  pinned: Set<string>
  candidate: Set<string> | null // null: no other image to move to
  next: string
  rebuildable: boolean // a lab-images pin: always; a site: only when no deployed CVE is in `pinned`; else never
  lastRebuild: string | null // ISO time
  builtElsewhere: boolean // the pinned image is one of ours, so its own lab-images finding drives the fix
  fixedUpstream: boolean // some finding has a fixed version
  newerBranch: string | null
  langOnly: boolean // every remaining finding is in an app's own packages
}

const DAY_MS = 24 * 3600 * 1000

const idOf = (member: string) => member.slice(member.lastIndexOf('|') + 1)
const idsIn = (members: Set<string>) => new Set([...members].map(idOf))
const named = (member: string) => `${idOf(member)} in ${member.slice(0, member.lastIndexOf('|'))}`

/** The first step that helps with an image's findings. Later runs look again and take the next one. */
export function decide(f: Facts, now: Date): Step {
  const pinnedIds = idsIn(f.pinned)
  const inPin = [...f.deployed].filter((id) => pinnedIds.has(id)).sort()

  if (f.candidate) {
    // Only what the pinned image has can be cleared by replacing it: the rest comes from a layer on top.
    const next = idsIn(f.candidate)
    const clears = inPin.filter((id) => !next.has(id))
    if (clears.length > 0) {
      // Per package, so a CVE that spreads to another package counts too.
      const added = [...f.candidate].filter((m) => !f.pinned.has(m)).sort()
      if (added.length > 0) return { do: 'ask-olli', why: `${f.next} clears ${clears.join(', ')} but adds ${added.map(named).join(', ')}` }
      return { do: 'bump', next: f.next, clears, stays: [...f.deployed].filter((id) => next.has(id)).sort() }
    }
  }

  const ownImageDrives = f.builtElsewhere && inPin.length > 0
  // Before the rebuild and the rollout: neither changes a lock file, so they'd repeat or wait for ever.
  if (f.langOnly && !ownImageDrives) return { do: 'ask-olli', why: 'waiting for lock-file support' }

  if (inPin.length === 0 && !f.rebuildable) return { do: 'wait', why: 'the pinned image is already fixed, its rollout is not done' }
  if (f.fixedUpstream && f.rebuildable) {
    return f.lastRebuild && now.getTime() - Date.parse(f.lastRebuild) < DAY_MS
      ? { do: 'wait', why: `rebuilt at ${f.lastRebuild}, at most one rebuild a day` }
      : { do: 'rebuild', why: 'fixed upstream, and no newer image has the fix' }
  }
  if (ownImageDrives) return { do: 'wait', why: 'the fix comes with a new build of our own base image' }
  if (f.newerBranch) return { do: 'ask-olli', why: `nothing on this branch fixes it; a newer branch exists: ${f.newerBranch}` }
  return { do: 'no-fix' }
}
