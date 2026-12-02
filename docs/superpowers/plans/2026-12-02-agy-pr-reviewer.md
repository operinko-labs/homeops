# agy PR Reviewer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Requesting the Forgejo user `agy-reviewer` as a reviewer on an `operinko-labs` PR makes a dedicated runner LXC review the checkout read-only with `agy`, then post one `COMMENT` review whose code comments carry suggested fixes as diffs.

**Architecture:** Each repo carries a ~15-line `pull_request: [review_requested]` workflow that runs on the `agy` host-mode runner (a new LXC on meanie) and calls `/usr/local/bin/agy-review`. That script is Node/TypeScript, kept in `forge/config/agy-review/` and installed by `just forge apply-agy-runner`. It wraps a vendored `antigravity-delegate` (read-only review over ACP), parses the findings, and posts to the Forgejo API with the bot's token from a host file.

**Tech Stack:** Node ≥ 22.18 (runs `.ts` by type stripping, `node --test`), `antigravity-delegate` v3.0.0 (vendored), agy CLI, forgejo-runner (host label), Proxmox LXC (Debian), bash, SOPS, `just`.

**Spec:** `docs/superpowers/specs/2026-12-02-agy-pr-reviewer-design.md`

## Global Constraints

- Bot login is exactly `agy-reviewer`. It has **read** access only, through an `operinko-labs` team with read permission. Its token has scopes `write:repository` and `read:user`.
- Runner label is exactly `agy:host`, registered at org scope `operinko-labs`, with `capacity: 1`, running as the non-root user `runner`.
- The LXC is proposed as VMID 133 at `192.168.7.33`. Verify both are free first; if either is taken, use the next free pair and change it everywhere in this plan.
- The bot token lives in `forge/secrets.sops.yaml` as `agy_reviewer_token`. On the LXC it is `/etc/agy-review/token`, owner `runner`, mode `0400`. It is never an Actions secret and never printed.
- `antigravity-delegate` is vendored from `github.com/anderson-spider/spider-claude-mods`, `plugins/antigravity` at commit `45b1734768aa0ce1decf670675e5374496baa74f` (plugin v3.0.0, MIT). It goes into `forge/config/agy-review/vendor/antigravity/`, unmodified.
- It always runs as `antigravity-delegate run --mode read-only --role review --base origin/<base> --brief-file <f> --minutes 35 --json`, never with `--force`.
- Reviews are posted with `event: "COMMENT"` only. There is no other trigger than `review_requested` for `agy-reviewer`, and the workflow `if:` also requires `github.event.sender.login != 'renovate'`.
- Any outcome with no code comments (no findings, skipped, failed) is posted as a **plain PR comment** (`POST /repos/{o}/{r}/issues/{n}/comments`), so `forgejo-pr` always wakes. This is the spec's fallback, picked up front so nothing hangs on the unverified case.
- homeops changes: commit and push to `main`, with no AI attribution in commit messages. Pilot-repo changes go through a Forgejo PR for Olli to merge.

## Review Focus

1. **A finding on a line outside the diff hunks.** Forgejo can't attach it to that line, so it must go into the review body with its suggestion, not be dropped or fail the post. Task 1 test `reviewOf puts out-of-diff findings in the body`.
2. **agy answers without a usable findings block** (no ```json, bad JSON, no `findings` list). This must post "agy-reviewer failed: …" and exit non-zero, not crash silently. Task 1 tests `findingsOf errors …` and `outcomeComment for an unparseable answer`.
3. **A suggestion diff that itself contains ``` fences** would break the comment's markdown. The fence must be longer than any backtick run inside. Task 1 test `fenceOf grows past inner backticks`.
4. **Forgejo rejects the inline comments** (422 on a position it won't accept). The script retries once with every finding in the body and no code comments, so the review still lands. Task 1 test `postReview falls back to body-only on 422`.
5. **The quota gate refuses** (exit 1, plain-text message starting `Not started: agy's quota`, stdout not JSON). This must post "agy-reviewer skipped this review: …" quoting the reset time, not "failed". Task 1 test `outcomeComment for the quota refusal`.

---

### Task 1: `agy-review` script

**Files:**
- Create: `forge/config/agy-review/lib.ts` (pure logic and the Forgejo client)
- Create: `forge/config/agy-review/agy-review.ts` (entry point: `#!/usr/bin/env node`, wires `lib.ts` to git, the delegate and the API)
- Create: `forge/config/agy-review/lib.test.ts`
- Create: `forge/config/agy-review/vendor/antigravity/` (copy of `bin/`, `cli/`, `.claude-plugin/plugin.json`, `README.md` and the upstream LICENSE at the pinned commit; if the repo has no LICENSE file, add `LICENSE` holding the MIT text with `Copyright (c) anderson-spider` and a note that plugin.json declares MIT)

**Interfaces:**
- Produces (Task 2 installs it, Task 3 runs it): the executable `agy-review`, no arguments. It reads:
  - `GITHUB_EVENT_PATH` and `GITHUB_SERVER_URL` from the environment.
  - `AGY_REVIEW_TOKEN_FILE` (default `/etc/agy-review/token`).
  - `AGY_DELEGATE` (default `/opt/agy-review/vendor/antigravity/bin/antigravity-delegate`).

  It exits 0 when it posted a review or a no-findings or skipped comment, and 1 when it posted a failure comment (or could not post at all).
- `lib.ts` exports:
  - `interface PrEvent { owner: string; repo: string; index: number; base: string; headSha: string; title: string; body: string }`
  - `eventOf(payload: unknown): PrEvent`: reads `repository.owner.login`, `repository.name`, `pull_request.number`, `pull_request.base.ref`, `pull_request.head.sha`, `pull_request.title` and `pull_request.body`. It throws on a missing field.
  - `briefOf(ev: PrEvent): string`
  - `interface Finding { priority: 'P0'|'P1'|'P2'|'P3'; title: string; path: string; line: number; detail: string; suggestion?: string }`
  - `findingsOf(answer: string): { findings: Finding[]; invalid: number } | { error: string }`
  - `diffLinesOf(diff: string): Map<string, Set<number>>`: the new-side line numbers each file's hunks show, context lines included.
  - `fenceOf(text: string): string`
  - `reviewOf(findings: Finding[], lines: Map<string, Set<number>>, meta: { range: string; model?: string }): { body: string; comments: { path: string; new_position: number; body: string }[] }`
  - `outcomeComment(o: { exit: number; status?: string; reason?: string; message?: string; refused?: { kind: string; title: string }[] }, range: string): string`
  - `forgejo(baseUrl: string, token: string, fetchImpl?: typeof fetch): { postReview(ev: PrEvent, review: { body: string; comments: ... }): Promise<void>; postComment(ev: PrEvent, body: string): Promise<void> }`

- [ ] **Step 1: Vendor the delegate.** Clone `https://github.com/anderson-spider/spider-claude-mods` at the pinned commit into a scratch folder. Copy the files listed above into `vendor/antigravity/`. Check that `node vendor/antigravity/bin/antigravity-delegate --help` prints its usage.

- [ ] **Step 2: Write the failing tests** in `lib.test.ts` (`node:test` + `node:assert/strict`). Each assertion below is a separate `test(...)`.
  - `eventOf reads a review_requested payload`: a fixture with owner `operinko-labs`, repo `torn-tracker`, number 7, base `main`, head sha `abc1234def…`, title and body. Every `PrEvent` field equals the fixture value. Deleting `pull_request.head` makes it throw.
  - `briefOf carries the PR and the suggestion format`: the brief contains the title, the body, `AGENTS.md`, `CLAUDE.md`, and the exact phrase `"suggestion"` with `unified diff`.
  - `findingsOf keeps suggestion`: an answer ending in a ```json block with two findings, one with a `suggestion` and one without, returns both. The first finding's `suggestion` survives, and the result is sorted P0 before P3.
  - `findingsOf errors without a block` (`{ error }` containing `no ```json`), `findingsOf errors on bad JSON`, and `findingsOf counts invalid findings` (a finding with `path: "/etc/passwd"` or `priority: "P9"` is dropped and counted in `invalid`).
  - `diffLinesOf maps new-side hunk lines`: for a two-file diff fixture, `@@ -10,3 +12,4 @@` gives lines 12–15 for that file. A deleted file adds nothing. A renamed file uses its `b/` path.
  - `fenceOf grows past inner backticks`: `fenceOf('a ``` b')` returns a fence of 4 backticks; `fenceOf('plain')` returns 3.
  - `reviewOf makes code comments for in-diff findings`: each comment body starts with `**[P1] <title>**`, holds the detail, and wraps the suggestion in `<fence>diff`.
  - `reviewOf puts out-of-diff findings in the body`: a finding whose line isn't in `lines` produces no code comment. The body lists it as `- **[P2] <title>** — \`<path>:<line>\``, with its suggestion. The body's first line counts findings by priority, for example `agy-reviewer: 1 × P1, 1 × P2 in main...abc1234`.
  - `outcomeComment for no findings` gives `agy-reviewer found no problems in <range>.`
  - `outcomeComment for the quota refusal`: for exit 1 with a message starting `Not started: agy's quota`, the text starts `agy-reviewer skipped this review: ` and contains the message.
  - `outcomeComment for exit 3` contains `missing or signed out on the runner`.
  - `outcomeComment for exit 4` lists the refused actions.
  - `outcomeComment for an unparseable answer` starts `agy-reviewer failed: `.
  - Every non-success text ends with `Re-request agy-reviewer to try again.`
  - `postReview posts a COMMENT review`: a stub `fetch` records `POST <base>/api/v1/repos/operinko-labs/torn-tracker/pulls/7/reviews` with header `Authorization: token <t>`, and a JSON body with `event: "COMMENT"`, `commit_id` = head sha, and the comments.
  - `postReview falls back to body-only on 422`: the stub answers 422 first, then 200. The second call has `comments: []`, and its body holds every finding.
  - `postComment posts to the issue comments endpoint` (`/issues/7/comments`).

- [ ] **Step 3: Run the tests and see them fail.** Run in WSL from the homeops checkout: `node --test forge/config/agy-review/`. Expected: FAIL, because `lib.ts` doesn't exist yet.

- [ ] **Step 4: Implement `lib.ts`** to the interfaces above. Follow the vendored `cli/review.ts` `findingsOf` checks (path not absolute, integer `line ≥ 0`, priority P0–P3), and additionally keep `suggestion` when it is a non-empty string. `fenceOf` returns backticks one longer than the longest run in the text, at least 3.

- [ ] **Step 5: Run the tests and see them pass.** Run `node --test forge/config/agy-review/`. Expected: all pass.

- [ ] **Step 6: Implement `agy-review.ts`** as straight-line glue, in this order:
  1. `eventOf(JSON.parse(readFile($GITHUB_EVENT_PATH)))`.
  2. `git fetch --no-tags origin <base>`.
  3. Write `briefOf(ev)` to a temp file.
  4. Run the delegate with the flags in Global Constraints and capture stdout and the exit code.
  5. If stdout parses as JSON, it is the task record (`status`, `reason`, `model`, `refused`, `files.answer`). Otherwise the stdout/stderr text is the message.
  6. If the exit is 0, read `files.answer`, run `findingsOf`, and compute `diffLinesOf(git diff -U3 --no-ext-diff --no-textconv origin/<base>...HEAD)`.
     - Non-empty findings: `postReview(reviewOf(...))`.
     - Empty findings: `postComment(outcomeComment(...))`.
     - Error from `findingsOf`: `postComment(outcomeComment({exit: 1, message: error}))` and exit 1.
  7. Any other exit: `postComment(outcomeComment(...))`. Exit 0 for the quota skip, 1 otherwise.

  The range string is `origin/<base>...<headSha[0..7]>`. Make the file executable (`git update-index --chmod=+x`).

- [ ] **Step 7: Local dry run against a real repo.** In WSL, with Olli's own agy signed in, run the vendored delegate's `doctor`, then `agy-review` against a small throwaway test branch in a scratch clone. Use a hand-written `GITHUB_EVENT_PATH` fixture, `GITHUB_SERVER_URL=http://127.0.0.1:9` (nothing listening) and `AGY_REVIEW_TOKEN_FILE` pointing to a dummy file. Expected: the delegate runs and returns findings, then posting fails with a connection error, exit 1. This proves the glue up to the API call without touching Forgejo.

- [ ] **Step 8: Commit**

```bash
git add forge/config/agy-review
git commit -m "feat(forge): agy-review script for the agy PR reviewer"
```

### Task 2: Bot account and agy runner LXC

**Files:**
- Create: `forge/apply-agy-runner.sh`
- Create: `forge/config/agy-runner-config.yaml.j2`
- Modify: `forge/mod.just` (add `agy_runner_ip := '192.168.7.33'` and recipe `apply-agy-runner`)
- Modify: `forge/secrets.sops.yaml` (add `agy_reviewer_token`)
- Modify: `forge/README.md` (host table row, manual-state bullets, upgrade note, the accepted gaps)

**Interfaces:**
- Consumes: Task 1's `forge/config/agy-review/` tree (installed as-is to `/opt/agy-review/`, with `/usr/local/bin/agy-review` → `/opt/agy-review/agy-review.ts`).
- Produces (for Task 3): an online org runner with label `agy`; on it, as user `runner`, `agy-review` on `PATH`, a working `agy` sign-in, and `/etc/agy-review/token`.

- [ ] **Step 1: Create the bot account (manual, on the forge LXC).**
  1. `forgejo admin user create --username agy-reviewer --email agy-reviewer@vaderrp.com --random-password --must-change-password=false`.
  2. `forgejo admin user generate-access-token --username agy-reviewer --token-name agy-review --scopes write:repository,read:user`.
  3. Put the token into `forge/secrets.sops.yaml` as `agy_reviewer_token` with `sops`; never echo it.
  4. In the `operinko-labs` org, create a team `reviewers` with **read** permission on all repos and add `agy-reviewer`.

  Verify by opening "Reviewers" on any private org PR: `agy-reviewer` is listed. **If it isn't, stop and ask Olli; don't grant write.**

- [ ] **Step 2: Provision the LXC (manual, on meanie).** Run `pct create 133` from the Debian 13 template: unprivileged, `vmbr0`, `192.168.7.33/24` with the Node VLAN gateway the runners use (copy from `pct config 131`), `tank-zfs` 16G, 2 cores, 4096 MB, root `authorized_keys` as on 131. Verify that `ssh root@192.168.7.33 true` works from WSL.

- [ ] **Step 3: Write `agy-runner-config.yaml.j2`.** Start from `runner-config.yaml.j2` with these changes:
  - `capacity: 1`
  - `timeout: 1h`
  - `labels: ["agy:host"]`
  - `file: /home/runner/.runner`
  - drop the `container:` block

- [ ] **Step 4: Write `apply-agy-runner.sh`.** Make it idempotent in the style of `apply-runner.sh`, reporting what changed in `CHANGED`, staged in `/root/.homeops-staging`. It does the following:
  1. Install `git`, `jq`, `curl` and `ca-certificates`, and Node 22 LTS from NodeSource (assert `node --version` ≥ 22.18).
  2. Create the user `runner` (with a home directory, no sudo).
  3. Install `forgejo-runner` at the same version `forgejo-runner --version` reports on 131 (binary + `.sha256` + `.asc` check, as the README describes).
  4. Install the config to `/etc/forgejo-runner/config.yaml`.
  5. Install a systemd unit with `User=runner` and `WorkingDirectory=/home/runner`.
  6. Register once when `/home/runner/.runner` is missing (`FORGEJO_RUNNER_TOKEN` required; org-scope token, label `agy:host`).
  7. Sync `forge/config/agy-review/` to `/opt/agy-review/` (root-owned, readable) and link `/usr/local/bin/agy-review`.
  8. Write `/etc/agy-review/token` (`runner:runner`, `0400`) from the staged secret.
  9. Install agy for `runner` with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, run as `runner`, only when `~runner/.local/bin/agy` is missing. Add `~/.local/bin` to `runner`'s PATH in the systemd unit's `Environment=`.

  Add the `just` recipe. It mirrors `apply-runner`: it renders the config and stages the token with `sops -d --extract '["agy_reviewer_token"]'`, then copies the script and the `agy-review` tree with `scp -r`.

- [ ] **Step 5: Apply.** In Forgejo, create a fresh **org** runner registration token (org settings → Actions → Runners) right before running `FORGEJO_RUNNER_TOKEN=… just forge apply-agy-runner` from WSL. Expected:
  - The org's Runners page shows the runner online with label `agy`.
  - Running the apply a second time prints no changes.

- [ ] **Step 6: Sign agy in (manual).** As `runner` on the LXC (`ssh root@192.168.7.33`, then `su - runner`), run `agy` and follow its login flow. If it offers no flow that works headless, copy a fresh sign-in from WSL `~/.gemini/` (only the files agy's auth uses) into `~runner/.gemini/`, owned by `runner`, mode `0600`. Verify that `agy-review`'s vendored `antigravity-delegate doctor` reports sign-in OK and shows a quota.

- [ ] **Step 7: Document.** In `forge/README.md`:
  - Add the host table row `agy-runner | 133 | 192.168.7.33 | forgejo-runner (host mode, label agy) + agy for agy-reviewer`.
  - Add manual-state bullets: the `agy-reviewer` user, token and `reviewers` team; the LXC `pct create`; the agy sign-in and how to redo it when `doctor` says signed out.
  - Add an upgrade note: bump the vendored delegate by re-vendoring a newer commit, and agy updates itself.
  - Record the accepted gaps: any `runs-on: agy` workflow can read the sign-in and token; agy can fetch URLs; a down runner leaves the job queued with no comment.

- [ ] **Step 8: Commit and push**

```bash
git add forge/apply-agy-runner.sh forge/config/agy-runner-config.yaml.j2 forge/mod.just forge/secrets.sops.yaml forge/README.md
git commit -m "feat(forge): agy runner LXC and agy-reviewer bot account"
git push origin main
```

### Task 3: Pilot repository and end-to-end checks

**Files (pilot repo `operinko-labs/torn-tracker`; if Olli names another, use that):**
- Create: `.forgejo/workflows/agy-review.yml`
- Create: `.forgejo/CODEOWNERS` with `* @agy-reviewer`
- Modify (homeops): `forge/README.md`, with an "agy reviewer" section holding the check results and how to enable a repo

**Interfaces:**
- Consumes: Task 2's runner label `agy` and bot `agy-reviewer`, and Task 1's `agy-review` exit contract.

- [ ] **Step 1: Write the workflow.** Use the spec's "Caller workflow" block verbatim, including the `sender != 'renovate'` condition, plus a final step:

```yaml
      - if: failure()
        run: |
          curl -fsS -X POST -H "Authorization: token $(cat /etc/agy-review/token)" -H 'Content-Type: application/json' \
            -d '{"body":"agy-reviewer failed (job error). Re-request agy-reviewer to try again."}' \
            "$GITHUB_SERVER_URL/api/v1/repos/$GITHUB_REPOSITORY/issues/${{ github.event.pull_request.number }}/comments"
```

  Open a PR with both files on branch `agy-reviewer` in the pilot repo.

- [ ] **Step 2: Check 1, the trigger and the review.** On a second test PR (branch `agy-test`, based on the first branch, with a planted bug, for example an off-by-one in a loop bound), request `agy-reviewer` by hand. Expected:
  - An Actions run on the `agy` runner.
  - A `COMMENT` review by `agy-reviewer`, with a code comment on the planted line and a ```diff suggestion.
  - `GET /api/v1/repos/operinko-labs/torn-tracker/pulls/<n>` shows `review_comments` raised by at least 1 compared with before the request.

- [ ] **Step 3: Check 2, the re-request.** Push a fix to `agy-test`, then re-request `agy-reviewer` in the UI ("re-request review"). Expected: a new run and a new review or a "found no problems" comment. If no run starts, try `DELETE` then `POST /pulls/<n>/requested_reviewers` with `{"reviewers":["agy-reviewer"]}`. Record which one works.

- [ ] **Step 4: Check 3, the default reviewer and the Renovate skip.** `CODEOWNERS` is read from the PR's base branch, so open a third PR whose base is the `agy-reviewer` branch. Expected: `agy-reviewer` is requested automatically and a review follows.

  In that run's event payload (the job log, or a temporary `cat "$GITHUB_EVENT_PATH" | jq .sender.login` step), `sender.login` must equal the PR poster's login. That proves an automatic request on a Renovate PR carries `sender = renovate` and is skipped by `if:`.

  If `sender` is someone else, change the condition to `github.event.pull_request.user.login != 'renovate' || github.event.sender.login != github.event.pull_request.user.login`, and record the change in the spec.

- [ ] **Step 5: Check 4, the failure path.** Sign the runner's agy out by moving its sign-in aside (`su - runner -c 'mv ~/.gemini ~/.gemini.off'`), then request a review on a PR. Expected: a comment containing `missing or signed out` and a red job. Put the sign-in back (`mv ~/.gemini.off ~/.gemini`).

- [ ] **Step 6: Clean up and record.**
  - Close `agy-test` without merging.
  - Leave the `agy-reviewer` PR for Olli to merge.
  - Write the four results and "how to enable a repo" (copy the workflow, add `CODEOWNERS` if wanted, the repo must be private) into `forge/README.md`.

- [ ] **Step 7: Commit and push (homeops)**

```bash
git add forge/README.md
git commit -m "docs(forge): agy reviewer pilot results and repo onboarding"
git push origin main
```
