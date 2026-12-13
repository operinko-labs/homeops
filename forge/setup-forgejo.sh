#!/usr/bin/env bash
# Idempotent Forgejo API-level state. Run via: just forge setup
# Env (from `openbao/infra-get.sh forge --env`): forgejo_admin_pat, github_mirror_pat,
# harbor_url, harbor_username, harbor_password, harbor_robot_password,
# cloudflare_api_token, cloudflare_account_id, renovate_pat
set -euo pipefail
API="http://192.168.7.30:3000/api/v1"
FORGE_SSH="git@192.168.7.30"
AUTH="Authorization: token ${forgejo_admin_pat}"
ORG="operinko-labs"
GH_USER_LOGIN="operinko"  # GitHub username for push-mirror auth

fj() { curl -sf --connect-timeout 10 --max-time 120 -H "$AUTH" -H 'Content-Type: application/json' "$@"; }

# --- org ---------------------------------------------------------------------
if ! fj "$API/orgs/$ORG" >/dev/null 2>&1; then
  fj -X POST "$API/orgs" -d "{\"username\":\"$ORG\",\"visibility\":\"private\"}" >/dev/null
  echo "created org $ORG"
fi

# --- repo manifest (explicit allowlist) --------------------------------------
# Each entry: "<github_owner>|<github_repo_name>|<forgejo_repo_name>"
# This list is the source of truth for which GitHub repos exist on Forgejo.
# It used to be auto-enumerated from GitHub, which resurrected every repo
# deleted from the Forgejo org on the next run. To onboard a GitHub repo,
# add it here; to keep one out of Forgejo, just don't list it.
manifest=(
  "operinko-labs|bitwarden-eso-provider|bitwarden-eso-provider"
  "operinko-labs|charts|charts"
  "operinko-labs|echelon-ascendant|echelon-ascendant"
  "operinko-labs|gpro|gpro"
  "operinko-labs|homeops|homeops"
  "operinko-labs|lab-images|lab-images"
  "operinko-labs|leo_cal|leo_cal"
  "operinko-labs|paikky_calendar_export|paikky_calendar_export"
  "operinko-labs|ruoka|ruoka"
  "operinko-labs|ruoka-admin|ruoka-admin"
  "operinko-labs|ruskonkesateatteri|ruskonkesateatteri"
  "operinko-labs|stalwart-users|stalwart-users"
  "operinko|bambuddy-backup|bambuddy-backup"
  "operinko|drupal_flutter|drupal_flutter"
  "operinko|gpro-api|gpro-api"
  "operinko|gpro_frontend|gpro_frontend"
  "operinko|gpro_tool|gpro_tool"
  "operinko|hiushuonevanilla|hiushuonevanilla"
  "operinko|n8n-workflows|n8n-workflows"
  "operinko|worknotes|worknotes"
)

# --- migrate + mirror every GitHub repo -------------------------------------
for entry in "${manifest[@]}"; do
  IFS='|' read -r owner name repo <<<"$entry"

  if ! fj "$API/repos/$ORG/$repo" >/dev/null 2>&1; then
    echo "migrating $owner/$name -> $ORG/$repo..."
    # Migration is synchronous and slow for big repos (homeops: ~1700 issues/PRs
    # took ~50 min). If curl gives up first the repo is left with its DB status
    # pinned at "being migrated" until the server-side run catches up, and the
    # existence check above skips it on every later run meanwhile.
    # No -f here: it would swallow the API's error body, which is what we want
    # to see when a migration really does fail.
    resp=$(curl -s --connect-timeout 10 --max-time 7200 -H "$AUTH" -H 'Content-Type: application/json' \
      -w '\n%{http_code}' -X POST "$API/repos/migrate" -d @- <<JSON || true
{"clone_addr":"https://github.com/$owner/$name.git","auth_token":"${github_mirror_pat}",
 "repo_owner":"$ORG","repo_name":"$repo","private":true,"service":"github",
 "issues":true,"pull_requests":true,"releases":true,"labels":true,"milestones":true,"wiki":true}
JSON
    )
    code="${resp##*$'\n'}"
    if [ "$code" != "201" ] && [ "$code" != "200" ]; then
      echo "WARN: migration failed for $owner/$name (HTTP ${code:-none}), will retry next run" >&2
      echo "WARN: response: $(head -c 400 <<<"${resp%$'\n'*}")" >&2
      continue
    fi
  elif ! git ls-remote "$FORGE_SSH:$ORG/$repo.git" >/dev/null 2>&1; then
    # An interrupted migration leaves the repo present in the API but with its DB
    # status pinned at "being migrated", so every git operation 500s and the
    # existence check above skips it forever. Nothing in the v1 API exposes that
    # state (empty/size/commits all look healthy), so probe git itself.
    echo "WARN: $ORG/$repo exists but git access fails - likely a stuck migration." >&2
    echo "WARN: delete it in Forgejo, then re-run 'just forge setup' to repair." >&2
  fi

  if ! fj "$API/repos/$ORG/$repo/push_mirrors" | jq -e 'length > 0' >/dev/null; then
    echo "adding push mirror for $repo -> $owner/$name..."
    if ! fj -X POST "$API/repos/$ORG/$repo/push_mirrors" -d @- >/dev/null <<JSON
{"remote_address":"https://github.com/$owner/$name.git",
 "remote_username":"$GH_USER_LOGIN","remote_password":"${github_mirror_pat}",
 "interval":"8h0m0s","sync_on_commit":true}
JSON
    then
      echo "WARN: push mirror setup failed for $repo, will retry next run" >&2
    fi
  fi
done

# --- default merge style: rebase then fast-forward ---------------------------
# DEFAULT_MERGE_STYLE in app.ini only seeds newly created repos; existing ones
# keep their per-repo setting, so converge them here.
page=1
while :; do
  batch=$(fj "$API/orgs/$ORG/repos?limit=50&page=$page")
  total=$(jq 'length' <<<"$batch")
  repos=$(jq -r '.[] | select(.default_merge_style != "rebase") | .name' <<<"$batch")
  while IFS= read -r repo; do
    [ -z "$repo" ] && continue
    if fj -X PATCH "$API/repos/$ORG/$repo" -d '{"default_merge_style":"rebase"}' >/dev/null; then
      echo "set default_merge_style=rebase on $ORG/$repo"
    else
      echo "WARN: failed to set merge style on $ORG/$repo, will retry next run" >&2
    fi
  done <<<"$repos"
  [ "$total" -lt 50 ] && break
  page=$((page+1))
done

# --- repo-level Actions secrets (documented, not managed here) ---------------
# operinko-labs/ruoka: RUOKA_ADMIN_USER / RUOKA_ADMIN_PASSWORD are set manually
# in the Forgejo repo settings. Source of truth is Vaultwarden item
# 9ffe2689-6458-49f2-8586-da6e2da10650 (login: username + password) — the same
# credentials the user logs into the Drupal admin with. NEVER reset that
# account's password from automation; update the repo secret by hand if it
# changes. CODECOV_TOKEN (gpro) is intentionally absent: the user hasn't
# supplied one, and the Codecov steps are continue-on-error.

# --- org-level Actions secrets ----------------------------------------------
declare -A secrets=(
  [HARBOR_URL]="${harbor_url:-}" [HARBOR_USERNAME]="${harbor_username:-}"
  [HARBOR_PASSWORD]="${harbor_password:-}"
  [CLOUDFLARE_API_TOKEN]="${cloudflare_api_token:-}"
  [CLOUDFLARE_ACCOUNT_ID]="${cloudflare_account_id:-}"
  # GH_COM_TOKEN is deliberately the READ-ONLY github.com PAT: it is exposed to
  # pull_request-triggered workflows, so the write-scoped mirror PAT must never
  # be used here (it stays exclusively in the push-mirror remote_password above).
  [RENOVATE_TOKEN]="${renovate_pat:-}" [GH_COM_TOKEN]="${gh_com_readonly_pat:-}"
  [HARBOR_ROBOT_PASSWORD]="${harbor_robot_password:-}"
)
failed_secrets=()
for name in "${!secrets[@]}"; do
  [ -z "${secrets[$name]}" ] && { echo "skipping $name (no value collected)"; continue; }
  # fj uses curl -f, which under set -e would abort the whole script (and skip
  # every remaining secret) on the first non-2xx response. Guard it so one bad
  # secret just gets reported, not fatal.
  if ! fj -X PUT "$API/orgs/$ORG/actions/secrets/$name" -d "{\"data\":\"${secrets[$name]}\"}" >/dev/null; then
    echo "WARN: failed to set secret $name, will retry next run" >&2
    failed_secrets+=("$name")
  fi
done
if [ "${#failed_secrets[@]}" -gt 0 ]; then
  echo "WARN: secrets not set: ${failed_secrets[*]}" >&2
else
  echo "actions secrets set"
fi
echo "done"
