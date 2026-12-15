# SPDX-License-Identifier: Apache-2.0
# shellcheck shell=bash
#
# Shared helpers for the pr-auto-approve e2e harnesses.
#
# Sourced by run.sh, the synthetic tier (which fakes Copilot via
# test-copilot-logins), copilot.sh, the real-Copilot tier, and sandbox.sh. The
# tiers use different repos and identities, which is why require_gh and the repo
# variable are parameterised.
#
# Entrypoints own `set -euo pipefail`; this file only defines state and
# functions, so sourcing it can never change the caller's shell options.
#
# Environment variables:
#   E2E_REPO                — full name of the repo under test. Falls back to
#                             E2E_SANDBOX_REPO, the name run.sh has always used
#                             and the README documents.
#   E2E_REVIEWER_LOGIN      — identity used to post synthetic reviews (synthetic tier)
#   E2E_APPROVER_LOGIN      — login expected to post the APPROVED review
#   E2E_BASE_BRANCH         — base branch PRs target (default: main)
#   E2E_TIMEOUT             — seconds to wait per scenario (default: 180)
#   E2E_GRACE               — seconds to wait before asserting no approval (default: 15)
#   E2E_APPROVE_CHECK_PATTERN — substring of the auto-approve check name to exclude from CI polling
#   E2E_CALLER_WORKFLOW     — the sandbox's caller workflow file (default: auto-approve.yml)
#   E2E_BOT_TOKEN           — token for the approver login, which authors the PR
#                             some scenarios need from a second identity
#   E2E_GH_RETRIES, E2E_GH_RETRY_DELAY — retries of a gh call on a transient error (3, 10s)
#   E2E_REF_TRIES, E2E_REF_RETRY_DELAY — reads of a branch that still 404s, e.g. one
#                             created moments earlier (5, 2s)
#   E2E_NUDGE_AFTER         — seconds without CI on a PR before reopening it once (120)
#   E2E_POLL_INTERVAL       — seconds between polls (10)
#   E2E_EXPECT_SHA          — the commit that must stay pinned in the sandbox's caller
#                             for the whole run. CI sets it; unset skips the check

# Fail fast on macOS system Bash 3.2 — the harnesses' scenario tables are
# associative arrays, which require Bash 4+.
if ((BASH_VERSINFO[0] < 4)); then
  printf 'error: Bash 4+ required (you are running %s). On macOS: brew install bash\n' "$BASH_VERSION" >&2
  exit 2
fi

REPO="${E2E_REPO:-${E2E_SANDBOX_REPO:-owner/sandbox-repo}}"
MANIFEST="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scenarios.json"
REVIEWER="${E2E_REVIEWER_LOGIN:-my-bot}"
APPROVER_LOGIN="${E2E_APPROVER_LOGIN:-my-bot}"
BASE_BRANCH="${E2E_BASE_BRANCH:-main}"
TIMEOUT="${E2E_TIMEOUT:-180}"
POLL_INTERVAL="${E2E_POLL_INTERVAL:-10}"
APPROVE_CHECK_PATTERN="${E2E_APPROVE_CHECK_PATTERN:-auto-approve}"
CALLER_WORKFLOW="${E2E_CALLER_WORKFLOW:-auto-approve.yml}"
LOG_DIR="${E2E_LOG_DIR:-$(mktemp -d)}"

# Body stamp of an approval that rests on rounds-by-type 0 (or the legacy marker).
# shellcheck disable=SC2034  # read by run.sh, which sources this file
ZERO_APPROVAL_RE='pr-auto-approve:(threshold=0|copilot-optional)'

log()  { printf '\033[1;34m[e2e]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[ok]\033[0m  %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[1;31m[fail]\033[0m %s\n' "$*" >&2; exit 1; }

# Every gh call in the harnesses goes through this, and retries GitHub's transient
# failures: a 5xx, GraphQL's "Something went wrong" catch-all, or a connection
# that never reached GitHub. Anything else,
# a 4xx or a refused merge, fails at once, so a real refusal still fails its
# scenario. Only the last attempt's output is kept: gh prints an error body to
# stdout, which would otherwise end up in the caller's result. A retried call that
# GitHub did complete fails on its second attempt (the branch or PR exists), so a
# retry can fail a scenario but never pass one.
#
# The retry notes go to fd 3, a copy of stderr taken here, when the harness is
# sourced. Callers that parse `gh ... 2>&1` would otherwise read them as output.
# A dropped connection is retried too: the real-Copilot tier runs for many
# minutes, and one lost request should not cost a scenario and its premium requests.
GH_TRANSIENT_RE='HTTP 5[0-9][0-9]|Something went wrong while executing your query|error connecting to api\.github\.com|i/o timeout|connection reset by peer'
exec 3>&2
gh() {
  local retries="${E2E_GH_RETRIES:-3}" delay="${E2E_GH_RETRY_DELAY:-10}" attempt=1 rc out err input=""
  local stdin=false
  [[ " $* " == *" --input - "* ]] && { input=$(cat); stdin=true; }
  out=$(mktemp) err=$(mktemp)
  while true; do
    if $stdin; then
      command gh "$@" >"$out" 2>"$err" <<<"$input" && rc=0 || rc=$?
    else
      command gh "$@" >"$out" 2>"$err" && rc=0 || rc=$?
    fi
    if ((rc == 0 || attempt > retries)) || ! grep -Eq "$GH_TRANSIENT_RE" "$err"; then
      cat "$out"
      cat "$err" >&2
      rm -f "$out" "$err"
      return "$rc"
    fi
    warn "transient GitHub error on gh ${1:-} ${2:-}, retry $attempt of $retries: $(head -c 160 "$err")" 2>&3
    sleep $((attempt * delay))
    attempt=$((attempt + 1))
  done
}

# Portable single-line base64 encoding — GitHub's Contents API rejects
# wrapped or newline-terminated payloads. Works on macOS (BSD) and Linux (GNU).
b64_oneline() {
  base64 | tr -d '\n\r '
}

# Assert `gh` is authenticated as the expected identity. Parameterised because
# the two tiers need different ones: the synthetic tier authenticates as the
# REVIEWER (it posts the reviews itself), while the real-Copilot tier
# authenticates as the PR AUTHOR and lets Copilot do the reviewing.
require_gh() {
  local expected="${1:-$REVIEWER}" actor
  command -v gh >/dev/null || fail "gh not installed"
  actor=$(gh api user -q .login)
  [[ "$actor" == "$expected" ]] || fail "gh is authed as '$actor', expected '$expected'"
}

# --- PR lifecycle helpers -------------------------------------------------

new_branch() {
  local scenario="$1"
  local ts
  ts=$(date -u +%Y%m%d-%H%M%S)
  printf 'e2e/%s-%s' "$scenario" "$ts"
}

# Runs a command as the approver login. A scenario that needs this and has no
# token fails: reporting it as passed is how changes-requested went untested.
as_bot() {
  [[ -n "${E2E_BOT_TOKEN:-}" ]] || fail "E2E_BOT_TOKEN is required by this scenario"
  GH_TOKEN="$E2E_BOT_TOKEN" "$@"
}

# Prints a branch's head SHA. A branch created moments earlier can still read as
# 404: the release scenarios create one with the admin token and then commit to
# it as the bot. So a 404 is read again, E2E_REF_TRIES times in all, waiting a
# little longer each time; any other error fails at once. The gh wrapper does
# not cover this, because a 404 is a real answer everywhere else.
branch_head() {
  local branch="$1" tries="${E2E_REF_TRIES:-5}" delay="${E2E_REF_RETRY_DELAY:-2}" try=1 sha err
  err=$(mktemp)
  while true; do
    if sha=$(gh api "repos/$REPO/git/ref/heads/$branch" -q .object.sha 2>"$err") && [[ -n "$sha" ]]; then
      rm -f "$err"
      printf '%s\n' "$sha"
      return 0
    fi
    if ((try >= tries)) || ! grep -q 'HTTP 404' "$err"; then
      cat "$err" >&2
      rm -f "$err"
      fail "could not read branch $branch in $REPO, gave up after $try of $tries reads"
    fi
    sleep $((try * delay))
    try=$((try + 1))
  done
}

# Commits one file with createCommitOnBranch, which GitHub signs. The contents
# API leaves a user token's commit unsigned, and neither the Signed Commit
# ruleset nor the release path's verified-author gate would accept that.
commit_file() {
  local branch="$1" path="$2" text="$3" message="$4" head
  head=$(branch_head "$branch") || exit 1
  jq -n --arg repo "$REPO" --arg branch "$branch" --arg head "$head" --arg path "$path" \
    --arg message "$message" --arg contents "$(printf '%s' "$text" | b64_oneline)" '{
      query: "mutation($i: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $i) { commit { oid } } }",
      variables: {i: {
        branch: {repositoryNameWithOwner: $repo, branchName: $branch},
        message: {headline: $message}, expectedHeadOid: $head,
        fileChanges: {additions: [{path: $path, contents: $contents}]}}}}' \
    | gh api graphql --input - >/dev/null
}

# As commit_file, for every file under a directory, at the same path relative to
# it, in ONE commit. The real tier needs that: each push is a Copilot review, and
# a premium request.
commit_dir() {
  local branch="$1" dir="$2" message="$3" head path additions='[]'
  head=$(branch_head "$branch") || exit 1
  while IFS= read -r path; do
    additions=$(jq -c --arg p "$path" --arg c "$(b64_oneline <"$dir/$path")" \
      '. + [{path: $p, contents: $c}]' <<<"$additions")
  done < <(cd "$dir" && find . -type f | sed 's|^\./||' | sort)
  [[ "$additions" != '[]' ]] || fail "commit_dir: no files under $dir"
  jq -n --arg repo "$REPO" --arg branch "$branch" --arg head "$head" \
    --arg message "$message" --argjson additions "$additions" '{
      query: "mutation($i: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $i) { commit { oid } } }",
      variables: {i: {
        branch: {repositoryNameWithOwner: $repo, branchName: $branch},
        message: {headline: $message}, expectedHeadOid: $head,
        fileChanges: {additions: $additions}}}}' \
    | gh api graphql --input - -q .data.createCommitOnBranch.commit.oid
}

# As commit_file, for removing a file.
delete_file() {
  local branch="$1" path="$2" message="$3" head
  head=$(branch_head "$branch") || exit 1
  jq -n --arg repo "$REPO" --arg branch "$branch" --arg head "$head" --arg path "$path" \
    --arg message "$message" '{
      query: "mutation($i: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $i) { commit { oid } } }",
      variables: {i: {
        branch: {repositoryNameWithOwner: $repo, branchName: $branch},
        message: {headline: $message}, expectedHeadOid: $head,
        fileChanges: {deletions: [{path: $path}]}}}}' \
    | gh api graphql --input - >/dev/null
}

create_pr() {
  local branch="$1" title="$2"
  # $3 is an extra `gh pr create` flag (e.g. --draft); $4 overrides the file the
  # PR changes, which the rounds-by-type scenarios need to be docs-only.
  local path="${4:-e2e-marker.txt}"
  local base_sha
  base_sha=$(gh api "repos/$REPO/branches/$BASE_BRANCH" -q .commit.sha)
  [[ -n "$base_sha" ]] || fail "could not read $BASE_BRANCH SHA from $REPO"
  gh api -X POST "repos/$REPO/git/refs" \
    -f ref="refs/heads/$branch" -f sha="$base_sha" >/dev/null
  commit_file "$branch" "$path" "$(printf 'e2e run: %s\n' "$branch")" "$title"
  local -a extra_args=()
  [[ -n "${3:-}" ]] && extra_args+=("$3")
  gh pr create -R "$REPO" --base "$BASE_BRANCH" --head "$branch" \
    --title "$title" --body "e2e scenario PR — auto-closed by harness" "${extra_args[@]}"
}

close_pr() {
  local pr_num="$1"
  gh pr close -R "$REPO" "$pr_num" --delete-branch 2>/dev/null || true
}

# Wait until all non-auto-approve check runs on the PR head are completed.
#
# GitHub sometimes starts no workflow at all for a PR. A queued job already has a
# check run, so none after NUDGE_AFTER seconds means none is coming: close and
# reopen the PR once to trigger it again.
NUDGE_AFTER="${E2E_NUDGE_AFTER:-120}"
wait_for_ci() {
  # total stays "unread" until a check-runs response is read, so the final
  # message can tell "no CI" from "could not see".
  local pr_num="$1" deadline head_sha result total=unread pending nudge_at nudged=false
  deadline=$(( $(date +%s) + TIMEOUT ))
  nudge_at=$(( $(date +%s) + NUDGE_AFTER ))
  log "waiting for CI checks on PR #$pr_num to complete…"
  while (( $(date +%s) < deadline )); do
    if ! head_sha=$(gh api "repos/$REPO/pulls/$pr_num" -q .head.sha 2>&1); then
      warn "wait_for_ci: failed to get head SHA: $head_sha"
      sleep "$POLL_INTERVAL"
      continue
    fi
    [[ -n "$head_sha" ]] || { sleep "$POLL_INTERVAL"; continue; }

    if ! result=$(gh api "repos/$REPO/commits/$head_sha/check-runs?per_page=100" 2>&1 \
         | jq --arg pattern "$APPROVE_CHECK_PATTERN" '{
           total: ([.check_runs[] | select((.name | contains($pattern) | not))] | length),
           pending: ([.check_runs[] | select((.name | contains($pattern) | not) and .status != "completed")] | length)
         }' 2>&1); then
      warn "wait_for_ci: gh api failed: $result"
      sleep "$POLL_INTERVAL"
      continue
    fi

    total=$(printf '%s' "$result" | jq -r .total)
    pending=$(printf '%s' "$result" | jq -r .pending)

    if [[ "$total" != "0" && "$pending" == "0" ]]; then
      log "CI checks completed ($total check(s))"
      return 0
    fi
    if [[ "$total" == "0" ]] && ! $nudged && (( $(date +%s) >= nudge_at )); then
      warn "GitHub started no CI on PR #$pr_num in ${NUDGE_AFTER}s; reopening it to trigger CI again"
      # A failed close or reopen can leave the PR closed, so stop rather than poll it.
      gh pr close -R "$REPO" "$pr_num" >/dev/null ||
        fail "wait_for_ci: could not close PR #$pr_num to trigger CI again"
      gh pr reopen -R "$REPO" "$pr_num" >/dev/null ||
        fail "wait_for_ci: closed PR #$pr_num to trigger CI again, and could not reopen it"
      nudged=true
    fi
    sleep "$POLL_INTERVAL"
  done
  case "$total:$nudged" in
    unread:*) fail "wait_for_ci: could not read the check runs on PR #$pr_num in ${TIMEOUT}s" ;;
    0:true) fail "wait_for_ci: GitHub never started CI on PR #$pr_num, even after a reopen. That is GitHub, not the action" ;;
    0:false) fail "wait_for_ci: no CI check appeared on PR #$pr_num in ${TIMEOUT}s" ;;
    *) fail "wait_for_ci: timed out waiting for CI on PR #$pr_num: at head $head_sha, $pending of $total check(s) still pending" ;;
  esac
}

# The optional second argument is a regex the approval's body must match. The
# type-0 scenarios pass $ZERO_APPROVAL_RE: the testbed's ruleset also gets a
# real Copilot review, so a bare "approved" cannot tell a type-0 approval from
# a legitimate copilot-clean one.
#
# Exit codes:
#   0 — APPROVED review by $APPROVER_LOGIN found
#   1 — reviews fetched, no matching approval yet
#   2 — `gh api` errored (network, auth, rate limit)
has_bot_approval() {
  local pr_num="$1" body_re="${2:-}" reviews
  if ! reviews=$(gh api "repos/$REPO/pulls/$pr_num/reviews" 2>&1); then
    warn "gh api failed while polling PR #$pr_num: $reviews"
    return 2
  fi
  printf '%s' "$reviews" | jq -e --arg login "$APPROVER_LOGIN" --arg re "$body_re" \
    '[.[] | select(.user.login == $login and .state == "APPROVED" and ((.body // "") | test($re)))] | length > 0' \
    >/dev/null
}

wait_for_approval() {
  local pr_num="$1" body_re="${2:-}" deadline rc
  deadline=$(( $(date +%s) + TIMEOUT ))
  while (( $(date +%s) < deadline )); do
    has_bot_approval "$pr_num" "$body_re"
    rc=$?
    case $rc in
      0) return 0 ;;
      1) : ;;
      2) : ;;
    esac
    sleep "$POLL_INTERVAL"
  done
  return 1
}

wait_not_approved() {
  local pr_num="$1" body_re="${2:-}"
  local grace="${E2E_GRACE:-15}"
  local rc attempt
  sleep "$grace"
  # rc 2 is an API error, not "no approval": retry rather than pass on it.
  for attempt in 1 2 3; do
    rc=0
    has_bot_approval "$pr_num" "$body_re" || rc=$?
    [[ $rc -ne 2 ]] && break
    [[ $attempt -lt 3 ]] && sleep "$POLL_INTERVAL"
  done
  [[ $rc -eq 1 ]]
}

# --- Decisions -----------------------------------------------------------
#
# A missing approval proves nothing: a crash, a wrong token and a skipped job all
# look the same as a correct refusal. So every scenario asserts what the action
# decided, from the line it logs:
#
#   pr-auto-approve pr=<n> decision=<d> reason=<r>
#
# Runs cannot be matched to a PR by SHA or branch: workflow_run events carry the
# default branch, whichever PR they judged. The pr= field is what ties them.

# Prints "<decision> <reason>" for each evaluation of the PR since $2, oldest
# first. Logs of finished runs never change, so each is fetched once. Returns 1
# if anything could not be read: empty output must mean "no decisions", never
# "the API failed". Skipped and cancelled runs have no evaluation to read.
decision_lines() {
  local pr_num="$1" since="$2" runs ids id log text
  runs=$(gh run list -R "$REPO" --workflow "$CALLER_WORKFLOW" --limit 40 \
    --json databaseId,status,conclusion,createdAt 2>/dev/null) || return 1
  ids=$(printf '%s' "$runs" | jq -r --arg s "$since" \
    '[.[] | select(.status == "completed" and .createdAt >= $s
      and (.conclusion == "success" or .conclusion == "failure"))]
     | sort_by(.createdAt) | .[].databaseId') || return 1
  for id in $ids; do
    log="$LOG_DIR/$id.log"
    if [[ ! -e "$log" ]]; then
      text=$(gh run view "$id" -R "$REPO" --log 2>/dev/null) || return 1
      printf '%s\n' "$text" | grep -oE 'pr-auto-approve pr=[0-9a-z]+ decision=.*' >"$log" || true
    fi
    sed -nE "s/^pr-auto-approve pr=$pr_num decision=([a-z]+) reason=(.*)\$/\1 \2/p" "$log"
  done
}

# Poll until an evaluation since $4 made decision $2 with a reason matching $3.
# Any matching line counts: "check still running" comes first, and a run after
# an approval reports that the bot already approved.
wait_decision() {
  local pr_num="$1" decision="$2" reason_re="$3" since="$4" deadline lines="" seen reason
  deadline=$(( $(date +%s) + TIMEOUT ))
  while (( $(date +%s) < deadline )); do
    lines=$(decision_lines "$pr_num" "$since") || lines=""
    # Bash's own match: awk -v rewrites the regex's backslashes, and BSD awk then
    # rejects `\(`. Keeps the same ERE scenarios.json is written in.
    while read -r seen reason; do
      [[ "$seen" == "$decision" && "$reason" =~ $reason_re ]] && return 0
    done <<< "$lines"
    sleep "$POLL_INTERVAL"
  done
  warn "PR #$pr_num: no '$decision' decision matching /$reason_re/. Decisions seen:"
  printf '%s\n' "${lines:-(none)}" >&2
  return 1
}

# The caller's job if: must have stopped the PR before the action ran. That takes
# proof on both sides: a caller run for this branch that GitHub reports as
# skipped, and a readable run history with no decision for this PR. Nothing
# having happened yet, or an API failure, must not pass.
wait_no_decision() {
  local pr_num="$1" since="$2" branch deadline runs lines
  branch=$(gh pr view "$pr_num" -R "$REPO" --json headRefName -q .headRefName) || return 1
  sleep "${E2E_GRACE:-15}"
  deadline=$(( $(date +%s) + TIMEOUT ))
  while (( $(date +%s) < deadline )); do
    if runs=$(gh run list -R "$REPO" --workflow "$CALLER_WORKFLOW" --limit 40 \
        --json headBranch,conclusion,createdAt 2>/dev/null) &&
      printf '%s' "$runs" | jq -e --arg b "$branch" --arg s "$since" \
        'any(.[]; .headBranch == $b and .conclusion == "skipped" and .createdAt >= $s)' >/dev/null &&
      lines=$(decision_lines "$pr_num" "$since"); then
      [[ -z "$lines" ]] && return 0
      warn "PR #$pr_num: unexpected decisions: $lines"
      return 1
    fi
    sleep "$POLL_INTERVAL"
  done
  warn "PR #$pr_num: no skipped caller run seen on $branch since $since"
  return 1
}

# Fails unless the sandbox's caller still runs the commit under test. CI waits its
# turn, but a re-run of an older run can get past that, and a run sharing the
# sandbox would test someone else's commit and report it as this one.
assert_pinned() {
  [[ -n "${E2E_EXPECT_SHA:-}" ]] || return 0
  # Captured, not piped: under pipefail, grep -q exiting early can SIGPIPE gh and fail the pipe (SC2337).
  local caller
  caller=$(gh api "repos/$REPO/contents/.github/workflows/$CALLER_WORKFLOW?ref=main" \
    -H 'Accept: application/vnd.github.raw')
  grep -q "strspc-pr-review@$E2E_EXPECT_SHA\$" <<<"$caller" \
    || fail "the sandbox is not pinned to $E2E_EXPECT_SHA: another run changed it"
}

# Reads a field of a scenario from scenarios.json.
scenario_field() {
  jq -r --arg n "$1" --arg f "$2" '.scenarios[] | select(.name == $n) | .[$f] // ""' "$MANIFEST"
}

# Asserts the outcome scenarios.json states for the running scenario, since $2
# (default: the scenario's start). Both halves matter: the decision proves why,
# and the review proves GitHub holds what the action claims it did.
expect_outcome() {
  local pr_num="$1" since="${2:-$SCENARIO_SINCE}" decision reason_re
  # shellcheck disable=SC2153  # run_scenario in run.sh sets SCENARIO
  decision=$(scenario_field "$SCENARIO" decision)
  reason_re=$(scenario_field "$SCENARIO" reason)
  case "$decision" in
    approved)
      # From the review, not the log: the run that approves is often cancelled
      # by the next one, and the review is what GitHub actually holds.
      wait_for_approval "$pr_num" "Auto-approved: ${reason_re#^}" \
        || fail "$SCENARIO: no approval with a reason matching /$reason_re/"
      ;;
    skip)
      wait_decision "$pr_num" skip "$reason_re" "$since" || fail "$SCENARIO: wrong decision"
      wait_not_approved "$pr_num" || fail "$SCENARIO: approved after all"
      ;;
    none)
      wait_no_decision "$pr_num" "$since" || fail "$SCENARIO: the action ran"
      wait_not_approved "$pr_num" || fail "$SCENARIO: approved after all"
      ;;
    *) fail "$SCENARIO: scenarios.json has no decision" ;;
  esac
}

# Sets the repo variables of a scenarios.json profile, and unsets every variable
# another profile uses, so nothing carries over from the previous one. {reviewer}
# in a value is E2E_REVIEWER_LOGIN, the identity that authors the release PRs.
apply_profile() {
  local profile="$1" name value
  while read -r name; do
    value=$(jq -r --arg p "$profile" --arg n "$name" '.profiles[$p][$n] // empty' "$MANIFEST")
    value="${value//\{reviewer\}/$REVIEWER}"
    if [[ -n "$value" ]]; then
      gh variable set "STRSPC_PR_AUTO_APPROVE_$name" -R "$REPO" --body "$value"
    else
      gh variable delete "STRSPC_PR_AUTO_APPROVE_$name" -R "$REPO" 2>/dev/null || true
    fi
  done < <(jq -r '[.profiles[] | keys[]] | unique | .[]' "$MANIFEST")
}

# Poll until the caller workflow has a successful run of $event on $branch that
# started after $since (ISO-8601 UTC). Proves a trigger fired, independent of
# who approved: the testbed's ruleset also gets a real Copilot review, so an
# approval alone cannot show that a retitle re-evaluated the PR.
wait_caller_run() {
  local branch="$1" event="$2" since="$3" deadline runs
  deadline=$(( $(date +%s) + TIMEOUT ))
  while (( $(date +%s) < deadline )); do
    if runs=$(gh run list -R "$REPO" --workflow "$CALLER_WORKFLOW" --limit 30 \
      --json headBranch,event,status,conclusion,createdAt 2>/dev/null) &&
      printf '%s' "$runs" | jq -e --arg b "$branch" --arg e "$event" --arg s "$since" \
        '[.[] | select(.headBranch == $b and .event == $e and .createdAt > $s and .status == "completed" and .conclusion == "success")] | length > 0' \
        >/dev/null; then
      return 0
    fi
    sleep "$POLL_INTERVAL"
  done
  return 1
}

# 0 when the PR timeline records a review request for Copilot, 1 when it does
# not, 2 on an API error. The REST request for copilot-pull-request-reviewer[bot]
# shows up there as review_requested for the reviewer `Copilot`.
copilot_review_requested() {
  local pr_num="$1" events
  if ! events=$(gh api "repos/$REPO/issues/$pr_num/events" --paginate 2>&1); then
    return 2
  fi
  # --paginate prints one array per page: slurp them so a match on an earlier
  # page is not lost to a later page without one.
  printf '%s' "$events" | jq -es \
    '[.[][] | select(.event == "review_requested" and .requested_reviewer.login == "Copilot")] | length > 0' \
    >/dev/null
}

# Poll until Copilot has been requested as a reviewer on the PR.
wait_copilot_requested() {
  local pr_num="$1" deadline rc
  deadline=$(( $(date +%s) + TIMEOUT ))
  while (( $(date +%s) < deadline )); do
    rc=0
    copilot_review_requested "$pr_num" || rc=$?
    [[ $rc -eq 0 ]] && return 0
    sleep "$POLL_INTERVAL"
  done
  return 1
}

# Poll until the approver has NO live approval on the PR (it was dismissed).
wait_approval_withdrawn() {
  local pr_num="$1" body_re="${2:-}" deadline rc
  deadline=$(( $(date +%s) + TIMEOUT ))
  while (( $(date +%s) < deadline )); do
    rc=0
    has_bot_approval "$pr_num" "$body_re" || rc=$?
    [[ $rc -eq 1 ]] && return 0
    sleep "$POLL_INTERVAL"
  done
  return 1
}
