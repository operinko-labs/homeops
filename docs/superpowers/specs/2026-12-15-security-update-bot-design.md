# Security-update bot for the Drupal sites

Date: 2026-12-15
Status: design, awaiting approval (revised 2026-12-16, second round)

## Intent

When a Composer advisory lands on one of the five Drupal sites (kyronautopalvelu, medikabalans, ruoka-admin, leo_cal,
ruskonkesateatteri), a bot fixes it without Olli: it updates the lock file, opens a PR, waits for CI and agy, merges,
and checks the rollout. Olli hears about it only when it's done, or when it needs him.

Why: on 2026-12-15, composer/installers 2.4.0 fixed a critical advisory a day after Renovate's Monday lock-file run.
The five fix PRs were mechanical, but they still took a person's morning. Renovate can't be the answer: it handles
larger Drupal Composer updates badly, and nested dependency constraints defeat it. Claude Code can resolve those the
way a person would.

## Goals

- **Detection:** a new Composer advisory on a site's `main` is fixed and deployed the same night, with nobody
  involved, when the fix is a dependency update that CI and agy accept.
- **Merge gate:** it merges only through the existing gates: required CI green on the PR head, plus an approval on
  that head, from agy or from Olli. Branch protection already enforces both on all five repos.
- **Review loop:** the bot works like a person would: it opens the PR, fixes what agy or CI finds, asks agy to
  review again, and merges once agy approves and CI is green.
- **Flag Olli in:** when agy says "needs a closer look", or the bot can't get to green, it asks Olli to review the PR,
  and it merges once he approves.
- **Fewer "needs a closer look" verdicts:** agy's review brief learns how to judge a dependency-only PR, so a plain
  security update isn't held just because agy can't read upstream code.
- **No repeats:** an advisory the bot has handled, couldn't fix or handed off isn't reworked every day.
- **Daily summary:** Olli gets one message per run, "nothing to do" included, so a silent bot is visibly broken.

## Non-goals (v1)

- Base-image and OS-package CVEs: Alpine, PHP and the lab-images → site rebuild → chart-digest chain. This is the next
  scope, not this one.
- homeops, gpro, site-overview or any repo other than the five sites.
- Advisories that need code, config or patch changes, not just a dependency update: the bot hands these off.
- Dev-only dependencies (`--no-dev`, matching what ships and what CI audits).
- Abandoned-package reports.

## Anti-goals: failures even if it "works"

- **Bypassing review.** The bot merges anything that agy (or Olli) didn't explicitly approve on the current head, or
  merges around a red check. Two of agy's outcomes look like a pass but aren't:
  - an agy COMMENT ("needs a closer look") removes agy's review request, so branch protection would let that PR
    through;
  - when an earlier "Changes required" would otherwise hold the merge, agy turns "needs a closer look" into an
    APPROVED review whose body says a person should still check it (`STILL_LOOK` in
    `forge/config/agy-review/lib.ts`).

  The bot must treat both as "flag Olli", never as approval.
- **Uncontained Claude.** The Claude session can push, merge, open PRs, reach Forgejo with a token, or reach anything
  on the network beyond Anthropic and the Composer metadata hosts. Anything it reads (advisory text, package metadata,
  agy's review text, CI logs) is untrusted input. Its sign-in is Olli's own subscription, so losing it costs more than
  the bot.
- **Files beyond Composer's.** The bot changes files other than `composer.json` and `composer.lock`.
- **Silent breakage.** A deploy breaks a site and nobody hears about it.
- **Noise.** The same unfixable advisory produces a message every day.
- **Unbounded cost.** Every run starts Claude even when there's nothing new, or a fix loop runs without limit. Its
  usage comes out of Olli's own plan.

## What exists today (and what the bot builds on)

- **`drupal-audit` CronJob** (`kubernetes/apps/observability/drupal-audit/`), 05:00 UTC daily. It:
  - fetches each site's `composer.json` and `composer.lock` at `main` through Forgejo's raw API;
  - runs `composer audit --locked --no-dev --abandoned=ignore --no-plugins --format=json` in `composer:2.11.3`;
  - posts findings to ntfy (`alerts` topic, priority 4).

  It stays as it is. The bot runs earlier, at 03:00 UTC, so at 05:00 this job reports only what the bot left behind.
  It also keeps working as an independent check if the bot is down.
- **Site CI** (`.forgejo/workflows/ci.yml`, check `Build & Push / Build & Push (pull_request)`) runs on every PR and
  includes `composer audit --locked --no-dev --abandoned=report`. Its PHP is 8.4 and its Composer is the latest v2.
  **A PR is green only if the whole site audit is clean, so a fix PR must clear every open advisory on that site, not
  just the new one.**
- **Branch protection** on all five sites, since 2026-12-15:
  - the required check above;
  - `block_on_official_review_requests` and `block_on_rejected_reviews`;
  - a push whitelist with no users;
  - `.forgejo/CODEOWNERS` (`.* @agy-reviewer`), so every PR requests agy.
- **Deploy path:**
  - The merge to `main` triggers Build & Push.
  - ruoka-admin, leo_cal and ruskonkesateatteri also get a `[skip ci]` tag commit to
    `deploy/k8s/overlays/main/helmrelease.yaml`. kyronautopalvelu and medikabalans instead get a
    `main-<epoch>-sha-<short>` tag that homeops' Flux image automation picks up.
  - Flux `<site>-main` then rolls the site out, and the `drupal-init` initContainer runs updb/cim/deploy:hook/cr.
- **The agy runner pattern** (`forge/apply-agy-runner.sh`, LXC 133):
  - forgejo-runner runs in host mode as `runner`;
  - the job only calls `sudo -n -u agy /usr/local/bin/agy-review`;
  - only the `agy` user holds the bot token and the model sign-in;
  - an idempotent apply script stages the code from `forge/config/agy-review/` (TypeScript on Node 22, with tests).

## Constraints

- **Forgejo:** everything is homed there. The bot's PRs follow the site repos' conventions: a Conventional Commits
  title, no AI attribution in commits or PR text, and rebase-merge with the branch deleted, as the 2026-12-15 fix PRs
  were.
- **Lock resolution:** done in the site's own runtime, so PHP's version, extensions and `lib-*` versions are the
  real ones:
  - each site's Dockerfile builds `FROM` `drupal-php-fpm:8.5-fpm-alpine-…` from lab-images;
  - leo_cal also pins `config.platform.php` 8.3.0, which Composer applies on its own;
  - there's no `--ignore-platform-req`.

  Composer must be ≥ 2.11. Composer 2.7 (WSL's) rewrites `published-time`/`plugin-api-version` and gives 300–500 line
  diffs.
- **Two PHP versions:** site CI installs with PHP 8.4 (`setup-php`), while production runs 8.5, so a lock must
  install on both. That mismatch predates the bot. Moving CI to 8.5 is a separate change.
- **Composer plugins:** ruoka-admin, leo_cal and ruskonkesateatteri use `cweagans/composer-patches` 2.0 with a
  committed `patches.lock.json`, and every site allows `composer/installers`, the Drupal scaffold and others.
  Plugins run as each site's `allow-plugins` says, inside the sandbox (below).
- **Secrets:** the apply recipe reads them from OpenBao, as the other `forge/` recipes now do. The bot itself keeps no
  secret in a git repo.
- **Scope:** the bot's Forgejo account can write only to the five site repos. It isn't in `reviewers` and isn't an
  admin.

## Approaches considered

- **A. Webhook receiver on the LXC.** A small HTTP service with a shared secret that starts `claude -p` when called.
  Anything can trigger it, but it's a new listener to secure and keep running, and it has its own logs and its own
  handling of overlapping runs.
- **B. A Forgejo Actions runner on the LXC, scoped to one repo (chosen).**
  - The `operinko-labs/security-bot` repo holds a workflow with `schedule` and `workflow_dispatch`. Its single
    step runs `sudo -n -u secbot /usr/local/bin/security-run`.
  - The runner registers with that repo's own registration token, not an org token, so no other repo's job can land
    on it.
  - Benefits:
    - `workflow_dispatch` is the authenticated webhook.
    - Forgejo shows run history and logs, and has a cancel button.
    - Forgejo's concurrency handles overlapping runs.
    - Disabling the workflow is the kill switch.
- **C. A systemd timer on the LXC.** The fewest moving parts, but there's no remote trigger and no history outside the
  journal.

Olli handed over the how. B was chosen because it reuses the agy runner's proven shape and gives the trigger for free.
Olli pointed out that a repo-scoped runner removes B's one drawback (an org-wide runner).

The second decision: **the bot checks for work with a plain script before starting Claude.** It runs the same audit
as `drupal-audit` and compares the results with its log. Claude starts only for advisories it hasn't seen. Quiet days
cost no model time, and site-overview's false positives (for example its unparsed Composer hyphen ranges) never reach
the bot, because `composer audit` is the source of truth.

## Design

### Pieces

| Piece | Where |
|---|---|
| LXC 134 `security-bot` on meanie | Debian 13, unprivileged, bridge `node`, built like 133 (README "Manual state") |
| Bot code (wrapper + fixer prompt + tests) | `forge/config/security-bot/` in homeops, staged by `forge/apply-security-bot.sh` and a `just forge apply-security-bot` recipe |
| Workflow | `operinko-labs/security-bot`: `.forgejo/workflows/run.yaml`, `schedule` 03:00, 10:00 and 19:00 UTC (05:00, 12:00, 21:00 Helsinki in winter) + `workflow_dispatch`, `runs-on: security-bot`, `concurrency` one at a time |
| PHP sandbox | rootless Podman on the LXC (`nesting=1`). Each site's work runs in a container of the image its Dockerfile's `FROM` names (pinned digest, pulled through Harbor), with the work dir mounted, no credentials, and egress only through the proxy |
| agy tuning | `forge/config/agy-review/` in homeops (brief and tests), re-applied to LXC 133 |
| Egress allowlist for `claude` | a local allowlisting HTTP proxy on the LXC plus an nftables rule that drops the `claude` user's other outbound traffic |
| Forgejo user `security-bot` | team `security-bot`: write (code, pulls) on the five site repos only; token scopes `write:repository,write:issue,read:user` |
| Cluster read access | ServiceAccount `security-bot` with read on deployments, replicasets and pods (and their status) in the five site namespaces; its kubeconfig goes on the LXC |
| State | `/var/lib/security-bot/state.db` (SQLite) on the LXC |

### Users on the LXC

The `runner`/`agy` split, with one more step:

- **`runner`:** runs jobs. It can only `sudo -n -u secbot /usr/local/bin/security-run`, which takes no arguments.
- **`secbot`:** runs the deterministic wrapper. It alone holds the Forgejo token, the ntfy token, the Healthchecks URL
  and the kubeconfig. It can only `sudo -n -u claude /usr/local/bin/security-fix <workdir>`.
- **`claude`:** holds the Claude Code sign-in and nothing else. The sign-in is a long-lived token from
  `claude setup-token` on Olli's subscription (Olli's call), readable only by `claude`. It works in a fresh clone that
  `secbot` hands it, and has no Forgejo credential.
  - Its outbound traffic goes only through the local proxy, which allows the Anthropic API and the Composer metadata
    hosts the sites use (packagist, packages.drupal.org). An nftables rule (`meta skuid claude`) drops everything else
    it sends, so a prompt-injected Claude can't send the token anywhere else.
  - Claude Code's non-essential traffic (telemetry, update checks) is switched off.
  - A prompt-injected Claude can at most produce a bad diff, and the gate below and agy are there to catch that.

### A run, step by step

The workflow runs three times a day: morning, midday and night (table above). Every run does steps 1, 2, 9 and 10.
Only the morning run scans for new advisories (steps 3 to 7). The other two move open PRs along: fix rounds, re-reviews
and Olli's approvals. *(Olli's call: hourly would burn too much quota.)* A run with nothing to act on starts no model at
all.

1. **Start.**
   - Ping Healthchecks `/start`.
   - Take a lock.
2. **Advance open PRs.** For each open PR by `security-bot`, apply the PR rules in step 8.
3. **Scan.** For each site, fetch `composer.json` and `composer.lock` at `main` and run `composer audit --locked
   --no-dev --abandoned=ignore --no-plugins --format=json`, as `drupal-audit` does.
4. **Filter.** For each site, the open findings are keyed on (site, advisory id, package, installed version). The site
   gets a fix attempt only when both hold:
   - at least one key is new, or one whose 30-day quiet period has ended;
   - the site has no `security-bot` PR in `pr-open` state. A PR flagged to Olli doesn't block: when a new attempt
     starts for that site, the bot closes the old PR with a comment linking the new one, which carries every open
     advisory. *(Builder-check call: otherwise one flagged PR would stop the bot for that site until Olli closes it by
     hand.)*

   A Renovate PR that is already open doesn't block the bot. Whichever merges second gets rebased by Renovate.
5. **Fix.** This step has a cap of 5 new PRs per day, one per site.
   - `secbot` clones the site's `main` into a work directory owned by `claude`, with no credentials in the remote URL.
   - It writes the brief: every open advisory on the site (package, installed version, affected range, link). It
     includes every one, not just the new ones, because CI fails on any.
   - It runs the fix pipeline (below). The pipeline ends `fixed` (a diff that passed the gate and a clean review) or
     `cannot-fix` (with a reason).

   A fix round on an open PR (step 8) runs the same pipeline on the PR branch. The trigger goes into the brief as
   untrusted data: agy's open findings or the failing CI job's log. A review from Olli goes in too, as guidance.
6. **Gate.** `secbot` checks the result deterministically:
   - the diff touches only `composer.json` and/or `composer.lock`;
   - `composer.json` is parsed and compared key by key. Only `require` (and `conflict`) may change: a version
     constraint on an existing entry, or a new `require` entry for a package that is already in the lock (to push a
     transitive dependency up). Any change to `repositories`, `scripts`, `config` (including `allow-plugins`), `extra`
     (including patches), `autoload` or anything else fails the gate. *(Builder-check call: site CI runs
     `composer install` with plugins and scripts, so those keys would execute.)*
   - `composer validate` passes;
   - `composer install --no-dev --dry-run` resolves in the site's sandbox image (PHP 8.5) and on PHP 8.4 (CI's);
   - `patches.lock.json` is unchanged; a fix that needs a patch change goes to Olli;
   - `composer audit --locked --no-dev` on the new lock is clean.

   Major-version moves are listed in the PR body, not blocked. When a new PR fails the gate, there's no PR: the bot
   records `no-fix` and tells Olli in the summary. When a fix round fails the gate, nothing is pushed and the bot flags
   Olli in on the PR (below).
7. **PR.**
   - Push branch `security/<site>-<utc-stamp>` as `security-bot` (the UTC time, `yyyymmddThhmmssZ`).
   - Open the PR, titled `fix(deps): <package> <from> → <to>[, …] for <advisory ids>`.
   - `secbot` builds the body from the diff and the audit data. Claude's rationale appears quoted under its own
     heading, as data.
   - CODEOWNERS requests agy.
8. **PR rules.** These apply to the PR's current head commit, on every run, until the PR is merged or closed:
   - **Merge (rebase, delete branch)** only when both hold:
     - the required check on the head is `success`;
     - the latest review on the head from agy is `APPROVED` and is a plain approval (not the `STILL_LOOK`
       approval), or Olli's latest review on the head is `APPROVED`.
   - **Fix round.** Claude runs a fix round (step 5), then the bot gates it (step 6), pushes, and re-requests agy. This
     happens when either holds:
     - agy's latest review is `REQUEST_CHANGES` ("Changes recommended" or "Changes required");
     - the required check is `failure`.

     Each fix round is one run of the fix pipeline, so the reviewer sees the change before agy does again. At most 3
     fix rounds per PR. Once they're used up, the bot flags Olli in.
   - **Re-request agy once** if agy posted only a failure or quota-skip notice (a temporary state, not a verdict).
     A second such notice flags Olli in.
   - **Flag Olli in** when:
     - agy's latest review is a COMMENT ("needs a closer look"), or the `STILL_LOOK` approval;
     - the fix rounds are used up, or a fix round ends `cannot-fix` (including review findings the pipeline couldn't
       clear);
     - agy failed twice;
     - someone other than the two bots and Olli commented;
     - the head changed under the bot.
   - **Olli's review.** Once Olli is flagged in, his review decides:
     - `APPROVED` on the head, with CI green: merge.
     - `REQUEST_CHANGES`: his review goes to Claude as a fix round (his text is guidance, not untrusted data, but the
       gate still applies). The bot pushes and asks Olli to review again, not agy. These rounds don't count against
       the 3.
     - Closed: the bot records `handed-off` and stops.
   - **Keep waiting** otherwise. A PR with no verdict after 24 hours flags Olli in.
9. **Verify the rollout.** This runs after each merge, with a 45-minute timeout.
   - Wait until the site's Deployment runs the image built from the merge commit and the new pod's `drupal-init`
     exited 0. For the three repos that commit image tags, that means after the tag commit. For kyronautopalvelu
     and medikabalans, it means after image automation updates homeops.
   - Then re-run the audit on the new `main` to confirm it's clean.
   - A failure or timeout goes out as a high-priority ntfy.
10. **Summary.**
    - One ntfy message per run, including "nothing to do": merged, waiting, handed off, still quiet.
    - Ping Healthchecks success. A failed run pings `/fail`.

### The fix pipeline

This is a light version of how a person works with the superpowers skills: plan, implement, review with fresh eyes,
then loop. `secbot` drives it as separate `claude -p` sessions, one per stage, so each stage starts with fresh context.
The wrapper, not a model, picks each stage's model and counts rounds. *(My call over having one Claude session spawn
subagents: the wrapper can then guarantee fresh context, enforce the caps, and gate every diff.)*

1. **Coordinator: Opus 5.5.**
   - Reads the brief, the site's `composer.json`/`composer.lock`, and the reviewer's or agy's findings from earlier
     rounds.
   - Investigates in the sandbox (`composer why`, `why-not`, `show`, `outdated`, `update --dry-run`).
   - Writes `plan.md`: the cause, the version moves, any `composer.json` constraint change, and the risks.
   - Writes `plan.json` with `complexity: simple | complex`, or `cannot-fix` with a reason. *Simple* means named
     version moves within the existing constraints, with no `composer.json` change. Everything else is *complex*.
   - Edits nothing.
2. **Implementer: Sonnet 5.5 for simple, Opus 5.5 for complex.** It's a fresh session that gets the brief and the
   plan only. It makes the change with Composer in the sandbox and writes `result.json`. A simple plan that fails the
   gate gets one retry on Opus.
3. **Gate.** The deterministic checks (step 6). A failure goes back to the coordinator as a finding.
4. **Reviewer: Opus 5.5, a fresh session.**
   - Gets the brief, the plan, the diff and the gate's output, but not the implementer's reasoning.
   - Read-only: it can run Composer's inspection commands in the sandbox and edits nothing.
   - Returns `findings` (each with a severity) and `verdict: clean | changes`.
5. **Back to the coordinator.**
   - **Clean:** the change goes on: a new PR (step 7), or a push and a re-request on an open PR.
   - **Findings:** the coordinator plans the fix from them and the loop runs again from step 2.
   - At most 2 internal fix rounds per pipeline run. Findings still open after that mean `cannot-fix` for a new PR,
     and flag Olli in for an open one.

**Tools by stage:**
- Coordinator and reviewer: file reads and `sbx composer …` (inspection and `--dry-run` only).
- Implementer: also file edits in the work directory and `sbx composer …`/`sbx php …`.
- No stage gets MCP servers, web tools or Forgejo.
- `sbx` runs its arguments in the site's sandbox container (see Pieces).

Each stage has its own time and turn limits. Start at 10 min and 30 turns for the coordinator and the reviewer, and
20 min and 40 turns for the implementer.

### The seen log

SQLite with one row per finding key, plus a history of PRs.

- **States:** `pr-open` (PR number, fix rounds used), `flagged` (waiting on Olli), `merged`, `handed-off` (Olli
  closed the PR), `no-fix` (Claude said `cannot-fix`, or the gate failed before there was a PR).
- `handed-off` and `no-fix` stay quiet for 30 days; `flagged` stays quiet while its PR is open. After that, a finding that's still open comes back once in the
  summary and gets one fresh attempt.
- When a site's installed version of a package changes, the old key is gone and any new finding is new.
- `merged` rows are kept as history.

### Flagging Olli in

Flagging Olli in means:

- a review request on the PR for `ollie-admin`. He is on the approvals allowlist, so his approval counts. His pending
  request also holds the merge under `block_on_official_review_requests`, so nothing merges around him.
- a PR comment mentioning `@ollie-admin`, saying why in one or two sentences (agy's verdict and reason, the gate
  failure, or the CI step that's still red);
- an ntfy message at priority 4 (the same topic and look as `drupal-audit`), with the site, the advisories, the reason
  and the PR link.

The PR stays open. A later attempt on the same site closes it, linking the new one (step 4). There are no Forgejo
issues in v1.

### Tuning agy for dependency-only PRs

Today agy's brief (`briefOf` in `forge/config/agy-review/lib.ts`) asks for "needs_human" whenever a change depends on
"behaviour of an outside service or of the running system", and an upstream package update always does. The change
adds a section to the brief, used when every changed file is a dependency manifest or lock file (`composer.json`,
`composer.lock`). The section tells agy to:

- judge what it can check from the diff: whether each version move is the one the advisories in the PR body call for
  (or needed to reach it), stays within the constraint's intent, adds no package that isn't needed for the fix, and
  doesn't touch package sources, scripts, plugins or patches;
- not use "needs_human" just because the upstream code isn't in the diff: CI's install and audit and the deploy's
  `drupal-init` cover the runtime;
- still use "needs_human" for a Drupal core minor or major move, a major move of any other package, a removed
  package, or anything outside `require`/`conflict` in `composer.json`;
- use "request_changes" for a move larger than the fix needs.

It goes in with tests for both briefs (a dependency-only diff gets the section, a mixed diff doesn't), and LXC 133 is
re-applied. Renovate's PRs still skip agy, as today.

### Kill switch and limits

- **Off switches:**
  - disabling `run.yaml` in `operinko-labs/security-bot` stops all runs;
  - cancelling the run in Forgejo stops the current one.
- **Limits:**
  - 5 new PRs per day;
  - one open bot PR per site;
  - 3 fix rounds per PR, then Olli;
  - per-stage time and turn limits, and 2 internal rounds per pipeline run (the fix pipeline);
  - Claude runs only when step 4 finds something new or a PR needs a fix round.
  - If Claude hits the subscription's usage limit, the run counts it as temporary: no handoff, no seen-log change,
    and the next scheduled run tries again.

## Left to the builder

- **Sandbox:** rootless Podman in the unprivileged LXC (check it works with `nesting=1`, and how `sbx` forces the
  proxy and drops credentials), plus a PHP 8.4 image for the gate's CI-side dry run.
- **Language and structure:** match agy-review (TypeScript on Node 22, `node --test`) unless there's a reason not to.
- **Claude Code wiring:**
  - exact CLI flags for headless, non-interactive runs;
  - the per-stage tool allowlists, and the prompts for each stage;
  - the model ids (`claude-opus-5-5`, `claude-sonnet-5-5`), kept in one config file;
  - where the sign-in lives under `~claude`;
  - tuning the per-stage turn and time limits.
- **OpenBao:** the path layout for the bot's secrets, and how the apply reads them.
- **Healthchecks:** the check's name and schedule.
- **Egress proxy:** which proxy (tinyproxy, squid or similar), the exact host list (check what `claude -p` and
  Composer's metadata calls actually reach), and checking that the `skuid` rule works in the unprivileged LXC.
- **Workflow file:** the exact `run.yaml`, and whether the repo also holds a README.
- **ServiceAccount and kubeconfig:** how they're made and delivered (homeops manifest + a token in OpenBao).
- **Tests:**
  - the pipeline's control flow: complexity picks the model, a failed gate goes back to the coordinator, the round
    cap, and `cannot-fix`;
  - the merge rules (each agy review state and comment case);
  - the gate (each rejection);
  - the seen-log filter (new, quiet, expired, version changed).

  All of them run without Forgejo or Claude.

## Decided by Olli

- **Claude sign-in:** a `claude setup-token` token on Olli's own subscription, not a separate API key. The `claude`
  user's egress allowlist follows from this.
- **Review flow:** fix, commit and open the PR; wait for agy, fix what it finds and ask for a re-review; merge once
  approved and CI is green.
- **agy tuning:** agy should handle dependency-only cases better, and for what's left the bot needs a way to flag Olli
  in.
- **Schedule:** a few runs a day (morning, midday, night), not hourly, to save quota.
- **Platform:** don't resolve with platform checks turned off. Composer has to see each site's real PHP and library
  versions.
- **Usage limit:** hitting the subscription's limit is temporary: retry on the next run, no flag.
- **Fix pipeline:** a light version of the superpowers flow: a coordinator plans, an implementer picked by complexity
  (Sonnet for simple, Opus for complex) fixes, a fresh-context model reviews, and the loop repeats until the review is
  clean. Only then does it go to a PR and agy.
