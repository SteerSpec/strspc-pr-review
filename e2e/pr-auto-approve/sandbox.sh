#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Keeps the e2e testbeds in a known shape, as code.
#
#   sandbox.sh [--real] setup        one-time, as a repo admin: bot access and rulesets
#   sandbox.sh [--real] sync <sha>   put the action at <sha> under test
#   sandbox.sh [--real] reset        close PRs and restore the fixture files
#   sandbox.sh [--real] status       show what is under test
#   sandbox.sh [--real] check-tokens <sha>
#                                    run token-check.sh at <sha> inside the testbed,
#                                    against the bot secret its caller sees
#
# Without --real this is the synthetic tier's sandbox, where the harness fakes
# Copilot. With --real it is the real-Copilot testbed: Copilot reviews every push,
# and the caller is the template as a production repo would copy it, with only
# the pin and the secret changed, and no hourly sweep (see render_caller).
#
# Everything is idempotent, so CI can run `sync` before each suite and a failed
# run leaves nothing for the next one to trip on.
#
# Unlike sandbox-vars.sh, none of this needs admin:org: run.sh sets repo variables
# for each scenario's profile. sandbox-vars.sh stays the test of org precedence.
set -euo pipefail

REAL=false
if [[ "${1:-}" == --real ]]; then
  REAL=true
  shift
fi

SCRIPT_DIR="$(cd "${BASH_SOURCE[0]%/*}" && pwd)"
# shellcheck source=e2e/pr-auto-approve/lib.sh
source "$SCRIPT_DIR/lib.sh"

if $REAL; then
  REPO="${E2E_REPO:-testbed-multi-org/strspc-pr-review-copilot}"
  # The commit under test runs with this token, so it is a secret of this repo
  # alone, scoped to it, never an org secret.
  BOT_SECRET=BOT_TOKEN_COPILOT
else
  REPO="${E2E_REPO:-${E2E_SANDBOX_REPO:-testbed-multi-org/strspc-pr-review-sandbox}}"
  BOT_SECRET=BOT_TOKEN_SANDBOX
fi
ACTION_REPO="${ACTION_REPO:-SteerSpec/strspc-pr-review}"
BOT_LOGIN="${E2E_APPROVER_LOGIN:-cnslr-bt}"
REVIEWER_LOGIN="${E2E_REVIEWER_LOGIN:-pleberre}"
WORKFLOW=.github/workflows/auto-approve.yml
# The caller's name before 2026-12, as the README then prescribed. sync removes
# it, or both files would run on every event.
LEGACY_WORKFLOW=.github/workflows/pr-auto-approve.yml
CI=.github/workflows/ci.yml
# The real testbed's library, which Copilot reviews the fixtures against.
TESTBED_FILES=(src/stats.js src/stats.test.js)
# Seconds the CI-triggered run waits for Copilot's review. It is the only run that
# can approve: the run Copilot's own review starts is held or never starts.
REAL_WAIT_SECONDS=600

# --- setup ------------------------------------------------------------------

# Production's rulesets, so a merge here means what it means there. Prod's
# merge-method rulesets have no bypass; these allow the enterprise owner, because
# `sync` and `reset` commit to main and force-move develop. Scenarios merge as the
# bot, which has no bypass, so a merge they make proves the rules were met.
ruleset() { # name, ref, approvals, merge method(s) as a JSON array
  jq -n --arg name "$1" --arg ref "$2" --argjson count "$3" --argjson methods "$4" '{
    name: $name, target: "branch", enforcement: "active",
    bypass_actors: [{actor_id: null, actor_type: "EnterpriseOwner", bypass_mode: "always"}],
    conditions: {ref_name: {include: [$ref], exclude: []}},
    rules: [{type: "pull_request", parameters: {
      allowed_merge_methods: $methods,
      dismiss_stale_reviews_on_push: ($count > 0),
      require_code_owner_review: false,
      require_last_push_approval: false,
      required_approving_review_count: $count,
      required_review_thread_resolution: ($count > 0)}}]}'
}

# Production's automatic Copilot review: every push to a ready PR is reviewed.
# No bypass, because nobody needs to skip a review.
copilot_ruleset() { # name
  jq -n --arg name "$1" '{
    name: $name, target: "branch", enforcement: "active", bypass_actors: [],
    conditions: {ref_name: {include: ["~DEFAULT_BRANCH"], exclude: []}},
    rules: [{type: "copilot_code_review",
      parameters: {review_on_push: true, review_draft_pull_requests: false}}]}'
}

# required-check-unreported's base: a branch that requires a check nothing ever
# reports, so a PR into it can only be held by APPROVE-044. Its own branch, because
# on main or develop the check would hold every scenario's merge.
REQUIRED_BASE=e2e-required
REQUIRED_CHECK=e2e-never-reported
required_checks_ruleset() { # name
  jq -n --arg name "$1" --arg ref "refs/heads/$REQUIRED_BASE" --arg check "$REQUIRED_CHECK" '{
    name: $name, target: "branch", enforcement: "active",
    bypass_actors: [{actor_id: null, actor_type: "EnterpriseOwner", bypass_mode: "always"}],
    conditions: {ref_name: {include: [$ref], exclude: []}},
    rules: [{type: "required_status_checks", parameters: {
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: true,
      required_status_checks: [{context: $check}]}}]}'
}

# Writes the whole definition either way, so a re-run repairs a ruleset that has
# drifted instead of accepting anything with the right name. $1 builds it, from
# the rest of the arguments, the first of which is its name.
ensure_ruleset() {
  local build="$1" name="$2" id
  shift
  id=$(gh api "repos/$REPO/rulesets" | jq -r --arg n "$name" '.[] | select(.name == $n) | .id')
  if [[ -n "$id" ]]; then
    "$build" "$@" | gh api -X PUT "repos/$REPO/rulesets/$id" --input - >/dev/null
    log "ruleset $name updated"
  else
    "$build" "$@" | gh api -X POST "repos/$REPO/rulesets" --input - >/dev/null
    log "ruleset $name created"
  fi
}

# createCommitOnBranch needs a branch to commit on, so an empty repo gets its
# first commit from the contents API. That commit is unsigned, which only the
# enterprise owner may push past the Signed Commit ruleset.
bootstrap() {
  [[ "$(gh api "repos/$REPO/branches" -q length)" == 0 ]] || return 0
  gh api -X PUT "repos/$REPO/contents/README.md" -f message="chore: initialize the e2e testbed" \
    -f content="$(printf '# %s\n\nManaged by SteerSpec/strspc-pr-review e2e/pr-auto-approve/sandbox.sh.\n' \
      "${REPO#*/}" | b64_oneline)" >/dev/null
  log "initialized $REPO"
}

setup() {
  # authorCanPushToRepository is what makes an approval standing, so a read-only
  # bot would make every promotion scenario skip.
  gh api -X PUT "repos/$REPO/collaborators/$BOT_LOGIN" -f permission=push >/dev/null
  log "$BOT_LOGIN has write"
  if $REAL; then
    bootstrap
    ensure_ruleset ruleset pr-mandatory-main refs/heads/main 1 '["squash"]'
    ensure_ruleset copilot_ruleset pr-copilot
  else
    ensure_ruleset ruleset pr-mandatory-main refs/heads/main 1 '["merge"]'
    ensure_ruleset ruleset pr-mandatory-develop refs/heads/develop 1 '["squash"]'
    ensure_ruleset required_checks_ruleset required-check-unreported
  fi
}

# --- sync -------------------------------------------------------------------

has_branch() { gh api "repos/$REPO/branches/$1" >/dev/null 2>&1; }

# Polls until GET /branches/$1, the read create_pr branches from, returns $2.
wait_for_branch_sha() { # branch, sha
  local deadline=$(($(date +%s) + 60))
  until [[ "$(gh api "repos/$REPO/branches/$1" -q .commit.sha 2>/dev/null)" == "$2" ]]; do
    (($(date +%s) < deadline)) || fail "$1 still does not read as ${2:0:8} 60s after it was moved"
    sleep 2
  done
}

raw() { # repo, path, ref
  gh api "repos/$1/contents/$2?ref=$3" -H 'Accept: application/vnd.github.raw'
}

# The template at $1, pinned to $1. The synthetic sandbox also gets its two
# sandbox-only inputs; the real testbed gets none, so the caller is the one a
# production repo copies and Copilot alone can count as Copilot.
render_caller() {
  raw "$ACTION_REPO" templates/pr-auto-approve.yml "$1" | awk \
    -v sha="$1" -v repo="$ACTION_REPO" -v reviewer="$REVIEWER_LOGIN" -v sandbox="$REPO" \
    -v secret="$BOT_SECRET" -v real="$REAL" '
    $0 == "      - uses: " repo "@v1" { print "      - uses: " repo "@" sha; used = 1; next }
    # No hourly sweep in a testbed: one landing mid-scenario would add a decision the
    # scenario did not cause. sweep-approves dispatches its own (workflow_dispatch).
    $0 == "  schedule:" { unscheduled = 1; next }
    unscheduled == 1 && /^    / { next }
    { unscheduled = 0 }
    # The commit under test runs with this token, and it can be any PR'"'"'s code. So it
    # must be the testbed-only repo secret, never the org'"'"'s BOT_GITHUB_TOKEN.
    /^          bot-github-token: / { if (sub(/BOT_GITHUB_TOKEN/, secret)) scoped = 1 }
    { print }
    real != "true" && /^          bot-github-token: / {
      print ""
      print "          # Sandbox only: treat the e2e reviewer as Copilot and allow the bot-authored"
      print "          # PRs through the self-approval guard. Never set these in a production caller."
      print "          test-copilot-logins: " reviewer
      print "          sandbox-repos: " sandbox
      added = 1
    }
    END { if (!used || !scoped || (real != "true" && !added)) exit 1 }'
}

ci_workflow() {
  cat <<'EOF'
name: CI

# The caller's workflow_run trigger matches this workflow by NAME, so keep it
# literally "CI". It only has to give the e2e harness a check to wait for.
# edited: ci-fail-withdraws retitles an approved PR to make this check fail on
# the same head. e2e-required: required-check-unreported needs a green check
# beside the required one that never comes.
on:
  pull_request:
    types: [opened, edited, synchronize, reopened]
    branches: [main, develop, e2e-required]

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: sleep 10
      # ci-failing titles its PR with this marker to get a failed check. Read from
      # env, never interpolated: the title is PR-controlled.
      - env:
          TITLE: ${{ github.event.pull_request.title }}
        run: '[[ "$TITLE" != *"[e2e-ci-fail]"* ]]'
EOF
}

# The real testbed's CI runs the library's tests, so a fixture's bug that the
# tests catch fails CI. The fixtures that want Copilot's view of a bug must keep
# their tests green, or the action skips on the check before reading the review.
real_ci_workflow() {
  cat <<'EOF'
name: CI

# The caller's workflow_run trigger matches this workflow by NAME, so keep it
# literally "CI".
on:
  pull_request:
    branches: [main]

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      # No path: `node --test src/` reads src/ as a file, and fails. Bare, it finds
      # every *.test.js.
      - run: node --test
EOF
}

# The smallest config release.js can read. `simple` owns version.txt.
release_config() {
  jq -n '{packages: {".": {"release-type": "simple"}}}'
}

# Commits only a real change, so a sync of the same SHA moves nothing.
put() { # path, content
  local current
  current=$(raw "$REPO" "$1" main 2>/dev/null || true)
  [[ "$current" == "$2" ]] && return 0
  commit_file main "$1" "$2"$'\n' "chore(e2e): sync $1"
  log "updated $1"
}

drop() { # path: removes it from main. Only a 404 means it is already gone; any
  # other failure stops sync, which would otherwise leave both callers running.
  local out
  if out=$(gh api "repos/$REPO/contents/$1?ref=main" --jq .sha 2>&1); then
    delete_file main "$1" "chore(e2e): remove $1"
    log "removed $1"
  elif [[ "$out" != *"HTTP 404"* ]]; then
    fail "cannot tell whether $1 is on main: $out"
  fi
}

# A profile unsets a variable by deleting the repo's copy, which would expose an
# org variable of the same name and change what the scenario tests. sandbox-vars.sh
# creates such variables on purpose, so this also catches a run it left behind.
refuse_org_variables() {
  local leaked
  leaked=$(gh api "repos/$REPO/actions/organization-variables" --paginate \
    --jq '.variables[].name | select(startswith("STRSPC_PR_AUTO_APPROVE_"))') \
    || fail "cannot list the org variables visible to $REPO"
  [[ -z "$leaked" ]] || fail "org variables would leak into the profiles: $leaked (run sandbox-vars.sh down)"
}

sync() {
  local sha="${1:?usage: sandbox.sh sync <sha>}" caller
  refuse_org_variables
  reset_prs
  caller=$(render_caller "$sha") || fail "template at $sha lacks the expected uses:/bot-github-token: lines"
  put "$WORKFLOW" "$caller"
  drop "$LEGACY_WORKFLOW"
  gh variable set STRSPC_PR_AUTO_APPROVE_BOT_LOGIN -R "$REPO" --body "$BOT_LOGIN"
  if $REAL; then
    put "$CI" "$(real_ci_workflow)"
    restore_library
    gh variable set STRSPC_PR_AUTO_APPROVE_WAIT_FOR_COPILOT_SECONDS -R "$REPO" --body "$REAL_WAIT_SECONDS"
  else
    put "$CI" "$(ci_workflow)"
    restore
  fi
  ok "$REPO at $sha"
}

# --- reset ------------------------------------------------------------------

# Only what the harness opens: e2e/ branches, release heads and promotions. Closes
# without deleting branches, because a promotion's head is develop.
reset_prs() {
  local n prefix
  while read -r n; do
    [[ -n "$n" ]] && gh pr close "$n" -R "$REPO" >/dev/null
  done < <(gh pr list -R "$REPO" --state open --limit 100 --json number,headRefName --jq '.[]
    | select(.headRefName == "develop" or (.headRefName | test("^(e2e/|release-please--)")))
    | .number')
  for prefix in e2e/ release-please--; do
    while read -r n; do
      [[ -n "$n" ]] && gh api -X DELETE "repos/$REPO/git/refs/heads/$n" >/dev/null
    done < <(gh api --paginate "repos/$REPO/git/matching-refs/heads/$prefix" \
      --jq '.[].ref | ltrimstr("refs/heads/")')
  done
  # base-near-match's base branch. The name is reserved for the harness: the
  # scenario refuses to start while it exists, so a copy here was left by a run.
  if has_branch mai; then
    gh api -X DELETE "repos/$REPO/git/refs/heads/mai" >/dev/null
  fi
  # required-check-unreported's base, reserved the same way.
  if has_branch "$REQUIRED_BASE"; then
    gh api -X DELETE "repos/$REPO/git/refs/heads/$REQUIRED_BASE" >/dev/null
  fi
}

# main only moves forward: the enterprise Compliance ruleset forbids a force-push
# to the default branch, even for its owner. So a scenario's mark on main is put
# right with a new commit, and develop, which can be force-moved, follows it.
restore() {
  local sha
  put release-please-config.json "$(release_config)"
  put .release-please-manifest.json '{".": "0.1.0"}'
  sha=$(gh api "repos/$REPO/git/ref/heads/main" -q .object.sha)
  if has_branch develop; then
    gh api -X PATCH "repos/$REPO/git/refs/heads/develop" -f sha="$sha" -F force=true >/dev/null
  else
    gh api -X POST "repos/$REPO/git/refs" -f ref=refs/heads/develop -f sha="$sha" >/dev/null
  fi
  # Right after the force-move, the branches API can still return develop's old
  # head. A scenario branching from it then carries the previous scenario's
  # commits, and its PR changes files it never touched. Hand over only once
  # develop reads as the SHA set here.
  wait_for_branch_sha develop "$sha"
}

# Scenarios change the library on their own branches only, so this repairs a main
# that someone edited by hand.
restore_library() {
  local path
  for path in "${TESTBED_FILES[@]}"; do
    put "$path" "$(cat "$SCRIPT_DIR/testbed/$path")"
  done
}

ref_or_none() { # a 404's error body goes to stdout, so print only on success
  local out
  out=$(gh api "repos/$REPO/git/ref/$1" -q .object.sha 2>/dev/null) && echo "$out" || echo none
}

# Runs token-check.sh at $1 inside the testbed, so it sees the bot secret as the
# caller does: here an org secret of the testbed's org shadows nothing, and a repo
# secret of the same name shadows the org's. Dispatch only; it reads no PR input.
token_check_workflow() { # sha
  cat <<EOF
name: Token check

# Managed by SteerSpec/strspc-pr-review e2e/pr-auto-approve/sandbox.sh check-tokens.
on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          repository: $ACTION_REPO
          ref: $1
          persist-credentials: false
      - env:
          $BOT_SECRET: \${{ secrets.$BOT_SECRET }}
        run: e2e/pr-auto-approve/token-check.sh "\$GITHUB_REPOSITORY" $BOT_SECRET
EOF
}

check_tokens() {
  local sha="${1:?usage: sandbox.sh check-tokens <sha>}" since id
  put .github/workflows/token-check.yml "$(token_check_workflow "$sha")"
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  gh workflow run token-check.yml -R "$REPO" --ref main >/dev/null
  for _ in $(seq 1 30); do
    id=$(gh run list -R "$REPO" -w token-check.yml -e workflow_dispatch -L 5 \
      --json databaseId,createdAt --jq "[.[] | select(.createdAt >= \"$since\")][0].databaseId // empty")
    [[ -n "$id" ]] && break
    sleep 2
  done
  [[ -n "${id:-}" ]] || fail "the token check did not start in $REPO"
  log "token check: https://github.com/$REPO/actions/runs/$id"
  # set -e would end the script on a refused token, before the table prints.
  local rc=0
  gh run watch "$id" -R "$REPO" --exit-status >/dev/null 2>&1 || rc=$?
  # Each log line is "job<TAB>step<TAB>timestamp text"; keep the script's table.
  gh run view "$id" -R "$REPO" --log | tr -d '\r' | sed -E 's/^.*[0-9]Z //' |
    grep -E '^(Tokens checked|\| )'
  return "$rc"
}

status() {
  log "repo: $REPO"
  raw "$REPO" "$WORKFLOW" main | grep -E '^[[:space:]]+- uses: ' | sed 's/^ */    /'
  log "main:     $(ref_or_none heads/main)"
  log "develop:  $(ref_or_none heads/develop)"
  gh variable list -R "$REPO"
}

case "${1:-}" in
  setup) setup ;;
  sync) sync "${2:-}" ;;
  reset) reset_prs; if $REAL; then restore_library; else restore; fi ;;
  status) status ;;
  check-tokens) check_tokens "${2:-}" ;;
  *) fail "usage: $0 [--real] setup|sync <sha>|reset|status|check-tokens <sha>" ;;
esac
