# Security-update bot for the Drupal sites

Date: 2026-12-15
Status: design, awaiting approval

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
- **Merge gate:** it merges only through the existing gates: required CI green on the PR head, plus agy's approval.
  Branch protection already enforces both on all five repos.
- **No repeats:** an advisory the bot has handled, couldn't fix or handed off isn't reworked every day.
- **Daily summary:** Olli gets one message per run, "nothing to do" included, so a silent bot is visibly broken.

## Non-goals (v1)

- Base-image and OS-package CVEs: Alpine, PHP and the lab-images → site rebuild → chart-digest chain. This is the next
  scope, not this one.
- homeops, gpro, site-overview or any repo other than the five sites.
- Advisories that need code, config or patch changes, not just a dependency update: the bot hands these off.
- Retrying a red CI run or answering agy's review comments: in v1 the bot hands off instead.
- Dev-only dependencies (`--no-dev`, matching what ships and what CI audits).
- Abandoned-package reports.

## Anti-goals: failures even if it "works"

- **Bypassing review.** The bot merges anything agy didn't explicitly approve, or merges around a red check. An agy
  COMMENT ("needs a closer look") removes agy's review request, so branch protection would let that PR through. The
  bot must treat a COMMENT as "stop", not as unblocked.
- **Uncontained Claude.** The Claude session can push, merge, open PRs or reach Forgejo with a token. Anything it reads
  (advisory text, package metadata, changelogs) is untrusted input.
- **Files beyond Composer's.** The bot changes files other than `composer.json` and `composer.lock`.
- **Silent breakage.** A deploy breaks a site and nobody hears about it.
- **Noise.** The same unfixable advisory produces a message every day.
- **Unbounded cost.** Every run starts Claude even when there's nothing new.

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
- **Lock resolution:** done with Composer ≥ 2.11 against PHP 8.4, as CI does, using
  `--no-install --no-scripts --no-plugins --ignore-platform-req=ext-*`. Composer 2.7 (WSL's) rewrites
  `published-time`/`plugin-api-version` and gives 300–500 line diffs.
- **Secrets:** the apply recipe reads them from OpenBao, as the other `forge/` recipes now do. The bot itself keeps no
  secret in a git repo.
- **Scope:** the bot's Forgejo account can write only to the five site repos. It isn't in `reviewers` and isn't an
  admin.

## Approaches considered

- **A. Webhook receiver on the LXC.** A small HTTP service with a shared secret that starts `claude -p` when called.
  Anything can trigger it, but it's a new listener to secure and keep running, and it has its own logs and its own
  handling of overlapping runs.
- **B. A Forgejo Actions runner on the LXC, scoped to one repo (chosen).**
  - The `operinko-labs/security-bot` repo holds a workflow with `schedule` (daily) and `workflow_dispatch`. Its single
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
| Workflow | `operinko-labs/security-bot`: `.forgejo/workflows/run.yaml`, daily 03:00 UTC + `workflow_dispatch`, `runs-on: security-bot`, `concurrency` one at a time |
| Forgejo user `security-bot` | team `security-bot`: write (code, pulls) on the five site repos only; token scopes `write:repository,write:issue,read:user` |
| Cluster read access | ServiceAccount `security-bot` with read on deployments, replicasets and pods (and their status) in the five site namespaces; its kubeconfig goes on the LXC |
| State | `/var/lib/security-bot/state.db` (SQLite) on the LXC |

### Users on the LXC

The `runner`/`agy` split, with one more step:

- **`runner`:** runs jobs. It can only `sudo -n -u secbot /usr/local/bin/security-run`, which takes no arguments.
- **`secbot`:** runs the deterministic wrapper. It alone holds the Forgejo token, the ntfy token, the Healthchecks URL
  and the kubeconfig. It can only `sudo -n -u claude /usr/local/bin/security-fix <workdir>`.
- **`claude`:** holds the Claude Code sign-in and nothing else. It works in a fresh clone that `secbot` hands it, and
  has no Forgejo credential. A prompt-injected Claude can at most produce a bad diff, and the gate below and agy are
  there to catch that.

### A run, step by step

1. **Start.**
   - Ping Healthchecks `/start`.
   - Take a lock.
2. **Advance open PRs first.** For each open PR by `security-bot`, apply the merge rules below. A run that timed out
   yesterday finishes here.
3. **Scan.** For each site, fetch `composer.json` and `composer.lock` at `main` and run `composer audit --locked
   --no-dev --abandoned=ignore --no-plugins --format=json`, as `drupal-audit` does.
4. **Filter.** For each site, the open findings are keyed on (site, advisory id, package, installed version). The site
   gets a fix attempt only when both hold:
   - at least one key is new, or one whose 30-day quiet period has ended;
   - the site has no `security-bot` PR the bot is still waiting on. A handed-off PR doesn't block: when a new
     attempt starts for that site, the bot closes the old PR with a comment linking the new one. *(Builder-check
     call: otherwise one handoff would stop the bot for that site until Olli closes the PR by hand.)*

   A Renovate PR that is already open doesn't block the bot. Whichever merges second gets rebased by Renovate.
5. **Fix.** This step has a cap of 5 PRs per run, one per site.
   - `secbot` clones the site's `main` into a work directory owned by `claude`, with no credentials in the remote URL.
   - It writes the brief: every open advisory on the site (package, installed version, affected range, link). It
     includes every one, not just the new ones, because CI fails on any.
   - `security-fix` runs `claude -p` headless with that brief and the fixer rules:
     - update only what's needed to leave `composer audit` clean, with the smallest version moves that do it;
     - change only `composer.json` and `composer.lock`;
     - use the Composer flags above;
     - never bump Drupal core's major or minor version unless the advisory requires it;
     - write `result.json` with `fixed` or `cannot-fix`, a reason and a one-paragraph rationale.
   - Claude's tools are limited to file reads and edits in the work directory, `composer` (always with
     `--no-scripts --no-plugins`) and read-only `git`. It gets no bare `php`, no MCP servers and no web access.
     *(Builder-check call: no `php`, because it would let Claude run arbitrary code.)*
   - The run has time and turn limits (start at 20 min and 40 turns per site).
6. **Gate.** `secbot` checks the result deterministically:
   - the diff touches only `composer.json` and/or `composer.lock`;
   - `composer.json` is parsed and compared key by key. Only `require` (and `conflict`) may change: a version
     constraint on an existing entry, or a new `require` entry for a package that is already in the lock (to push a
     transitive dependency up). Any change to `repositories`, `scripts`, `config` (including `allow-plugins`), `extra`
     (including patches), `autoload` or anything else fails the gate. *(Builder-check call: site CI runs
     `composer install` with plugins and scripts, so those keys would execute.)*
   - `composer validate` passes;
   - `composer install --no-dev --dry-run` resolves;
   - `composer audit --locked --no-dev` on the new lock is clean.

   Major-version moves are listed in the PR body, not blocked. Any failure means no PR: the bot hands the site off
   (below) with the reason.
7. **PR.**
   - Push branch `security/<site>-<yyyymmdd>` as `security-bot`.
   - Open the PR, titled `fix(deps): <package> <from> → <to>[, …] for <advisory ids>`.
   - `secbot` builds the body from the diff and the audit data. Claude's rationale appears quoted under its own
     heading, as data.
   - CODEOWNERS requests agy.
8. **Wait and merge.** Poll each PR this run opened for up to 2 hours, then leave the rest for step 2 of the next run.
   Merge rules, applied to the PR's current head commit:
   - **Merge (rebase, delete branch)** only when both hold:
     - the required check on the head is `success`;
     - agy's latest review on the head is `APPROVED`.
   - **Re-request agy once** if agy posted only a failure or quota-skip notice (a temporary state, not a verdict),
     then keep waiting. A second such notice hands off.
   - **Hand off** in any of these cases (comment on the PR, leave it open, never merge it later on its own):
     - the check is `failure` or `error`;
     - agy's latest review is `REQUEST_CHANGES` or `COMMENT`;
     - anyone other than the two bots commented;
     - the head changed under the bot.
   - **Keep waiting** otherwise.
9. **Verify the rollout.** This runs after each merge, with a 45-minute timeout.
   - Wait until the site's Deployment runs the image built from the merge commit and the new pod's `drupal-init`
     exited 0. For the three repos that commit image tags, that means after the tag commit. For kyronautopalvelu
     and medikabalans, it means after image automation updates homeops.
   - Then re-run the audit on the new `main` to confirm it's clean.
   - A failure or timeout goes out as a high-priority ntfy.
10. **Summary.**
    - One ntfy message per run, including "nothing to do": merged, waiting, handed off, still quiet.
    - Ping Healthchecks success. A failed run pings `/fail`.

### The seen log

SQLite with one row per finding key, plus a history of PRs.

- **States:** `pr-open` (PR number), `merged`, `handed-off` (reason, PR if any), `no-fix` (Claude said `cannot-fix`,
  or the gate failed).
- `handed-off` and `no-fix` stay quiet for 30 days. After that, a finding that's still open comes back once in the
  summary and gets one fresh attempt.
- When a site's installed version of a package changes, the old key is gone and any new finding is new.
- `merged` rows are kept as history.

### Handing off

A handoff means:

- the PR stays open for Olli to merge or close (a later attempt on the same site closes it, step 4);

- an ntfy message at priority 4 (the same topic and look as `drupal-audit`), with the site, the advisories, the reason
  and the PR link if there is one;
- a comment on the PR when there is one.

There are no Forgejo issues in v1.

### Kill switch and limits

- **Off switches:**
  - disabling `run.yaml` in `operinko-labs/security-bot` stops all runs;
  - cancelling the run in Forgejo stops the current one.
- **Limits:**
  - 5 PRs per run;
  - one open bot PR per site;
  - Claude limits per site (step 5);
  - Claude runs only when step 4 finds something.

## Left to the builder

- **Composer on the LXC:** Debian 13's `php8.4-cli` plus a pinned `composer.phar` matching `drupal-audit`'s 2.11.x
  (recommended: it matches CI's PHP 8.4), or Docker with `composer:2` (needs `nesting=1`). The result must keep lock
  metadata as Composer ≥ 2.11 writes it.
- **Language and structure:** match agy-review (TypeScript on Node 22, `node --test`) unless there's a reason not to.
- **Claude Code wiring:**
  - exact CLI flags for headless, non-interactive runs;
  - the tool allowlist;
  - where the sign-in lives under `~claude`;
  - model choice;
  - the turn and time limits.
- **OpenBao:** the path layout for the bot's secrets, and how the apply reads them.
- **Healthchecks:** the check's name and schedule.
- **Workflow file:** the exact `run.yaml`, and whether the repo also holds a README.
- **ServiceAccount and kubeconfig:** how they're made and delivered (homeops manifest + a token in OpenBao).
- **Tests:**
  - the merge rules (each agy review state and comment case);
  - the gate (each rejection);
  - the seen-log filter (new, quiet, expired, version changed).

  All of them run without Forgejo or Claude.

## Open questions for Olli

- **Claude sign-in for the bot:** a subscription token (`claude setup-token`, counted against the same plan as Olli's
  sessions) or an API key with its own spend cap. This changes how cost is bounded and what the apply installs.
