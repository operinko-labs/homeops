# security-bot phase 1: unblock image updates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Clear the CVE alerts the five Drupal sites have today, and stop CVE-2007-3205 from alerting for good.

**Architecture:** One option in the shared Renovate config makes Renovate propose lab-images' dated builds again. site-overview gains an ignore list, applied in one place when a poll is recorded. The waiting image updates are then merged one site at a time.

**Tech Stack:** Renovate 45, Python 3.14 (FastAPI, Pydantic, pytest), Flux.

**Spec:** `docs/superpowers/specs/2026-12-28-security-bot-every-cve-design.md`

## Global Constraints

- Start each repo's work from freshly pulled `main`. Every change goes through a pull request on Forgejo.
- Conventional Commits, lowercase description. No AI attribution in commits or pull request text.
- `sites.yaml` is read with `extra="forbid"`: the site-overview image that knows a new field ships before the field.
- An ignored finding stays visible on the site page and doesn't alert.
- Each ignore entry has a CVE id, an optional product and a required reason.

## Review Focus

- An ignore entry for PHP must not silence the same CVE id on another product.
- A blank reason must fail at load, not silence a CVE without a trace.
- A finding already open and alerting must stop alerting at the next poll, without being resolved.
- Renovate may open many pull requests at once when the block lifts. None of them may merge by itself.
- A site that breaks on the new PHP image must stop the rollout to the other four.

---

### Task 1: Let Renovate propose dated builds

**Files:**
- Modify: `org-inherited-config.json` (repo `operinko-labs/renovate-config`)

- [ ] **Step 1: Prove the block.** In an empty git repo with this one-line `Dockerfile`, run a lookup with the live config:

```dockerfile
FROM harbor.vaderrp.com/operinko-labs/drupal-php-fpm:8.5-fpm-alpine-202612101953@sha256:56a8a3d0f01752f7b38cc18cd82fa435b47b1ed45bae40fe1ed8efcc85be6ba5
```

Copy the config to `cfg.json`, without `$schema`, adding `"platform": "local"`, `"dryRun": "lookup"`, `"onboarding": false`, `"requireConfig": "optional"` and `"hostRules": [{"matchHost": "https://harbor.vaderrp.com", "allowInternal": true}]`. Renovate must get it through `RENOVATE_CONFIG_FILE`; it doesn't read a `renovate.json` here.

Run: `docker run --rm -u 0 -v $PWD:/w -w /w -e LOG_LEVEL=debug -e RENOVATE_CONFIG_FILE=/w/cfg.json ghcr.io/renovatebot/renovate:45.56.4 renovate | grep -E 'maxMajorIncrement|newValue'`
Expected: `exceeds maxMajorIncrement 500`, and no `newValue`.

- [ ] **Step 2: Add `"maxMajorIncrement": 0`** to the lab-images package rule, and this sentence to its `description`: `The date is parsed as the major version, so the limit on major jumps is off.`

- [ ] **Step 3: Run the lookup again** with the changed config.
Expected: `"newValue": "8.5-fpm-alpine-202612280330"` or a later build.

- [ ] **Step 4: Commit and open the pull request.** `fix: propose lab-images builds again by lifting the major jump limit`

### Task 2: Ignore list in site-overview

**Files:**
- Modify: `src/site_overview/config.py`, `src/site_overview/scheduler.py` (repo `operinko-labs/site-overview`)
- Create: `src/site_overview/ignores.py`
- Test: `tests/test_ignores.py`, `tests/test_config.py`, `tests/test_scheduler.py`

**Interfaces:**
- Produces: `IgnoredCve(id: str, product: str | None = None, reason: str)`; `SitesFile.ignored_cves: list[IgnoredCve] = []` (YAML `ignoredCves`); `apply_ignores(findings: list[FindingIn], ignored: list[IgnoredCve]) -> list[FindingIn]`

- [ ] **Step 1: Write the failing tests**

```python
def f(component, cve="CVE-2007-3205"):
    return FindingIn(component=component, source="nvd", finding_id=cve, severity="warning", alerting=True,
                     title="t", link=None, affected="8.5.13", fixed=None)

PHP = IgnoredCve(id="CVE-2007-3205", product="php", reason="matches every PHP version")

def test_ignored_product_stays_but_does_not_alert():
    [out] = apply_ignores([f("php-fpm:php")], [PHP])
    assert out.alerting is False
    assert out.title == "t (ignored: matches every PHP version)"

def test_other_product_and_other_cve_still_alert():
    out = apply_ignores([f("nginx:nginx"), f("php-fpm:php", "CVE-2026-1")], [PHP])
    assert [x.alerting for x in out] == [True, True]

def test_no_product_matches_every_component():
    out = apply_ignores([f("a:x"), f("league/commonmark")], [IgnoredCve(id="CVE-2007-3205", reason="r")])
    assert [x.alerting for x in out] == [False, False]

@pytest.mark.parametrize("reason", ["", "   "])
def test_blank_reason_is_refused(reason):
    with pytest.raises(ValidationError):
        IgnoredCve(id="CVE-1", reason=reason)
```

In `tests/test_scheduler.py`, `test_ignore_silences_an_open_finding`: poll a collector that returns `f("php-fpm:php")` twice through `run_source`, first with no ignores and then with `[PHP]`. After the second poll the finding is still open, and `open_findings(alerting_only=True)` is empty.

- [ ] **Step 2: Run them.** `pytest tests/test_ignores.py tests/test_scheduler.py -v` (memory: `~/scratch/so-test.sh` starts the Postgres they need). Expected: FAIL, no module `ignores`.

- [ ] **Step 3: Implement.** The product is the part of `component` after the last `:`, and the whole component when there is none. `run_source` passes `result.findings` through `apply_ignores` before `record_success`; `ctx.sites` may be `None`, which means no ignores.

- [ ] **Step 4: Run the whole suite and lint.** Expected: PASS.

- [ ] **Step 5: Commit and open the pull request.** `feat: ignore list for CVEs that can't be fixed`. After it merges, wait until `kubectl -n tools get deploy site-overview -o yaml` shows the new version.

### Task 3: Ignore CVE-2007-3205

**Files:**
- Modify: `kubernetes/apps/tools/site-overview/app/sites.yaml` (homeops)

- [ ] **Step 1: Check that the running site-overview knows the field.** `kubectl -n tools exec deploy/site-overview -c app -- python -c "from site_overview.config import IgnoredCve"` exits 0.

- [ ] **Step 2: Add above `sites:`**

```yaml
# CVEs that no update can clear. They stay on the site page but don't alert.
ignoredCves:
  - id: CVE-2007-3205
    product: php
    reason: NVD lists every PHP version; it describes parse_str() without its second argument, which PHP 8 requires
```

- [ ] **Step 3: Run yamllint, open the pull request, and merge it when green.** `fix(site-overview): ignore CVE-2007-3205, which matches every PHP version`

- [ ] **Step 4: Verify.** Poll `runtimes` for all five sites and `lab-images` with `POST /sites/<site>/poll?source=runtimes` from inside the pod. `/metrics` then has no `CVE-2007-3205`, and each site page still lists it as ignored.

### Task 4: Roll out the waiting image updates

This changes live sites. Do it in the daytime, one step at a time.

- [ ] **Step 1: Wait for Renovate's next run** (every 2 hours). Expect one `drupal-php-fpm` pull request on each site, `nginx-brotli` and `dragonfly` on charts beside operinko-labs/charts#59, and `nginx-unprivileged` on homeops. None may have merged by itself.

- [ ] **Step 2: Check the Varnish image** in charts#59: `trivy image --severity HIGH,CRITICAL --ignore-unfixed wodby/vinyl:9.1@<digest from the PR>`. If CVE-2026-107494, CVE-2026-124709 or CVE-2026-140044 is still listed, note that and merge anyway only if nothing new appears.

- [ ] **Step 3: Update ruoka-admin first.** agy doesn't review Renovate's pull requests, and its pending review request blocks their merge. So make the same change in an ordinary pull request that agy does review; Renovate then closes its own. Do the same for every merge below. After the merge, wait for the rollout, then check that the site's front page answers 200, `drupal-init` exited 0 and `drush state:get system.maintenance_mode` isn't 1. If any check fails, stop and tell Olli.

- [ ] **Step 4: Merge the other four sites,** one after the other, with the same checks.

- [ ] **Step 5: Merge the charts updates as one chart release,** then check all five sites. The chart is polled hourly, so reconcile the OCIRepository `drupal` in each site's namespace instead of waiting.

- [ ] **Step 6: Merge homeops' `nginx-unprivileged` update** and check the ruoka frontend.

- [ ] **Step 7: Verify.** Poll `images` for the five sites and `charts`. `SiteImageCVE` and `SiteRuntimeCVE` stop firing for all of them. Report any CVE that stays, with the image it's in.
