# agy PR reviewer on Forgejo — design

Date: 2026-12-02
Status: approved 2026-12-02

## Intent

Olli has a Google AI Pro subscription (taken for other reasons) whose Antigravity
CLI (`agy`) quota sits idle. Put it to work as a Copilot-style PR reviewer on
`forgejo.vaderrp.com`: a bot account that can be added as a reviewer on a pull
request (by hand, or by default in chosen repositories), reads the whole
checkout, and posts review comments with suggested fixes as diffs.

The second reason is the agentic loop. A Claude Code session that follows a PR
with the `forgejo-pr` plugin is woken by new comments and review comments, so it
can react to the bot's findings, push a fix, and ask the bot to review again.

## Goals

- A Forgejo user (proposed name `agy-reviewer`) that shows up in the PR
  "Reviewers" picker for `operinko-labs` repositories.
- Requesting that user as a reviewer starts a review. Nothing else does.
- The reviewer reads the PR diff **and** any other file in the checkout it
  needs for context.
- It posts one Forgejo review: a summary, plus code comments on the lines it
  flags, each with the problem and a suggested fix in a ```diff block.
- A Claude session following the PR via `forgejo-pr` wakes up when the review
  lands (including "no findings" and "review failed" outcomes).
- A repository can make the bot a default reviewer through `CODEOWNERS`.

## Non-goals

- Re-reviewing on every push. A new review needs a new review request
  (Forgejo's "re-request review", or the forgejo MCP `create_review_requests`
  from a Claude session after it pushes a fix).
- The bot merging, pushing, or running the PR's code, tests or any command.
  (Approving and requesting changes became goals on 2026-12-02, at Olli's
  request.)
- Answering `@mentions` or holding conversations in the PR (that is the
  forge-bot model; not wanted now).
- Reviewing fork PRs from outside contributors (the org is private and
  single-tenant).
- Using a Gemini API key or any billing other than the AI Pro subscription.

## Anti-goals (would make this a failure even if it works)

- ~~The bot blocks merges or adds required-review friction.~~ Superseded: Olli
  makes the bot's verdict gate merges through branch rules. The anti-goal now is
  the bot approving something it found problems in, or leaving a PR blocked by
  its own pending request.
- The Google login leaks into general CI (the Docker runners 131/132 or any
  Actions secret readable by every workflow).
- Quota is burnt on work-in-progress pushes or Renovate noise nobody asked for.
- A Claude session waiting on the review is never woken because the bot failed
  silently.

## Constraints and facts this design rests on

- **Forgejo Actions fires on review requests.** The Forgejo docs only list the
  common `pull_request` types, but the code handles `review_requested`:
  `services/actions/notifier.go` (`PullRequestReviewRequest` sends
  `HookEventPullRequestReviewRequest` with action `review_requested` and a
  `requested_reviewer` user) and `modules/actions/workflows.go`
  (`matchPullRequestEvent` matches it under `pull_request`). So
  `on: pull_request: types: [review_requested]` plus
  `if: github.event.requested_reviewer.login == 'agy-reviewer'` is the trigger. No
  webhook or extra service.
- **CODEOWNERS** in Forgejo automatically requests reviews from the listed users
  when a PR touches matching paths, which fires the same event. That is the
  "default reviewer" mechanism.
- **Secrets on `pull_request`.** For same-repo branches Actions runs normally;
  for fork heads, secrets are absent and the token is read-only. The design does
  not need Actions secrets at all (see the bot token, below).
- **`forgejo-pr` wakes on comment-count changes.** It sums `comments` and
  `review_comments` from the PR API and ignores an approval with no comment. A
  review with code comments raises `review_comments`. Whether a review whose
  only content is its body raises either count is **not verified**. The
  builder must check it (see "Waking the session").
- **Existing runners** (LXC 131/132, `forge/apply-runner.sh`) run every job in
  Docker with the host's Docker socket; the README already records that a
  job there is effectively root on the LXC. The Google login must not go there.
- **`antigravity-delegate`** (the `antigravity` plugin v3.0.0 from the
  `spider-claude-mods` marketplace, MIT, author anderson-spider; installed
  locally at `~/.claude/plugins/marketplaces/spider-claude-mods/plugins/antigravity`)
  already does the hard part. It drives `agy acp` and answers every permission
  request agy makes by a policy: in `--mode read-only` reads inside the task
  folder and web fetch/search are allowed, while edits and **all** commands are
  refused. agy 1.5's CLI has no grep, find or list tool (only `read_file`, plus
  `run_command`, which read-only refuses), so agy-review adds `--repo-tools`
  to the vendored copy: the delegate runs `repo-tools.ts` as the session's MCP
  server `repo` (ACP `session/new` `mcpServers`), whose `grep`, `find_files`
  and `list_dir` stay inside the review worktree, and the policy allows
  exactly those three by name (`mcp_repo_*`, kind `other`). The probe on
  2026-12-02 showed agy honours per-session MCP servers and still asks
  permission for each of their tool calls. `--role review --base <ref>` reviews `<ref>...HEAD` in a throwaway
  worktree, writes the diff into it, and asks for findings as a JSON block
  (`priority P0–P3, title, path, line, detail`), checked into `findings.json`.
  It checks quota first (warns under 30% of a window, refuses under 10%
  without `--force`), and has exit codes 0/1/3/4/130. It needs Node ≥ 22.18
  and agy (measured on 1.5.11). It uses a private agy home, so the reviewer's agy
  runs without MCP servers, hooks or skills.
- **The ToS question stays open.** Running agy unattended on a server with a
  personal subscription may be outside Google's terms. Olli has chosen to
  proceed; the review-on-request-only rule keeps usage at human scale.

## Approaches considered

1. **forge-bot (AgentaaU/forge-bot)**, rejected. It is an @-mention coding agent,
   not a reviewer, and doesn't review a PR when it's opened. The repository has
   no license, is two months old with one maintainer, and runs as a root systemd
   service. It runs `agy` with `--dangerously-skip-permissions` and a push token.
2. **A webhook service in the cluster**, rejected. It isn't needed, because
   Actions already receives `review_requested`.
3. **The existing Docker runners with the Google login stored as an Actions
   secret**, rejected. The login would be readable by every workflow in the
   org, and the OAuth refresh can replace the login and quietly break the
   secret.
4. **A dedicated host-mode runner LXC running `agy` (chosen).** `agy` is logged
   in once on that machine and refreshes its own login. Only workflows asking
   for the `agy` label land there, and the review logic lives on the LXC, so
   repositories carry only a small workflow.

## Design

### Pieces

| Piece | Where it lives | What it is |
|---|---|---|
| `agy-reviewer` Forgejo user | Forgejo (manual, recorded in `forge/README.md`) | Bot account; read access to the `operinko-labs` repos it reviews (a read-only org team); an access token with `write:repository` (reviews), `write:issue` (plain PR comments; found missing on the pilot) and `read:user`. Read access is enough to be a requestable reviewer on a **private** repo (Forgejo's `GetReviewers` accepts anyone who can read a private repo; public repos need write) and keeps its reviews "unofficial", so a pending request can never block a merge. The builder confirms the picker lists it before going further; if it does not, stop and ask rather than granting write |
| agy runner LXC | meanie, proposed VMID 133, `192.168.7.33` (builder verifies both are free) | Debian, unprivileged, small (2 cores, 4 GB RAM, ~16 GB disk). forgejo-runner (same version as 131/132), registered at org scope `operinko-labs` with a single **host** label `agy:host`, `capacity: 1` |
| `forge/apply-agy-runner.sh` + `just forge apply-agy-runner` | homeops `forge/` | Idempotent apply in the style of `apply-runner.sh`. It installs Node ≥ 22.18, git, jq and curl, the runner config, systemd unit, a pinned copy of `antigravity-delegate`, the `agy-review` script, and the bot token file |
| `agy-review` script | homeops `forge/config/agy-review/` → `/usr/local/bin/agy-review` on the LXC | Runs one review and posts it (below) |
| Bot token | `forge/secrets.sops.yaml` (`agy_reviewer_token`) → `/etc/agy-review/token` (0600, runner user) | Never an Actions secret |
| Caller workflow | each opted-in repo: `.forgejo/workflows/agy-review.yml` | ~15 lines (below) |
| Default reviewer | each repo that wants it: `CODEOWNERS` (`.forgejo/CODEOWNERS`) | e.g. `* @agy-reviewer` or narrower paths |
| agy login | the LXC, the runner user's home | One manual sign-in, recorded as manual state in `forge/README.md` |

### Caller workflow (per repository)

```yaml
on:
  pull_request:
    types: [review_requested]
jobs:
  review:
    # Renovate PRs: CODEOWNERS requests made on Renovate's behalf are skipped
    # silently; a request made by a person (sender != renovate) still runs.
    if: >-
      github.event.requested_reviewer.login == 'agy-reviewer' &&
      github.event.sender.login != 'renovate'
    runs-on: agy
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}
      - run: agy-review
```

`agy-review` reads everything else from the event payload
(`$GITHUB_EVENT_PATH`): repo, PR number, base branch, head SHA, title and body.
The logic is not repeated across repos, and changing it means re-running
`just forge apply-agy-runner`.

### `agy-review` flow

1. From the event: owner/repo, PR index, base ref, head SHA, PR title/body.
2. Make sure `origin/<base>` is present (`git fetch origin <base>`).
3. Write a brief (the "focus" `antigravity-delegate` adds to its review
   prompt):
   - The PR title and description, as context.
   - Read `AGENTS.md` / `CLAUDE.md` if the repo has them, for its conventions.
   - For each finding, also give a `suggestion` field: a unified diff
     against the head that would fix it, or omit it when no local fix makes
     sense.
4. Run
   `antigravity-delegate run --mode read-only --role review --base origin/<base> --brief-file <brief> --json`.
5. Get the findings from the last ```json block of the task's `answer.md`.
   Parse it itself rather than using `findings.json`, because the delegate's
   checker drops unknown fields such as `suggestion`. Validate it the same way
   `findingsOf` does.
6. Post **one** review,
   `POST /api/v1/repos/{owner}/{repo}/pulls/{index}/reviews` as `agy-reviewer`:
   - `event` and heading (changed 2026-12-02 at Olli's request; it was `COMMENT`
     only):
     - Any P0/P1 finding: `REQUEST_CHANGES`, "🔴 Changes required".
     - Any P2 finding: `REQUEST_CHANGES`, "🟡 Changes recommended".
     - Otherwise, agy's `"verdict": "needs_human"` (secrets, access rules,
       migrations, outside services it cannot verify): `COMMENT`, "🔵 Needs a
       closer look".
     - Otherwise: `APPROVED`, "🟢 Looks good".

     The brief asks agy for `verdict`, `reason`, `summary`, `changes` and
     `files` next to `findings`. The body follows Copilot's layout: a reason
     line, open issues by severity (P0–P3 shown as Critical/High/Medium/Low), a
     collapsible "What changed in this PR" with a File | Description table, and a
     footer with the model and range. On a branch whose rule has `agy-reviewer` on
     its approvals allowlist the verdicts are official: an approval satisfies the
     required approval and a rejection blocks. So an approval has to be earned:
     agy said `"approve"`, no finding is P0–P2, and every finding fit the format.
     A missing verdict or unreadable findings give "needs a closer look"; agy's
     `"request_changes"` without a P0–P2 finding gives "changes recommended"
     (fixes from the final review). `commit_id` = head SHA.
   - An approve or request-changes review replaces the bot's pending request:
     Forgejo's "latest review" (`GetReviewByIssueIDAndUserID`) only considers
     Approve, Reject and Request, never Comment. So a plain re-request starts a new
     review. (The old `COMMENT`-only reviews left the request pending, which is
     why re-requests did nothing on the pilot.)
   - Before a plain comment (failure, quota skip), the bot removes its own
     request (`DELETE /pulls/{index}/requested_reviewers`, shown as "refused to
     review"). Forgejo allows that only while its latest review is the request,
     so it happens before the comment. A plain re-request then works there too.
   - `body`: the summary. It gives the finding count by priority, the model and
     the reviewed range. It lists findings whose line is not in the diff and so
     can't be a code comment, with their suggestion diffs.
   - `comments`: one per finding on a changed line (`path`, `new_position` =
     line). The body is `**[P1] title**`, then the detail, then the suggestion
     in a ```diff block.
7. Outcomes other than a review, each posted so a waiting session wakes:
   - **No findings:** an `APPROVED` review whose body says so. The review run
     finishing on the head commit wakes a `forgejo-pr` session either way.
   - **Quota too low** (exit 1 with the quota reason): a comment saying the
     review was skipped and when the quota resets.
   - **agy signed out / missing** (exit 3), **failed** (1), **needs approval**
     (4) or **timeout**: a short comment naming the reason. The job also fails,
     so it shows red in Actions.
8. Leave the delegate's task folder in place (it keeps 50 tasks / 7 days) for
   debugging.

Failures outside the script:
- `agy-review` passes `--minutes 35`, so it ends and reports before the job's
  45-minute kill.
- The caller workflow has a final `if: failure()` step that posts "review
  failed (job error)". This covers checkout failures.
- A runner LXC that is down leaves the job queued with no comment. That gap is
  accepted and noted in `forge/README.md`: no new monitoring.

### Waking the session

`forgejo-pr` sees comment counts, not review bodies. The builder must check on a
test PR whether a body-only `COMMENT` review raises `comments` or
`review_comments` in `GET /pulls/{index}`:

- If it does, every outcome is a review.
- If it does not, outcomes with no code comments (no findings, skipped, failed)
  are posted as a plain PR comment (`POST /issues/{index}/comments`) instead.

### Re-review loop

A Claude session that fixed the findings re-requests `agy-reviewer` through
`create_review_requests`. Forgejo fires `review_requested` again and a new
review covers the new head. Each review stands alone. Older reviews are not
edited or resolved by the bot.

A plain re-request fires `review_requested` after every outcome (step 6).
Checked on the pilot: run 1755 posted request changes, and a plain re-request
started run 1758. When a run dies before posting, the request stays pending and
the fallback is remove + add.

`CODEOWNERS` is read from the repository's **default branch** only
(`PullRequestCodeOwnersReview`), not from the PR's base branch. It is applied
when a PR is opened (not WIP) or its WIP prefix is removed, never on a push, and
the request's sender is the PR's author (`ReviewRequestNotify` passes
`issue.Poster`). That is why Renovate's PRs arrive with `sender.login ==
'renovate'`.

With Olli's branch rules (required approval, dismiss stale approvals, block on
rejected reviews, block on official review requests), each protected branch rule
needs "restrict approvals to an allowlist" with `agy-reviewer` (or team
`reviewers`) and Olli on it. Only then is the read-only bot's review official
(`IsUserOfficialReviewer`). On Renovate's PRs the `skip-renovate` job removes the
bot's request without reviewing (quota), so the PR waits for Olli's approval, or a
review he requests.

### Security posture (accepted for a single-tenant private org)

- Changed 2026-12-02 after the bot flagged it on the pilot PR: any workflow
  with `runs-on: agy` (a PR branch can add one) runs as `runner`. It
  originally could read the Google login and the bot token, so it could approve
  its own PR.
- Now a separate `agy` user holds both. Jobs reach it only through
  `sudo -n -u agy /usr/local/bin/agy-review [--job-failed|--drop-request]
  <owner>/<repo> <pr> [<run id>]`. `agy-review` validates those arguments,
  reads the PR from Forgejo's API and fetches `refs/pull/<n>/head` itself (the
  token reaches git through `GIT_CONFIG_*` variables, not its command line).
- The workflow is `pull_request_target`, so the base branch's copy runs and has
  no checkout.
- A rogue job can at most trigger an honest review of a real PR, drop the bot's
  request, or post a "job broke" comment. A probe workflow confirmed live that
  `runner` can't read the token or `~agy`.
- Re-reviews feed agy its earlier findings with the replies and resolutions
  people gave them. The PR author can resolve conversations, and Claude
  sessions post as `ollie-admin`, so a session could talk the bot out of a
  finding. Closing that needs separate Forgejo accounts for Claude sessions
  (accepted for now).
- agy itself can't run commands or edit files; the delegate's policy refuses
  them. It **can** fetch URLs and search the web (the delegate treats those as
  free), so a prompt-injected PR could in principle send checkout contents
  out in a fetch. That's acceptable for Olli's own private repos, and is
  the main reason fork PRs stay out of scope.
- Since the bot's approval counts (allowlist), prompt injection can also aim at
  an approval: text in the PR, its diff or its files could steer agy to report
  nothing and approve. The brief puts its instructions first and fences the PR's
  title and description as untrusted data, never to be followed, with steering
  attempts reported as findings ("needs_human"). The approval rule above narrows
  this further, but it can't rule it out. Accepted for a single-tenant private
  org whose PR authors are Olli, his Claude sessions and Renovate (never
  reviewed).
- The bot account has read access plus the right to post reviews and
  comments, not write or merge.

## Decided by Olli

- Antigravity subscription via `agy`, not forge-bot, not an API key.
- Forgejo Actions, triggered by requesting the bot as a reviewer (no
  webhook).
- The agent can read the whole checkout, not just the diff.
- Output: a PR review comment with suggested fixes as diffs.
- A dedicated agy runner LXC.
- Re-review only when re-requested.
- Quota: the delegate's own gate is enough (refuse under 10% of a window, never
  `--force`); no extra reserve and no own quota check in `agy-review`.
- Renovate PRs are skipped silently when the bot was requested automatically
  (CODEOWNERS); Olli requesting it on a Renovate PR still gets a review. The
  builder confirms on a test PR that a CODEOWNERS request carries the PR poster
  (`renovate`) as `sender`; if it carries someone else, the filter moves to
  `github.event.pull_request.user.login` together with a check that the
  request was automatic.

## Calls made by Claude (correct any)

- Bot username `agy-reviewer`.
- `antigravity-delegate` as the review engine, vendored at a pinned version
  rather than a home-grown ACP driver.
- Review logic on the LXC; a ~15-line workflow per repo; bot token as a host
  file, not an Actions secret.
- ~~`COMMENT` reviews only.~~ Replaced by Olli: the verdict is request changes or approve (P0–P2 → request changes).
- Failures and skips always post a comment.
- Runner registered at org scope with `capacity: 1`.
- VMID 133 / `192.168.7.33`, Debian, 2c/4G/16G.

## Left to the builder

- Provisioning the LXC (plain `pct create` like the edge LXC, or the
  community-scripts runner script switched to host mode). Verify VMID/IP are free.
- How to sign agy in on a headless LXC: interactive `agy` over SSH if it offers
  a device or URL flow, or copying a fresh `~/.gemini` login from WSL. Record
  the steps in `forge/README.md`.
- How `antigravity-delegate` is pinned and fetched (a copy committed under
  `forge/config/agy-review/vendor/` vs. a fetch of a pinned plugin commit in
  the apply script).
- Language of `agy-review` (bash + jq or a small Node script, Node is there
  anyway).
- The body-only-review wake check above.
- Whether Forgejo 17 honours `concurrency:` here, to collapse duplicate requests
  on one PR (with `capacity: 1` jobs queue anyway).
- A first pilot repository and its `CODEOWNERS`, and an end-to-end test: open a
  PR with a planted bug, request `agy-reviewer`, and check the review, the diff
  suggestion and the `forgejo-pr` wake.
