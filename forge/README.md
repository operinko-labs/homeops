# forge/ — ForgeJo + runners on meanie

Design: `docs/superpowers/specs/2026-08-17-forgejo-authoritative-forge-design.md`

| Host | VMID | IP | Role |
|---|---|---|---|
| forgejo | 130 | 192.168.7.30 | Forgejo (native, SQLite), HTTP :3000, SSH :22 |
| forgejo-runner1 | 131 | 192.168.7.31 | forgejo-runner + Docker CE, and the Actions cache server both runners share (`forgejo-runner-cache.service`, :4001) |
| forgejo-runner2 | 132 | 192.168.7.32 | forgejo-runner + Docker CE |
| edge | 120 | 192.168.0.5 | Traefik + lego (TLS termination, LAN proxy hosts, :22 stream to Forgejo), WG peer to VPS, dashboard at `edge.vaderrp.com/dashboard/` |
| agy-runner | 133 | 192.168.7.33 | forgejo-runner in host mode (label `agy`, user `runner`) + agy CLI, for `agy-reviewer` PR reviews (see [agy reviewer](#agy-reviewer)) |
| security-bot | 134 | 192.168.7.34 | forgejo-runner in host mode (label `security-bot`, user `runner`) + the security-update bot (`secbot`, `claude`), which fixes Composer advisories on the five Drupal sites (see [security-bot](#security-bot)) |
| immich | 143 | 192.168.0.4 | Immich, its ML engine on the Arc A310, and immich-power-tools (see [immich](#immich)) |

- `just forge apply-forgejo|apply-runner 1|apply-runner 2|apply-agy-runner|apply-security-bot|apply-immich|apply-edge` — idempotent config pushes
- `bash forge/edge-smoke.sh 192.168.0.5 --wan` (from WSL) — checks every edge route, the dashboard, the :22 stream, the certificates and that the public path only reaches Forgejo
- `just forge setup` — Forgejo API-level state (org creation, migration of the GitHub repos allowlisted in `setup-forgejo.sh`, push mirrors, Actions secrets)
- **Actions cache:** one cache for runners 1 and 2. `apply-runner 1` runs `forgejo-runner cache-server` as `forgejo-runner-cache.service` on runner1 (`/root/.cache/actcache`, port 4001, `config/runner-cache-server.yaml.j2`). Both runners point `cache.external_server` at it. They share `runner_cache_secret` from `kv/infra/forge`, and the server answers 403 without it. A cache server restart doesn't touch running jobs. While it is down, cache steps miss and jobs carry on.
- `apply-runner` also installs a weekly `docker-prune.timer` (`docker system prune -af --volumes`, Sun 04:00) on each runner; without it CI leftovers fill the LXC's ZFS refquota and jobs fail with "disk quota exceeded".
- On runner1 it also installs a daily `actcache-prune.timer` (03:30, `config/actcache-prune.py`), because the Docker prune doesn't touch the Actions cache. For keys that end in a commit or lockfile hash it keeps the newest copy per branch or PR. `actcache-prune --dry-run` on runner1 lists what it would delete.
- Provisioning: community-scripts (`ct/forgejo.sh`, `ct/forgejo-runner.sh`) run on meanie; re-provisioning = script + apply. The edge LXC is a plain `pct create` from the Alpine template (unprivileged, `vmbr0`, 192.168.0.5/24 with MAC `BC:24:11:83:03:37`, `rpool-zfs` 4G, 512M), then `apk add openssh tar curl logrotate libcap-utils ca-certificates`, sshd on `Port 2222`, root `authorized_keys`, and `just forge apply-edge`.
- Manual state not covered here (one-off CLI/API/UI steps, not re-run by `just forge setup`):
  - Authentik OIDC auth source: OAuth2/OIDC provider + application created in the Authentik UI (Task 3), then `forgejo admin auth add-oauth --provider openidConnect` run on the forge LXC (scopes `openid,email,profile`) to register it in Forgejo.
  - The `renovate` user: `forgejo admin user create` + `generate-access-token` on the forge LXC, then added to the `operinko-labs` org with write access (Owners/renovate team) — no API call, done by hand.
  - The Flux deploy key: `POST /repos/operinko-labs/homeops/keys` (read-only) against the Forgejo API, plus `bootstrap/forgejo-deploy-key.sops.yaml` added to the repo by hand.
  - GitHub Actions disablement on each mirrored GitHub repo (per-repo UI toggle, so mirror pushes don't double-run CI).
  - Cloudflare + Technitium DNS records (Tasks 5–6).
  - The edge LXC's SSH host keys are NPMplus's old ones, and root's `authorized_keys` holds the two `cert-sync` forced-command keys for `scripts/technitium-cert-sync/`; both were copied from LXC 107 by hand at the 2026-11-18 cutover (`docs/superpowers/plans/2026-11-18-edge-traefik-replaces-npmplus.md`).
  - root's `authorized_keys` on the edge also holds the three `bao-cert-sync` keys (one per OpenBao node, `command="/usr/local/bin/bao-cert-export",restrict`), added by hand when the nodes were provisioned (`openbao/README.md`).

## agy reviewer

Design: `docs/superpowers/specs/2026-12-02-agy-pr-reviewer-design.md`. Requesting the Forgejo user `agy-reviewer` as a
reviewer on a PR runs the repo's `.forgejo/workflows/agy-review.yml` (`pull_request_target`: the base branch's copy, so
a PR can't rewrite it) on the `agy` runner (LXC 133). The job only names the PR:
`sudo -n -u agy /usr/local/bin/agy-review <owner>/<repo> <pr> <run id>`.

- `agy-review` (`forge/config/agy-review/`) runs as the `agy` user, the only holder of the bot token and the Google
  sign-in. Jobs run as `runner`, and sudoers lets them run nothing else as `agy`.
- It reads the PR from Forgejo's API and fetches `refs/pull/<n>/head` into `~agy/repos/<owner>/<repo>`.
- It reviews `origin/<base>...HEAD` read-only through the vendored `antigravity-delegate`. agy can read files and
  fetch URLs, and edits and commands are refused. agy's CLI has no search tools of its own, so `repo-tools.ts` (an
  MCP server the delegate starts for the session) gives it `grep` (git grep -P), `find_files` and `list_dir`, each
  confined to the review worktree.
- The model is agy's default, Gemini 4 Neon High. When the delegate's quota gate refuses it (10% or less left of a
  Gemini window), the review runs on Claude Sonnet 5.5 (High) instead (`FALLBACK_MODEL` in `lib.ts`). agy's
  third-party models have their own weekly and 5-hour quota, apart from Gemini's. That review is Claude checking code
  Claude sessions often wrote, so not a second opinion from another model family; its footer names the model. Only
  when both quotas are low does the review skip. `antigravity-delegate quota` (as `agy`) shows both.
- As `agy-reviewer`, it posts one review (see the verdict table below) with code comments that carry ```diff
  suggestions. A quota skip or a failure is a plain PR comment instead.

A `forgejo-pr`-watched session wakes either way, because the review run itself finishes on the PR's head commit. It
reviews again only when re-requested, and a re-review sees its earlier findings with the replies and resolutions
they got.

- **Apply:** `just forge apply-agy-runner` installs Node 22, forgejo-runner (pinned in `apply-agy-runner.sh`; keep it
  equal to runners 1/2), `/opt/agy-review`, and the `agy` user with `/etc/agy-review/token` (`agy:agy 400`, from
  `agy_reviewer_token` in `secrets.sops.yaml`), the agy CLI and `/etc/sudoers.d/agy-review`. It moved an older
  runner-held sign-in over to `agy` once, and leaves `runner` no agy files. To register again, use an **org-scope** token:
  `FORGEJO_RUNNER_TOKEN=$(curl … /api/v1/orgs/operinko-labs/actions/runners/registration-token | jq -r .token)`,
  after deleting `/home/runner/.runner`.
- **Tests:** `node --test 'forge/config/agy-review/*.test.ts'` (Node ≥ 22.18).
- **Watching a review live:** `ssh -t root@192.168.7.33 agy-watch` follows agy's transcript of the newest review
  (thinking, file reads, answer); `agy-watch --next` waits for the next one to start. The Actions job log streams the
  same in compact form. Each finished task keeps `brief.md`, `answer.md` and `task.json` under
  `~agy/.local/state/spider-antigravity/tasks/<id>/` (newest 50, 7 days).
- **Vendored delegate:** `forge/config/agy-review/vendor/antigravity/` is `anderson-spider/spider-claude-mods`
  `plugins/antigravity` at a pinned commit, plus the `--repo-tools` wiring (`VENDORED.md` lists it; each change is
  marked "agy-review addition"). Bump it by re-copying a newer commit, re-applying those additions, then re-running
  the tests and the apply.
- **Manual state:**
  - The `agy-reviewer` user: `forgejo admin user create` + `generate-access-token --token-name agy-review-2 --scopes
    write:repository,write:issue,read:user` on the forge LXC (as `git`). `write:issue` is needed for plain PR
    comments (failures, skips); `write:repository` for reviews. It is in the org team `reviewers` (read on all repos, units code/issues/pulls), which
    makes it a requestable reviewer without write access.
  - LXC 133: a plain `pct create` from `debian-13-standard_13.6-1`: unprivileged, `nesting=1`, bridge `node`,
    `192.168.7.33/24` gw `192.168.7.1`, DNS `192.168.5.8`, `rpool-zfs` 16G, 2 cores, 4 GB, root `authorized_keys`
    copied from 131, then `just forge apply-agy-runner`.
  - **agy sign-in.** Run `ssh -t root@192.168.7.33 "su - agy -c .local/bin/agy"` from WSL and choose Google OAuth
    with the AI Pro account. agy refreshes its sign-in itself. Re-do this when a review comment says "agy failed
    (signed out)". Check it with `su - agy -c "node /opt/agy-review/vendor/antigravity/bin/antigravity-delegate doctor"`.
    agy 1.5.2x stores the sign-in at `~/.gemini/antigravity-cli/antigravity-oauth-token`, inside the agy home. The
    delegate's private home (`~/.local/state/spider-antigravity/gemini`) therefore gets a symlink to it from the apply
    (`doctor` passes without it, but tasks then fail "signed out"). After the first sign-in on a fresh LXC, run the
    apply again.
- **Enabled on:** torn-tracker (pilot, 2026-12-02), homeops, gpro.
- **Enabling a repo:**
  1. Copy `.forgejo/workflows/agy-review.yml` from `operinko-labs/torn-tracker` (the pilot) to the default branch.
     `pull_request_target` runs the default branch's copy, so it does nothing until it's there. It has a `review` job
     and a `skip-renovate` job. The `skip-renovate` job drops the bot's request on Renovate's own PRs without
     reviewing them, to save quota.
  2. To make the bot the default reviewer, add `.forgejo/CODEOWNERS` with `.* @agy-reviewer`. Patterns are Go
     regular expressions anchored `^…$`, not globs, so a bare `*` is an invalid line and is ignored. Forgejo reads
     `CODEOWNERS` from the **default branch** only. It applies it when a PR is opened (not WIP) or loses its WIP
     prefix, never on a push.
  3. If the branch is protected and the bot's verdict should count, edit the branch rule: turn on "restrict
     approvals to allowlisted users/teams" and add team `reviewers` and `ollie-admin`. Use the team: on a public
     repo Forgejo silently drops `agy-reviewer` from the *user* allowlist, while the team sticks and still makes the
     bot official. Without the allowlist the read-only bot's reviews are unofficial: they neither satisfy "1 approval"
     nor block on "rejected reviews". Don't make `agy-review` a required status check; the approval already gates
     merges.
- **Branch rules** (set 2026-12-02 through the API, `POST /repos/operinko-labs/<repo>/branch_protections`):
  - **Common to all:**
    - Push only by `ollie-admin`, plus deploy keys where noted. Your Claude sessions push as you.
    - Approvals allowlist: `ollie-admin` and team `reviewers`.
    - Block on rejected reviews and on official review requests.
    - Ignore stale approvals: an approval on an older commit doesn't count, but isn't deleted.
    - No force-push or deletion. As an admin you can still override.

  | Repo / branch | Deploy-key pushes | Required approvals | Required checks |
  |---|---|---|---|
  | torn-tracker `main` | yes (`mirror-sync`, the GitHub sync) | 1 | `*Typecheck, lint, build and the worker smoke (push)`, `*Server tests (push)`, `*Web tests (push)` |
  | homeops `main` | yes (`flux-image-automation`) | 0 (Renovate keeps automerging) | `Lint / YAML Lint`, `Lint / ShellCheck`, `Lint / Kubeconform` (all `(pull_request)`) |
  | gpro `main` | no | 1 | `CI / Unit Tests (pull_request)`, `CI / Security Scan (pull_request)` |
  | gpro `production` | no | 0 (release PRs from `main`; the bot skips them) | `CI / Unit Tests (push)`, `CI / Security Scan (push)` |

  - **Skipped jobs:** Forgejo ranks a *skipped* job above *success*, so a required job that skips (docs-only changes)
    still passes. A required check that never reports blocks forever, so only require jobs that always report on PRs.
  - **Renovate:** on torn-tracker and gpro `main`, Renovate PRs need your approval, or a review you request from the
    bot, before automerge can fire.
- **Review behaviour:**
  - Verdicts (the review body opens with the heading):

    | Heading | When | Review |
    |---|---|---|
    | 🔴 Changes required | any P0/P1 finding (Critical/High) | request changes |
    | 🟡 Changes recommended | any P2 finding (Medium), or agy says `request_changes` | request changes |
    | 🔵 Needs a closer look | no P0–P2, but agy flags something only a person can verify (secrets, access rules, migrations, outside services), gives no verdict, or some findings could not be read | comment; approve on agy's `needs_human` with every finding readable when the bot's last verdict was an undismissed request for changes |
    | 🟢 Looks good | agy says `approve`, no P0–P2 finding, every finding readable (P3/Low at most) | approve |

  - A closer look after the bot asked for changes is posted as an approval, still headed 🔵 and saying a person should
    check it, when agy said `needs_human` and every finding was readable. With no verdict or an unreadable finding it
    stays a comment, and the earlier request for changes keeps holding the merge. A comment can't replace a request for changes: removing the bot's request (which a comment verdict
    does) makes Forgejo restore the bot's last approve or request-changes review as official, so "block on rejected
    reviews" would hold the merge again, and only a repo admin can dismiss it. An approval replaces it.
  - The body has a reason line, then "No open issues 🎉" or a list of open issues by severity, then a collapsible
    "What changed in this PR" (summary, changes, File | Description table). Code comments carry the severity, the
    title, the explanation and a ```diff fix.
  - A pull request that changes agy-reviewer's own rules is never approved: at best it gets 🔵 as a comment, and a
    person approves it. That covers any `AGENTS.md`, `CLAUDE.md` or `GEMINI.md`, anything in a `.agent/`, `.agents/`,
    `.gemini/` or `.claude/` folder, the agy-review workflow, `forge/config/agy-review/`, and what deploys
    it: `forge/apply-agy-runner.sh`, the runner's config template and `forge/mod.just` (`ownRulesIn` in `lib.ts`). If the bot asked for changes on it earlier, a
    repo admin has to dismiss that review once they are fixed.
  - A plain re-request starts a new review after an approve or request-changes review, because those replace the
    pending request. Before a comment review and before failure or quota-skip comments, the bot first removes its
    own request ("refused to review"). A comment doesn't replace the request, so this is what lets a plain re-request
    work there, and it leaves no official request holding the merge.
  - On a re-request, agy gets its earlier findings on the PR in its brief, with the replies in each conversation and
    who resolved it. It doesn't raise again what a person resolved or answered as intended, unless the code changed
    so the concern is new. Reply in the bot's conversation ("Intended: …") and resolve it, then re-request.
    Open findings the code now fixes are listed in the review under "fixed since the last review", for a person to
    resolve: Forgejo has no API to resolve a conversation, and its web route needs a password session the bot
    doesn't have.
  - Any error inside `agy-review` ends the same way: request removed, failure comment, red job. The workflow's
    `if: failure()` step (`agy-review --job-failed`) does the same when the job broke around it. If a run is killed outright (runner
    restart, timeout), its request stays pending, which also blocks merging under "block on official review
    requests". Remove it and add it again.
- **Pilot results (2026-12-02, torn-tracker PR 73):**
  - Review request → run → review with code comments and diff fixes; forgejo-pr woke the watching session.
  - Request changes followed by a plain re-request started a new run.
  - With agy signed out: the job went red, and the bot refused its request and posted "agy-reviewer failed: … signed
    out …". The backup `if: failure()` step stayed quiet.
  - The `CODEOWNERS` sender is the PR author per the Forgejo source (`ReviewRequestNotify` passes `issue.Poster`).
    Live `CODEOWNERS` behaviour is only checkable once the workflow is on `main`.
  - Re-review (PR 77, run 1793): a finding answered "Intended" and resolved by ollie-admin was not raised again; the unresolved Critical was.
  - The sudo model (PR 77): a `review` through `sudo -u agy` from the base branch's workflow posted a request-changes
    review. A branch workflow on the agy runner couldn't read the token or `~agy`, `sudo cat` as agy was refused,
    and `agy-review --approve` was rejected.
- **Accepted gaps (single-tenant private org):**
  - Any `operinko-labs` workflow with `runs-on: agy` runs as `runner` on LXC 133. It can't read the bot token or the
    Google sign-in (checked live with a probe workflow). Through sudo it can only make `agy-review` review a real PR
    honestly, drop the bot's request on a PR, or post a "job broke" comment.
  - The PR author can resolve the bot's conversations, and Claude sessions post as `ollie-admin`. So a session could
    resolve findings with "intended" and a re-review would honour that. Giving Claude sessions their own Forgejo
    account, and honouring only `ollie-admin`'s resolutions, would close it.
  - agy may fetch URLs, so a prompt-injected PR could in principle send checkout content out.
  - Where the bot is on a branch rule's approvals allowlist, its approval counts. A PR crafted to steer agy could in
    principle get itself approved. Mitigations: the PR text is fenced as untrusted in the brief, and an approval
    needs no P0–P2 finding, every finding readable, and agy's explicit "approve", or its `needs_human` after the bot's
    own undismissed request for changes. That closer-look approval also satisfies a "1 approval" rule (torn-tracker,
    gpro), so there a person has to read the 🔵 heading rather than rely on the rule.
  - If the runner is down, a review request just queues, with no comment.

## security-bot

Design: `docs/superpowers/specs/2026-12-15-security-update-bot-design.md`, and for images
`docs/superpowers/specs/2026-12-28-security-bot-every-cve-design.md`. A bot on LXC 134 that fixes Composer advisories on
the five Drupal sites, and CVEs in the images they run. The `operinko-labs/security-bot` repo's `.forgejo/workflows/run.yaml` runs three
times a day (03:00, 10:00 and 19:00 UTC), and at 22:30 UTC on Wednesdays, on the `security-bot` runner. It only names a mode, and the job runs
`sudo -n -u secbot /usr/local/bin/security-run` (no argument, `--scan` or `--dry-run`).

- **Users:** the runner's jobs run as `runner`. sudoers lets `runner` start `security-run` as `secbot` and nothing
  else. `secbot` runs the bot and alone holds the Forgejo token, the ntfy token, the Healthchecks URL and the
  kubeconfig. It starts each Claude stage as `claude` (`security-fix`), which holds only the Claude token. Composer
  runs in rootless Podman, in the site's own PHP image: `secbot` pulls it by digest and pipes `podman save` into
  `claude`'s `podman load` (through `/usr/local/bin/security-load`, which sets the environment sudo resets), and
  `sbx` runs it by the image ID that load reports.
- **Egress:** the `claude` user, and its subordinate uids (35000-59999), can reach only tinyproxy on `192.168.7.34:3128`
  (`nftables-claude.nft` drops the rest). tinyproxy allows `api.anthropic.com`, `repo.packagist.org`, `packagist.org`,
  `packages.drupal.org`, `asset-packagist.org` and `cdn.asset-packagist.org`, and denies everything else (Harbor
  too: `claude` never pulls). `forge/config/security-bot/tinyproxy.filter` is the source of truth. A site that needs another
  Composer host gets one line there, then `just forge apply-security-bot`. Containers (`--network=pasta`) reach
  tinyproxy as `host.containers.internal:3128`, since `192.168.7.34` inside one is the container's own address; this
  needs Podman 5.3 or later, and is a go-live check (`sbx --ro composer show -a drupal/core` from a stage's work dir).
  `secbot` is not confined this way (it needs Forgejo, ntfy, Healthchecks, the Kubernetes API, and Harbor and
  Trivy's vulnerability database for image scans).
- **Image scans:** `secbot` runs Trivy (`/usr/local/bin/trivy`, a wrapper around the pinned binary, which only root and
  `secbot`'s group can run). Its cache is `/var/lib/security-bot/trivy`, closed to `claude`. site-overview's findings
  come through the Kubernetes API's service proxy, at
  `/api/v1/namespaces/tools/services/http:site-overview:8080/proxy/…` (the Role allows that spelling only).
- **Watching a run:**
  - The Actions run in `operinko-labs/security-bot` (the job log).
  - ntfy: one summary per run to `https://ntfy.vaderrp.com/alerts`, at priority 5 for a rollout failure, 4 for a
    flag, a `no-fix` or an error, otherwise 3. A run that finds the lock held sends nothing.
  - Healthchecks: a run pings `/start`, then success, or `/fail` when the run broke (a failed ntfy send counts). A
    run that finds the lock held pings nothing. The check's schedule (three crons, grace 4 h) is set by hand in
    Healthchecks; the Wednesday 22:30 run's pings fall between them, which the check accepts.
- **Modes:** `auto` (a cron, or no `mode`) scans on the first run of a UTC day at or after 03:00, and again on the
  first run after 22:00 UTC on a Wednesday (after Drupal's security release window, 16:00-22:00 UTC), and otherwise
  only advances the open PRs. `scan` (`--scan`) forces a scan. `dry-run` (`--dry-run`) scans but changes
  nothing in Forgejo, the bot's state or the cluster, and skips cleanup and polling; its ntfy title starts `[dry-run]`
  (the summary and the Healthchecks pings still go out). Every mode looks at the images; a dry run says what it would do
  about each finding and why, also about those Olli has already heard of.
- **PRs:** each site gets at most 3 new PRs per UTC day (a brake on a fix that never sticks). An advisory with no
  fix is tried again at the first scan 12 hours later, but only the first summary names it. A fix that moves a
  package to another source or dist repository (the project moved home) is not a gate failure: the bot opens the PR
  and hands it to Olli, and agy's approval never merges such a head (`merge()` checks the lock before merging).
- **Images:** the bot reads site-overview's Trivy and NVD findings through the API server, finds the file that pins the
  image (`pins.ts`), and scans the pinned image and the newest build of the same variant and branch. No model takes part.
  - A build that clears a CVE and adds none gets a pull request that changes only the pin (and the chart's patch
    version): one open per repo, at most 3 new ones per repo and UTC day. Before the merge the bot checks the diff again;
    a failed check, a changes request or anything beyond the pin goes to Olli, with no fix round.
  - A CVE that only a rebuild clears starts the `lab-images` workflow, or the site's `ci.yml`, at most once a day. After
    two rebuilds that didn't clear it, Olli is asked.
  - Only one change at a time rolls out on a site, whichever lane made it. A site gets 45 minutes, a chart or HelmRelease
    2 hours, and a rollout that looks failed gets another 10 minutes. A failed one is reported at priority 5. If it left
    the site unhealthy, the namespace goes on hold: nothing that reaches it merges until it is healthy again, on whichever
    image, or no Deployment or pod there has had the image for 10 minutes (a hold for Dragonfly, which runs in a
    StatefulSet, needs a person then). So after Helm's own rollback a healthy old image ends the hold
    while `main` still pins the new one, and the next chart release brings the new one back.
  - A new base image for the sites merges on one site first, and on the others once it is healthy there. If it failed on
    one site, the bot asks on each of the other pull requests, once per failure, and merges those only on an approval
    Olli gives after that question, still one site at a time. A pull request that clears a CVE site-overview calls
    critical (Trivy's Critical, or 7.0 and up in NVD) doesn't wait for another site, but still asks after a failure.
  - A finding with no fix, or one for Olli, is named in one summary only. One that waits is named every time, and goes to
    Olli when its fix is pinned but still doesn't show after a day. Stale or unreadable data ends the run in `/fail`.
  - A pull request that main has overtaken (another chart release took its version) the bot closes itself, and opens a new
    one. One that a person closed while it was current counts as declined: its CVEs are left alone for 30 days.
  - A Trivy finding in a site's own Composer packages is only a note here, as the Composer lane handles it.
  - A Composer advisory that site-overview reports and the bot's own `composer audit` doesn't is named once, as a likely
    false positive in site-overview, if the site runs the same `composer.lock` as `main`; otherwise only the job log has it.
- **Undoing what the image lane remembers:** as root on 134, between runs. `db` runs as `secbot`, so that the database's
  files stay its own, and prints the rows it found or changed.

  ```sh
  cd /
  db() { sudo -u secbot node --disable-warning=ExperimentalWarning -e 'const db = new (require("node:sqlite").DatabaseSync)("/var/lib/security-bot/state.db"); db.exec("PRAGMA busy_timeout = 5000"); console.table(db.prepare(process.argv[1]).all(...process.argv.slice(2)))' -- "$@"; }

  # A hold: list them, then release a namespace's. The bot doesn't judge the same rollout again.
  db 'SELECT * FROM image_holds'
  db 'DELETE FROM image_holds WHERE namespace = ? RETURNING *' ruoka
  db 'DELETE FROM image_waits WHERE key LIKE ? RETURNING *' 'hold|ruoka|%'

  # A decline (an image pull request closed by hand): list them, then let the next run open a new one.
  db 'SELECT repo, number, json_extract(json, ?) AS closed FROM image_prs WHERE closed IS NOT NULL' '$.closedAt'
  db 'UPDATE image_prs SET json = json_remove(json, ?) WHERE repo = ? AND number = ? RETURNING repo, number' '$.closedAt' operinko-labs/charts 70

  # Something Olli was told: list it, then have the next summary name it again if it still holds.
  db 'SELECT * FROM image_told'
  db 'DELETE FROM image_told WHERE key = ? RETURNING *' 'image|leo_cal|nginx|busybox|CVE-2026-38754'
  ```
- **Kill switch:** disable `run.yaml` in the security-bot repo (Actions tab, or delete the file). Disabling it stops
  every cron and manual run.
- **Stopping a run:** cancel it in the Actions run. If its processes outlive the cancel, as root on 134:
  `pkill -u secbot -f security-run` first (with it alive, a killed stage only ends the round and it starts the next
  one), then `pkill -u claude` (`security-fix`, the `claude` CLI and its tool calls, `sbx` and its container), then
  `systemctl start user@$(id -u claude).service` (that `pkill` also stopped claude's user manager, which rootless
  Podman needs). `cd / && runuser -u claude -- env XDG_RUNTIME_DIR=/run/user/$(id -u claude) podman ps -a` should list
  nothing. A gate Composer container `secbot` started ends by itself within 10 minutes (`--timeout=600`). The next run
  takes over the run lock (its holder is no longer a live `security-run`); Healthchecks reports the killed run late.
- **Residual risk:** the gate checks a new lock package only for its host, and a bumped one for its repository (a move
  goes to Olli), never the commit a lock entry points at. A lock that points at a hostile commit in an allowed repository passes the
  gate; only the two model reviewers and agy stand in its way.
- **Try a fix by hand:** as root on 134, `sudo -u secbot node --disable-warning=ExperimentalWarning /opt/security-bot/try-fix.ts <site> <git-ref>`
  runs the pipeline for one site at a commit (`<site>` is the repo name, for example `ruoka-admin`).
- **Apply:** `FORGEJO_RUNNER_TOKEN=… just forge apply-security-bot` (the token is the security-bot repo's runner
  registration token; leave it out once registered). It stages the secrets from `kv/infra/forge` and the
  ServiceAccount kubeconfig (`kubernetes/apps/tools/security-bot`), then runs `apply-security-bot.sh` on the LXC. It
  installs Node, forgejo-runner (pinned in the script; keep it equal to runners 1/2), Claude Code (pinned), Composer,
  kubectl, Trivy, Podman, tinyproxy, nftables, the three users and `/etc/sudoers.d/security-bot`. If nftables won't load, it
  stops the runner and fails.
- **Rotating the Claude token:** `claude setup-token` in your own terminal, then
  `bao kv patch -mount=kv infra/forge security_bot_claude_token=-` (paste the token on stdin), then
  `just forge apply-security-bot`.
- **Tests:** `node --disable-warning=ExperimentalWarning --test 'forge/config/security-bot/*.test.ts'` (Node ≥ 22.18).
- **Manual state:**
  - The `security-bot` Forgejo user: `forgejo admin user create` + `generate-access-token --token-name security-bot-1
    --scopes write:repository,write:issue,read:user` on the forge LXC (as `git`), stored as
    `security_bot_forgejo_token`. It is in the org team `security-bot` (write on code, pulls, issues and actions
    (`repo.actions: write`); not all repos: the five site repos, `lab-images`, `charts` and `homeops` only), and not in
    `reviewers` or the owners.
  - The private repo `operinko-labs/security-bot` with `run.yaml`, `main` protected with no required checks.
  - The Healthchecks check `security-bot` (URL in `kv/infra/forge` as `security_bot_hc_url`) and `security_bot_ntfy_token`.
  - LXC 134: a plain `pct create 134` from `debian-13-standard_13.6-1`: unprivileged, `features nesting=1,keyctl=1,fuse=1`,
    `dev0 /dev/net/tun` (Podman's pasta needs it), bridge `node`, `192.168.7.34/24` gw `192.168.7.1`, DNS
    `192.168.5.8`, `rpool-zfs` 32G, 2 cores, 4 GB, onboot, root `authorized_keys` copied from 133 (the key lines only:
    `pct create --ssh-public-keys` refuses the comment lines), then `just forge apply-security-bot`.

## immich

Immich's Docker Compose stack (`config/immich/compose.yaml`), moved off the TrueNAS app on 2026-12-30. Design:
`docs/superpowers/specs/2026-12-30-immich-lxc-design.md`.

- **Storage:** photos stay on TrueNAS. `ImmichUploads` is a ZFS dataset of its own, so it has its own NFS share (meanie
  only), mounted on meanie as `/mnt/immich`. That fstab line needs `nosharecache`: without it the client reuses the
  `Media` mount's view, where the folder is empty. Postgres and the model cache are on the LXC's disk. Immich dumps the
  database to `ImmichUploads/backups` every night.
- **ML:** `ml-balancer` (HAProxy, configured in `compose.yaml`) spreads requests over OlliPC (`192.168.0.84:3003`, CUDA,
  `/opt/immich_ml` in WSL) and the local OpenVINO engine, and leaves OlliPC out while it is off. `maxconn` caps how many
  requests each engine runs at once. The ML URLs are set in `compose.yaml`, so the admin page can't change them. On OlliPC a
  Windows portproxy forwards the port to WSL, and the firewall rule "Immich ML from the immich LXC" admits only 192.168.0.4.
- **Large OCR runs fill OlliPC's VRAM** (12 GB after 38 photos with `PP-OCRv6_medium`) until the desktop stutters. Search
  and faces together stay under 4 GB. Run OCR when nobody uses the PC; `docker restart immich_machine_learning` in WSL frees it.
- **Upgrades:** merge the Renovate PR, run `just forge apply-immich`, then `docker compose pull && docker compose up -d` in
  `/opt/immich_ml` on OlliPC. Both engines must run the server's version.
- **Secrets:** `kv/infra/immich` (`db_password`, `power_tools_*`).
- **Provisioning:** `pct create 143` from `debian-13-standard_13.6-1`: unprivileged, `features nesting=1,keyctl=1`,
  `vmbr0`, 192.168.0.4/24, DNS 192.168.5.7, `rpool-zfs` 48G, 4 cores, 8 GB, onboot, pool `media`,
  `mp0 /mnt/media,mp=/mnt/Media,shared=1`, `mp1 /mnt/immich,mp=/mnt/immich,shared=1`, `dev0 /dev/dri/renderD128,gid=992`,
  hookscript `local:snippets/require-nfs-mounts.sh`. Then Docker CE from Docker's apt repo and `just forge apply-immich`.

## Upgrades

Not automated for Forgejo and the runners (Renovate doesn't see those LXC binaries). The edge LXC's Traefik and lego are pinned in `forge/config/edge/versions.env`, which Renovate does bump; run `just forge apply-edge` after merging. Last done 2026-10-21: Forgejo 16.0.2 → 17.0.0, runners 13.0.0 → 13.2.0.

- **Forgejo:** `pct snapshot 130 pre-forgejo-<ver>` on meanie (the rollback — the first start migrates the SQLite DB, so the old binary can't simply be put back), download `forgejo-<ver>-linux-amd64` + `.sha256` + `.asc` from the Codeberg release, check both (key `EB114F5E6C0DC2BCDD183550A4B61A2DC5923710`), then `systemctl stop forgejo`, install as `/opt/forgejo/forgejo-<ver>`, repoint the `/opt/forgejo/forgejo` symlink, start, and wait for `/api/healthz`. Migrations are logged as `Migration[...]` in the journal.
- **Runners:** bump `RUNNER_VERSION` in `apply-runner.sh`, `apply-agy-runner.sh` and `apply-security-bot.sh`, then `just forge apply-runner 1`, `apply-runner 2`, `apply-agy-runner` and `apply-security-bot`. They download the binary, `.sha256` and `.asc` from `code.forgejo.org/forgejo/runner/releases/download/v<ver>/`, check both and replace `/usr/local/bin/forgejo-runner`. Restart only when `docker ps --filter name=FORGEJO-ACTIONS-TASK` is empty: the config has no `shutdown_timeout`, so a restart cancels running jobs. The in-cluster runner (`kubernetes/apps/actions-runner-system/forgejo-runner`) is an image tag Renovate bumps.
- Don't use the `/usr/bin/update` community-script helpers on the LXCs, or `update-apps.sh` on meanie, which runs them all. They fetch and run a remote script unpinned and install whichever release is newest by date. On 2026-12-12 `update-apps.sh` swapped runners 1/2 from 13.2.0 to 12.13.3, and Forgejo from 17.0.0 to 17.0.3 as a plain binary over the symlink. The runners were put back on 13.2.0 on 2026-12-15. `update-lxcs.sh`, the weekly cron, only runs apt and is fine.

## New repos

`just forge setup` only migrates GitHub repos listed in the explicit manifest at the top of `setup-forgejo.sh` (it no longer auto-enumerates GitHub — that kept resurrecting repos deleted from the Forgejo org). To onboard an existing GitHub repo, add it to that manifest and re-run `just forge setup`; to remove one, delete it in Forgejo *and* drop its manifest line. It does not cover Forgejo-first repos. To add a new one:

1. Create the repo on Forgejo: org `operinko-labs`, private.
2. Create the GitHub twin: `gh repo create operinko-labs/<name> --private`.
3. Add the push mirror: `POST /api/v1/repos/operinko-labs/<name>/push_mirrors` with `remote_address` (the GitHub repo URL), `remote_username` (`operinko-labs`), `remote_password` (the GitHub mirror PAT from `forge/secrets.sops.yaml`), `interval: "8h0m0s"`, `sync_on_commit: true` — same shape `setup-forgejo.sh` uses for migrated repos.

## Execution notes / deviations

Operational facts learned while building this module that aren't obvious from the code:

- **The Forgejo migrate API is synchronous and slow.** `POST /repos/migrate` blocks
  server-side for the full clone/import (issues, PRs, releases, wiki) and does not
  return until it's done. The `homeops` repo (~1700 issues) took roughly 50 minutes;
  a client-side timeout below ~2h will chop the connection mid-migration and can
  leave a half-imported repo. `setup-forgejo.sh`'s migrate call uses a long
  `--max-time`; never shorten it below 7200s.
- **The edge LXC (120) is Alpine with OpenRC, no Docker.** Traefik binds `:80`,
  `:443` (LAN, plus the UDM's WAN `:443` forward for the Cloudflare-proxied
  names; every route gets the `192.168.0.0/16` allowlist unless `routes.yaml`
  marks it `public: true`), `:8443` (the VPS path, Forgejo only) and `:22` (TCP stream to Forgejo's sshd). Its own sshd listens on
  **:2222**, so SSH to the LXC itself uses `-p 2222`. `routes.yaml` is the only
  list of proxied hosts.
- **Real client IPs.** On `:443`, the vendored `traefik-warp` plugin
  (`/var/lib/traefik/plugins-local`, fetched by `apply-edge`, never at start) sets
  `X-Real-IP` from `CF-Connecting-IP` only for Cloudflare's ranges; `lan-only` still
  judges the socket IP. On `:8443` haproxy sends PROXY v2, and Forgejo trusts
  192.168.0.5 (`REVERSE_PROXY_TRUSTED_PROXIES`). git-over-SSH still shows edge.
- **The UDM's WAN `:443` forward accepts Cloudflare only** (forward "HTTPS to
  edge (Cloudflare only)", source limit = UniFi address group "Cloudflare IPv4"
  `a89e561c`, set 2026-11-19). Direct-to-IP scanners never reach edge. No DNS
  record sends real clients to the WAN IP on `:443`: the apex and `storj` are
  DNS-only but nothing is routed on them, and Teleport/WireGuard VPN clients reach
  edge on `192.168.0.5` or through Cloudflare. `cf-unifi-sync`
  (`/etc/periodic/daily`) keeps the group equal to
  `https://www.cloudflare.com/ips-v4`; it runs only once `edge_unifi_api_key` (a
  dedicated UniFi local API key) is in `forge/secrets.sops.yaml`. Undo: disable
  the source limit on that forward in UniFi.
- **CrowdSec on edge** (since 2026-11-19). The engine and local API run on the LXC
  itself (`rc-service crowdsec`, LAPI `127.0.0.1:8080`, SQLite under
  `/var/lib/crowdsec/data`), reading Traefik's access log. The
  `crowdsec@file` bouncer plugin sits on `websecure` (after warp) and `wan`.
  - **IPs:** the `homeops/edge-real-ip` parser acts on the logged `X-Real-Ip`, never a
    Cloudflare node.
  - **Never banned:** LAN, VPS, home WAN IP and Cloudflare (`homeops/edge-whitelist`).
  - **Bouncer:** stream mode with a 60s pull. It fails open (`UpdateMaxFailure: -1`),
    and LAN clients skip it.
  - **Central API:** registered for the community blocklist; it gets attacker
    IPs and scenario names back. Not enrolled in the console.
  - **Day to day:** `cscli metrics`, `cscli decisions list` (add `--origin CAPI`
    for the blocklist), `cscli alerts list`. Unban with `cscli decisions delete -i <ip>`;
    a lasting exception goes in `crowdsec/parsers/s02-enrich/homeops-whitelist.yaml`.
  - **Tests:** `bash forge/edge-crowdsec-test.sh` checks the parsers;
    `... 192.168.0.5 --live` bans the VPS IP for a moment and stops CrowdSec to
    prove the ban, fail-open and no-self-ban paths.
  - **Upgrades:** hub items upgrade daily (`/etc/periodic/daily/crowdsec-hub-upgrade`);
    the binaries and the bouncer follow `versions.env`.
  - **Bouncer key:** `edge_crowdsec_bouncer_key` in SOPS; `apply-edge` re-registers it
    whenever LAPI rejects it. LXC 120 has 1 GiB for this.
- **Forgejo's `robots.txt`** (`forge/config/forgejo-robots.txt`, applied by
  `apply-forgejo`) shuts out AI-training crawlers and leaves the others only the front
  page of each public repo, with its README. It is a request: crawlers that ignore it need a block
  (Meta's is in `vps/config/haproxy.cfg`).
- **lego's zone lookups use Quad9 on port 9953.** LAN `:53` is DNAT'd to
  Technitium, whose internal `dns.vaderrp.com` zone would make lego look for a
  Cloudflare zone that does not exist; propagation is a fixed 90s wait for the same
  reason (`forge/config/edge/edge-cert-renew.sh`).
- **Authentik login (`auth: oidc` routes: proxmox, truenas, unifi, pbs).** The
  vendored `traefik-oidc-auth` plugin reuses the cluster's `traefik` Authentik
  application. Each such route also gets a `<name>-lan` router
  (``ClientIP(`192.168.0.0/16`)``, socket IP) without the plugin, because the
  plugin runs Authentik discovery before any bypass and answers 500 when the
  cluster is down. Browsers from outside get a 302 to Authentik, anything else a
  401, forged LAN headers included. Its client ID, secret
  and cookie key are **copies** in `forge/secrets.sops.yaml`
  (`edge_oidc_*`) of the cluster Secret `network/traefik-oidc-secret` (Vaultwarden
  item `6a906531`): after rotating them there, re-copy and `just forge apply-edge`.
  Logins from outside need the cluster (Authentik); LAN access never does.
- **WireGuard only starts on 192.168.0.5.** `apply-edge.sh` skips `wg0` on any
  other address, because a second host with the same key steals the VPS tunnel.
- **The proxy-path SSH is git-only.** Forgejo rides the forge LXC's system sshd; a
  `Match Address 192.168.0.5` block restricts logins arriving via the edge proxy
  path to the `git` user. Root SSH to the forge LXC only works direct to its LAN IP
  (192.168.7.30) or via a VPS→LAN jump, never through the edge-forwarded path.
- **Runner registration tokens are single-use.** Generate one fresh per runner
  immediately before the apply that consumes it; never reuse or cache one.
- **Staged community-scripts provisioning lives on meanie, not in git.**
  `/root/forgejo/` on meanie holds the mirror-rewritten `install.func` (points at
  `git.community-scripts.org` instead of `raw.githubusercontent.com`, which is
  flaky/rate-limited from meanie), a patched `build.func`
  (`FUNCTIONS_FILE_PATH="$(cat /root/forgejo/install.func)"`), seeded ASCII-art
  header caches, and the `run-forgejo.sh` / `run-runner.sh <1|2>` /
  `repair-runner-install.sh` wrappers. Unattended runs of these community scripts
  also need `mode=default` (skips the whiptail menu — otherwise it needs a TTY),
  `TERM` set to a real value (otherwise `clear` inside `header_info()` aborts the
  run with "TERM environment variable not set"), and — for the runner script
  specifically — a non-empty `var_runner_labels` exported (the install script only
  guards the forgejo-instance/uuid/token vars for unattended runs, not this one; an
  empty value hits an interactive `read` with no tty and fails). None of this
  staging is reproducible from git alone — if `/root/forgejo/` on meanie is ever
  cleaned, these fixes need to be re-derived before re-provisioning a LXC.
- **Runner jobs get the host's Docker socket.** `container.docker_host` is
  `unix:///var/run/docker.sock` (docker-outside-of-docker), which the buildx-based
  CI workflows need. This means a workflow running on a runner is effectively root
  on that runner's LXC. Accepted for this single-tenant homelab; would not be safe
  for untrusted PRs.
- **Renovate can't resolve its own container image through the Harbor proxy.** The
  `ghcr.io/renovatebot/renovate` self-lookup (via the `registryAliases` remap to
  `harbor.vaderrp.com/ghcr`) returns `no-result` rather than a version list, so
  Renovate silently skips proposing updates for its own pin. Non-blocking (a WARN,
  not a failure) — everything else resolves normally; that one line needs an
  occasional manual bump.
