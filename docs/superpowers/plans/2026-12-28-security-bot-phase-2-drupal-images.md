# security-bot phase 2: Drupal images Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A fixable CVE in any image a Drupal site runs is found, fixed, merged and rolled out by the bot, with nobody involved.

**Architecture:** site-overview serves its findings as JSON. The bot gets a second lane beside the Composer one: it maps a finding to the file that pins the image, scans the current and the new image, and opens a pull request that changes only that pin. The Composer lane keeps its code, its database table and its rules. The two lanes share the lock, the merge rules and the summary.

**Tech Stack:** TypeScript on Node 22 (`node --test`), Trivy, Python 3.14 (FastAPI), Forgejo Actions.

**Spec:** `docs/superpowers/specs/2026-12-28-security-bot-every-cve-design.md`. Phase 1 (`2026-12-28-security-bot-phase-1-unblock.md`) comes first.

## Global Constraints

- Start each repo's work from freshly pulled `main`. Every change goes through a pull request on Forgejo.
- Conventional Commits, lowercase description. No AI attribution in commits or pull request text.
- The bot merges only when agy approved the current head and every required check passed on it. In a repo without required checks, protection or an agy workflow it asks Olli instead. Checked on every run.
- An image pull request changes only a tag, a digest and, for charts, the chart's patch version.
- "Allowed" image: same repository and variant, same minor branch.
- No Claude in the image lane. `claude` gets no new access and no new credential.
- Missing or stale findings are an error, never "nothing to do".
- A chart rollout gets 2 hours, a site rollout v1's 45 minutes.
- A finding with no fix, or handed to Olli, is named in one summary only.
- Tests run without Forgejo, Kubernetes, a registry or Claude.

## Review Focus

- `main` moves between the bot's commit and the merge: the gate must compare against the pull request's merge base, and still refuse any other changed line.
- A new image clears one CVE and brings another: no pull request, and Olli hears why.
- The scanner or the registry fails for one image: the other images still get handled, and the run counts as failed.
- A Composer fix and an image fix are both due on one site: they must not merge into the same rollout window.
- A run dies between opening a pull request and recording it: the next run adopts it instead of opening a second.

## Files

In `forge/config/security-bot/`, each with a `.test.ts` beside it:

| File | Responsibility |
|---|---|
| `findings.ts` (new) | read and validate site-overview's JSON |
| `pins.ts` (new) | which file pins which image, how to change it, and the diff gate |
| `registry.ts` (new) | which allowed images exist upstream |
| `scan.ts` (new) | Trivy, and comparing two images |
| `decide.ts` (new) | the routing decision, as a pure function |
| `image-state.ts` (new) | the lane's own database tables |
| `image-run.ts` (new) | the lane: open, merge, verify |
| `forgejo.ts`, `rules.ts`, `rollout.ts`, `security-run.ts`, `notify.ts` | small extensions |

---

### Task 1: site-overview serves its findings

**Files:** (repo `operinko-labs/site-overview`)
- Create: `src/site_overview/web/api.py`
- Modify: `src/site_overview/web/app.py`
- Test: `tests/test_api.py`

**Interfaces:**
- Produces: `GET /bot/findings` →

```json
{"findings": [{"site": "ruoka-admin", "source": "trivy", "component": "nginx:busybox", "id": "CVE-2026-38754",
  "severity": "warning", "affected": "1.37.0-r9", "fixed": "1.37.0-r10",
  "container": "nginx", "image": "harbor.vaderrp.com/operinko-labs/nginx-brotli:alpine-…@sha256:…", "digest": "sha256:…"}],
 "sources": [{"site": "ruoka-admin", "source": "images", "last_success": "2026-12-28T10:10:00+00:00", "interval": 86400}]}
```

- Produces: `GET /bot/nvd?product=php&version=8.5.14` → `{"product": "php", "version": "8.5.14", "cves": ["CVE-…"]}`

- [ ] **Step 1: Write the failing tests,** with `test_web.py`'s `client` fixture as the model: an open alerting `trivy` finding carries its container's image and digest from the inventory snapshot; findings that are resolved, ignored or not alerting are left out; a source that never succeeded has `last_success: null`; a `composer-advisory` finding has null `container`, `image` and `digest`; `/bot/nvd` maps the product to its `cpe` through the runtimes in `sites.yaml`, leaves out ids on the ignore list, and answers 404 for an unknown product and 502 when NVD fails.
- [ ] **Step 2: Run them.** Expected: FAIL with 404.
- [ ] **Step 3: Implement** both as a FastAPI router in `api.py`. `interval` comes from the same source spec `metrics.py` uses. Before startup both answer 503, as `/metrics` does.
- [ ] **Step 4: Run the suite and lint.** Expected: PASS.
- [ ] **Step 5: Commit, open the pull request, merge when green, wait for the new version to run.** `feat: serve open findings and NVD answers as JSON`

### Task 2: Required checks for lab-images and charts

**Files:**
- Create: `.forgejo/workflows/pr.yml` in `operinko-labs/lab-images`
- Create: `.forgejo/workflows/pr.yml` in `operinko-labs/charts`

- [ ] **Step 1: lab-images.** Workflow `PR`, job name `Build changed images`, on `pull_request` with no path filter, so the check always reports. It builds each `<image>/<variant>` directory changed since the merge base with `docker/build-push-action`, `push: false`, `pull: true`. With no changed directory it succeeds.
- [ ] **Step 2: charts.** Workflow `PR`, job name `Lint and render`. For each chart: `helm lint`, `helm template` with every file in `tests/values/sites/`, and `tests/render-test.sh`. Install a pinned mikefarah `yq` v4, checked by sha256. Leave `compat-test.sh` out: it fails on any difference, and an image update is one.
- [ ] **Step 3: Prove each check can fail.** On a throwaway branch, break a Dockerfile and a chart template. Expected: both checks fail. Close those pull requests.
- [ ] **Step 4: Merge both, then require them** on `main`: `PR / Build changed images (pull_request)` and `PR / Lint and render (pull_request)`. Verify with `GET /repos/operinko-labs/<repo>/branches/main`: `enable_status_check` is true and the context is listed.

### Task 3: Started rebuilds get a new tag

**Files:**
- Modify: `.forgejo/workflows/ci.yml` in `leo_cal`, `ruoka-admin` and `ruskonkesateatteri`

- [ ] **Step 1:** In "Generate image tag", for `schedule` and `workflow_dispatch` events, use `sha-<short>-$(date -u +%Y%m%d%H%M)`. Pushes keep `sha-<short>`.
- [ ] **Step 2:** In `leo_cal` and `ruskonkesateatteri`, make "Update K8s manifests" replace a tag with or without the suffix, as ruoka-admin does: `s|tag: sha-[a-f0-9]+(-[0-9]+)?|tag: ${TAG}|g`.
- [ ] **Step 3: Verify after merging,** on ruoka-admin first: start the workflow by hand. Expected: a `[skip ci]` commit with the suffixed tag, and new pods on it.

kyronautopalvelu and medikabalans already put a timestamp in every tag.

### Task 4: agy can judge an image update

**Files:**
- Modify: `forge/config/agy-review/lib.ts`, and its caller that has the diff
- Test: `forge/config/agy-review/lib.test.ts`

**Interfaces:**
- Produces: `imagePinsOnly(diff: string): boolean`; `briefOf(ev, threads, files, diff = '')`

- [ ] **Step 1: Write the failing tests.** `imagePinsOnly` is true when every changed line, old and new, is a Dockerfile `FROM`, a YAML `image:` or `tag:`, or the `version:` of a `Chart.yaml`. It's false for an empty diff, for a `FROM` next to a changed `RUN`, for `version:` in any other file, and for a new or deleted file. `briefOf` contains the new section only when it's true, and never together with the Composer section.
- [ ] **Step 2: Run them.** `node --test 'forge/config/agy-review/*.test.ts'`. Expected: FAIL.
- [ ] **Step 3: Implement,** with this section text:

```
This pull request only changes which image versions are used. Judge what the diff shows:
- the registry, repository and variant of each image are unchanged;
- each version stays in its minor branch, and a dated tag moves forward;
- every changed pin is one the description names, and a chart change also raises the chart's patch version.
Do not use "needs_human" only because the image's contents are not in the diff: the author scanned both images and
checks the rollout. Still use "needs_human" for a new minor or major version, or a change of registry, repository or
variant.
```

- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit, merge, and run `just forge apply-agy-runner`** from a branch rebased on `origin/main`. `feat(agy-review): judge image-only pull requests by their pins`

### Task 5: Give the bot access and a scanner

**Files:**
- Modify: `kubernetes/apps/tools/security-bot/app/rbac.yaml`, `forge/apply-security-bot.sh`, `forge/README.md`

- [ ] **Step 1: RBAC.** Add a Role and RoleBinding in `tools`: `services/proxy`, verb `get`, `resourceNames: ["http:site-overview:8080"]`. The `ruoka` namespace is already covered.
- [ ] **Step 2: Trivy.** Install a pinned release in `apply-security-bot.sh`, checked by sha256, with the same Renovate comment style as Composer's. Its cache is `/var/lib/security-bot/trivy`, owned by `secbot`.
- [ ] **Step 3: Forgejo.** Add `lab-images`, `charts` and `homeops` to the org team `security-bot`, and the `repo.actions: write` unit. Record it under "Manual state" in the README.
- [ ] **Step 4: Merge, let Flux apply, run `just forge apply-security-bot`, and verify on the LXC as `secbot`:**
  - `kubectl --kubeconfig /etc/security-bot/kubeconfig get --raw /api/v1/namespaces/tools/services/http:site-overview:8080/proxy/bot/findings` returns JSON;
  - `trivy image --severity HIGH,CRITICAL --ignore-unfixed harbor.vaderrp.com/operinko-labs/nginx-brotli:alpine` completes;
  - as `claude`, both fail.

### Task 6: Read the findings

**Files:** Create `findings.ts`; modify `rollout.ts`

**Interfaces:**
- Produces: `kubectlRaw(path: string): string` in `rollout.ts`
- Produces: `interface ImageFinding { site: string; source: 'trivy' | 'nvd'; id: string; component: string; container: string; product: string; image: string; fixed: string | null }`
- Produces: `parseFindings(json: string, sites: string[], now: Date): { findings: ImageFinding[]; stale: string[] }`
- Produces: `imageKeyOf(f: ImageFinding): string` → `` `${site}|${container}|${product}|${id}` ``

- [ ] **Step 1: Write the failing tests:** only `trivy` and `nvd` findings on the given sites are returned; `nginx:busybox` splits into container `nginx` and product `busybox`; `images` or `runtimes` older than twice its interval plus an hour, or never polled, appears in `stale` as `ruoka-admin/images`; a listed site with no `sources` entry is stale; malformed JSON, or an id or image outside `[A-Za-z0-9._:/@+-]`, throws.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS). Command for every bot task: `node --disable-warning=ExperimentalWarning --test 'forge/config/security-bot/*.test.ts'`
- [ ] **Step 5: Commit.** `feat(security-bot): read image findings from site-overview`

### Task 7: The pin map and the diff gate

**Files:** Create `pins.ts`

**Interfaces:**
- Produces:

```ts
export interface Pin {
  id: string                       // 'charts/nginx'
  repo: string                     // 'operinko-labs/charts'
  path: string
  image: string                    // repository, no tag
  form: 'from' | 'values' | 'helmrelease'
  chart?: string                   // Chart.yaml whose patch version moves too
  serves: { site: string; container: string }[]
  builtBy?: string                 // the lab-images pin that this image is built from
  workflow?: string                // for lab-images pins: the workflow that rebuilds it
}
export const PINS: Pin[]
export function pinFor(f: ImageFinding): Pin | null
export function refIn(pin: Pin, text: string): string                    // 'tag@sha256:…'; throws unless all uses agree
export function applyPin(pin: Pin, files: Record<string, string>, next: string): Record<string, string>
export function pinDiffProblem(pin: Pin, before: Record<string, string>, after: Record<string, string>, changed: string[]): string | null
```

The map:

| Pins | File | Image | Serves |
|---|---|---|---|
| `<site>/php-fpm`, five | the site's `Dockerfile` | `…/drupal-php-fpm` | container `php-fpm` on that site |
| `charts/nginx`, `charts/dragonfly`, `charts/varnish` | `drupal/values.yaml` | `…/nginx-brotli`, `…/dragonfly`, `wodby/vinyl` | that container on the five sites and on `charts` |
| `homeops/ruoka-nginx` | `kubernetes/apps/ruoka/ruoka/app/helmrelease.yaml` | `…/nginx-unprivileged` | container `app` on `ruoka-admin` |
| `lab-images/<image>`, four | `<image>/<variant>/Dockerfile` | its upstream image | that container on `lab-images` |

- [ ] **Step 1: Write the failing tests:** each pin's `refIn` reads today's real file (copy the eleven files into fixtures); both `FROM` lines in nginx-brotli's Dockerfile change together, and disagreeing ones throw; `applyPin` on charts moves `0.13.7` to `0.13.8`; everything outside the pin stays byte for byte the same; a finding on an unknown container gives `null`. `pinDiffProblem` accepts exactly what `applyPin` produces, and refuses an extra changed line, an extra file, a changed repository, a missing digest and a chart version that didn't move.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS). `pinDiffProblem` reads the new ref from `after`, applies it to `before`, and requires the result to equal `after`.
- [ ] **Step 5: Commit.** `feat(security-bot): map images to the files that pin them`

### Task 8: Find the images that exist

**Files:** Create `registry.ts`

**Interfaces:**
- Produces: `registry(fetchImpl?: typeof fetch): { tags(image: string): Promise<string[]>; digest(image: string, tag: string): Promise<string> }`
- Produces: `candidateTag(current: string, tags: string[]): string` and `newerBranch(current: string, tags: string[]): string | null`

- [ ] **Step 1: Write the failing tests for `candidateTag`:**

| current | tags also present | result |
|---|---|---|
| `alpine-202612070903` | `alpine-202612280300`, `latest`, `ubuntu-202612280300` | `alpine-202612280300` |
| `8.5.13-fpm-alpine` | `8.5.14-fpm-alpine`, `8.6.0-fpm-alpine`, `8.5.15RC1-fpm-alpine` | `8.5.14-fpm-alpine` |
| `v2.2.1` | `v2.2.3`, `v2.3.0` | `v2.2.3` |
| `9.1` | `9.2` | `9.1` (only the digest can move) |
| `alpine` | `alpine3.24` | `alpine` |

`newerBranch` returns `8.6.0-fpm-alpine`, `v2.3.0` and `9.2` for those rows, else `null`. For `registry`: anonymous token flow, paging through `Link`, Docker Hub names without a host, `digest` from the manifest list's own header, and a throw that names only the image and status.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS).
- [ ] **Step 5: Commit.** `feat(security-bot): look up allowed image versions`

### Task 9: Scan and decide

**Files:** Create `scan.ts`, `decide.ts`

**Interfaces:**
- Produces: `interface Scan { os: Set<string>; lang: Set<string>; env: Record<string, string> }`, whose members are `` `${package}|${cve}` ``; `parseTrivy(json: string): Scan`; `scanImage(ref: string): Scan` (cached per run by ref)
- Produces:

```ts
export type Step =
  | { do: 'bump'; next: string; clears: string[]; stays: string[] }
  | { do: 'rebuild'; why: string }
  | { do: 'wait'; why: string }                      // the pin is already fixed; the rollout hasn't got there
  | { do: 'ask-olli'; why: string }
  | { do: 'no-fix' }
export interface Facts {
  deployed: Set<string>        // CVE ids the findings name
  pinned: Set<string>; candidate: Set<string> | null   // null: no other image to move to
  next: string
  rebuildable: boolean         // a lab-images pin: always; a site: only when no deployed CVE is in `pinned`; else never
  lastRebuild: string | null   // ISO time
  builtElsewhere: boolean      // the pinned image is one of ours, so its own lab-images finding drives the fix
  fixedUpstream: boolean       // some finding has a fixed version
  newerBranch: string | null
  langOnly: boolean            // every remaining finding is in an app's own packages
}
export function decide(f: Facts, now: Date): Step
```

- [ ] **Step 1: Write the failing tests for `decide`,** in this order of precedence:
  1. The candidate clears at least one and adds none: `bump`, listing both.
  2. The candidate clears one but adds one: `ask-olli`, naming the new CVE.
  3. None of the deployed CVEs is in `pinned`, and not rebuildable: `wait`.
  4. Fixed upstream, rebuildable, and no rebuild in the last 24 hours: `rebuild`.
  5. The same, but a rebuild finished within 24 hours: `wait`.
  6. `builtElsewhere`, with a deployed CVE still in `pinned`: `wait`.
  7. `langOnly`: `ask-olli` with `waiting for lock-file support`.
  8. `newerBranch`: `ask-olli`, naming it.
  9. Otherwise `no-fix`.

  Name one test `a package our own Dockerfile installs is rebuilt, not waited on`: rebuildable, fixed upstream, and
  absent from `pinned` gives `rebuild`.

  For `parseTrivy`: `os-pkgs` and `lang-pkgs` results land in their own set, results without vulnerabilities are fine, and the image's environment is read from `Metadata.ImageConfig`.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS). Trivy runs as `trivy image --quiet --format json --severity HIGH,CRITICAL --ignore-unfixed --platform linux/amd64 <ref>` through `execFileSync`, with a 10-minute limit.
- [ ] **Step 5: Commit.** `feat(security-bot): compare images and pick the next step`

### Task 10: Merge gates for every repo

**Files:** Modify `forgejo.ts`, `rules.ts`, `sites.ts`

**Interfaces:**
- Produces, on the Forgejo client:
  - `gate(repo: string): Promise<{ contexts: string[]; agy: boolean }>`, from `GET /branches/main` and the agy workflow file in `.forgejo/workflows/` or `.github/workflows/`
  - `check(repo: string, sha: string, contexts: string[]): Promise<PrView['check']>`, where `*` in a context is a wildcard
  - `commitFiles(repo: string, branch: string, message: string, files: Record<string, string>): Promise<string>`, one commit on a new branch from `main`, returning its sha
  - `changedFiles(repo: string, n: number): Promise<string[]>`; `pull()` also returns `mergeBase: string`
  - `dispatch(repo: string, workflow: string): Promise<number>`, returning the run id, and `runState(repo: string, id: number): Promise<'running' | 'success' | 'failure'>`

- [ ] **Step 1: Write the failing tests:** all contexts green gives `success`; one failed gives `failure`; one absent gives `missing`; an older failure behind a newer success for the same context is ignored; no contexts gives `missing`, never `success`; `gate` returns `agy: false` when neither file exists and throws on a server error. In `rules.test.ts`: a comment from `konflate` doesn't flag, and one from any other unknown user still does.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS). The Composer lane passes its site's `gate().contexts` instead of `REQUIRED_CHECK`, which goes away.
- [ ] **Step 5: Commit.** `feat(security-bot): read each repo's merge gate from its branch protection`

### Task 11: Rollouts, and holding after a failure

**Files:** Modify `rollout.ts`; create `image-state.ts`

**Interfaces:**
- Produces: `imageRolloutOf(pods: any[], image: string, ref: string): 'done' | 'pending' | 'failed'`
- Produces: `runsSha` accepts `sha-<short>-<digits>`
- Produces: `class ImageState` in the same database file: `openPr(repo)`, `savePr(rec)`, `unverified()`, `setPending(repo, p)`/`pending(repo)`, `rebuiltAt(pinId)`/`saveRebuild(...)`, `hold(namespaces, why)`/`held(namespaces)`/`release(namespace)`, and `firstTime(key: string, kind: 'no-fix' | 'ask-olli', why: string): boolean`

- [ ] **Step 1: Write the failing tests:** `done` needs at least one Ready pod on the new ref and no running pod on another ref of that image; finished CronJob pods are ignored; `failed` on a crash-looping container or a failed `drupal-init` in a pod on the new ref; an image given as `tag@digest` matches whole, not by tag alone. `firstTime` is true once per key, kind and reason, and true again after the finding went away and came back. A hold on one namespace blocks a chart change, but not another site's own change.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS).
- [ ] **Step 5: Commit.** `feat(security-bot): track image rollouts and hold after a failure`

### Task 12: The image lane

**Files:** Create `image-run.ts`; modify `security-run.ts`, `notify.ts`

**Interfaces:**
- Consumes: everything from Tasks 6 to 11
- Produces: `imageScan(ctx): Promise<void>` (find and act) and `imagePass(ctx): Promise<boolean>` (advance pull requests, verify rollouts; true when worth polling again). `run()` calls both on every scheduled run, after the Composer lane's own steps.

- [ ] **Step 1: Write the failing tests** with a fake world like `security-run.test.ts`'s:
  - one chart finding on five sites opens one pull request, on branch `security/image-<pin>-<stamp>`, titled `fix(deps): <image> <old tag> → <new tag> for <first CVE> and N more`. Its body lists the CVEs cleared, the CVEs that stay, and both digests;
  - approved and green merges; `gate` without contexts or without agy flags Olli and doesn't merge;
  - before merging, `pinDiffProblem` runs on the merge base and the current head, and a problem flags Olli;
  - a changes request or a failed check flags Olli, with no fix round;
  - a dry run writes nothing anywhere and lists each step it would take;
  - stale findings for one site: that site is skipped, the others are handled, the run ends in `/fail`;
  - a scan that throws for one image: the same;
  - an unverified merge in either lane on a site blocks the other lane's merge there;
  - a pending push without a recorded pull request is adopted, not repeated;
  - a failed chart rollout: priority 5, a hold on that site's namespace, and no second chart merge until all its pods are healthy;
  - an NVD finding is decided on `/bot/nvd` for the candidate's version from its environment, not on Trivy;
  - `no-fix` and `ask-olli` appear in the first summary only. The Composer lane's repeated `no-fix` goes quiet the same way, and still retries.
- [ ] **Step 2–4:** Run (FAIL), implement, run (PASS). A site finding whose lab image has no clean build yet is `wait`: the `lab-images` finding for the same CVE drives the rebuild or the base update. A CVE that isn't in the site's base image at all comes from the site's own layer, so the site's `ci.yml` is what gets rebuilt.
- [ ] **Step 5: Commit.** `feat(security-bot): fix image CVEs on the Drupal sites`

### Task 13: Go live

- [ ] **Step 1: Update `forge/README.md`** (the lane, holds, how to release one, the scanner), and correct v1's "Composer advisories" wording.
- [ ] **Step 2: Disable `run.yaml`** in the security-bot repo, merge, rebase on `origin/main`, and run `just forge apply-security-bot`.
- [ ] **Step 3: Dry run,** started as `secbot` on the LXC. Compare its list with site-overview: every open image and runtime finding on the five sites, `lab-images` and `charts` must have a step. Show Olli the list and wait for his yes.
- [ ] **Step 4: Enable `run.yaml`** and watch the first real run to the end of its rollouts.
- [ ] **Step 5: Prove the hold** in a test, not on live sites: the Task 12 case is the evidence.
- [ ] **Step 6: After a week,** check that each new fixable CVE was rolled out within a day of a clean image existing.
