---
name: pr-auto-approve-diagnose
description: Use when a PR is not being auto-approved by the pr-auto-approve action, or when investigating why the bot approved, skipped, or never ran — "why isn't my PR approved", "the bot didn't approve", "auto-approve did nothing", a PR stuck as BLOCKED, or a run whose decision needs explaining.
---

# Diagnosing pr-auto-approve

Every run logs exactly one `decision=` line with a `reason`. Find that line first — it answers the
question in almost every case, and guessing without it wastes time.

## 1. Find the decision

```bash
gh run list --workflow=auto-approve.yml --limit 10 \
  --json databaseId,event,status,conclusion,createdAt,headBranch
gh run view <id> --log | grep 'decision='
```

**`gh run list --branch <pr-branch>` will not show the runs that matter.** `workflow_run`-triggered
runs carry `headBranch` = the **default branch**, not the PR's branch — so filtering by branch
silently hides the exact runs that do the approving. Query the workflow instead.

## 2. Read the reason

### Nothing ran at all

| Symptom | Cause |
|---|---|
| No run for the event | The `if:` excluded it — check the base branch against `STRSPC_PR_AUTO_APPROVE_BASE_BRANCH` (default `main`), `draft`, and the fork guard |
| A `pull_request_review` run with `conclusion: action_required` | GitHub is holding it for approval, **not** a failure. Runs triggered by an actor with no repo membership (notably `Copilot`) are gated this way |
| A `pull_request_review` run with `triggering_actor` `Copilot`, `conclusion: failure`, 0 jobs and "This run likely failed because of a workflow file issue" | The same held run, left unapproved (a maintainer's **Approve and run** would have run its job) and concluded by GitHub: usually when the PR was merged or closed, otherwise after 30 days. The workflow file is fine and no job `if:` can prevent it. Look for the `workflow_run` or sweep run's `decision=` line instead. Confirm with `gh api repos/<owner>/<repo>/actions/runs/<id>/jobs -q .total_count` (0) and the run's `updated_at` (`gh api repos/<owner>/<repo>/actions/runs/<id> -q .updated_at`) against the PR's `closed_at` (`gh api repos/<owner>/<repo>/pulls/<n> -q .closed_at`) |
| No run after Copilot reviewed | Expected. Copilot cannot trigger this workflow — use `wait-for-copilot-seconds` |

### The action ran and skipped

| `reason` | What it means |
|---|---|
| `no Copilot review yet` | Copilot hasn't reviewed. Confirm automatic Copilot review is enabled |
| `no checks on head SHA yet` | No check runs exist. Either CI hasn't started, or the repo has no PR-time CI at all |
| `check still running: <name>` | Waiting on that check. If it's `copilot-pull-request-reviewer` and never resolves, set `wait-for-copilot-seconds`. The run log's `not waiting:` or `gave up waiting for` line says why this run didn't wait it out |
| `… — reading its workflow run was refused; grant \`actions: read\` …` | The caller's job lacks `actions: read` (templates before v1.12), so a sweep run or strspc-pr-approval's unfinished check counts as a check. Add `actions: read` under the job's `permissions:`, or re-sync the caller from the template |
| `required check not reported yet: <name>, …` | The base's rulesets or branch protection require that check and no check run or commit status reports it on the head yet, typically CI whose run GitHub hasn't queued. The action re-runs when CI completes; if the check never appears, GitHub blocks the merge too (APPROVE-044). A `— reading commit statuses was refused` suffix means the job lacks `statuses: read` |
| `required check not passed yet: <name> (<state>), …` | A required check reported by a commit status whose latest state isn't `success` (pending, failure or error) |
| `…; required checks: the rulesets of <base> (403) could not be read, …` | The base's required checks couldn't be read, so only the checks already on the head were gated. The token needs metadata access for rulesets and `contents: read` for branch protection |
| `failing check: <name> (<conclusion>)` | That check didn't pass. Approval requires all green, and an earlier bot approval of the PR is withdrawn. If `<name>` is `copilot-pull-request-reviewer`, see [§2a](#2a-copilots-check-is-red-but-its-review-is-clean) — the review can be clean and the check still red |
| `latest Copilot review requested changes` | `CHANGES_REQUESTED` always blocks, regardless of round count |
| `latest Copilot review has N comments` | Inline comments present and round count below `rounds-threshold` |
| `rounds threshold reached, but the latest Copilot review of <sha> lists N high or critical finding(s)` | The rounds rule stops at high or critical findings in a review of the current head (APPROVE-042). Fix and push, or a human approves. `; approval withdrawn` means the bot had approved the PR before that review arrived, and its approval was taken back (APPROVE-043) |
| `latest Copilot review has N suppressed comment(s)` | Copilot's summary looked clean but it hid findings in a collapsed block in the review **body**. Open the review and expand it |
| `latest Copilot review has verdict '…'` / `lists N open issue(s)` / `lists a previously missed issue` / `has section '…'` / `does not state no open issues` | The overview in the review **body** doesn't show the PR as clean, even with no new inline comments. Read the body. `Needs a closer look` skips unless `copilot-clean-on` is `no-open-issues`, and its sentence can name a finding even with `No open issues`. A verdict or section you don't recognise may mean Copilot changed its wording |
| `latest Copilot review is for an older commit (…)` | You pushed after Copilot reviewed. Wait for re-review — no action needed |
| `latest Copilot review has no commit_id…` | Freshness can't be proven. Check the reviewer really is Copilot |
| `protected path '<path>' changed; protected-paths-mode is …` / `changed files cannot be completely listed; …` | The PR touches `protected-paths` (or its files can't all be listed) and the mode doesn't let it through, so any bot approval was withdrawn. A human approves it. In `allowlist` mode the text after `and` names the party or commit that isn't allowed. `(built-in workflow protection; …)` means the match is `.github/workflows/**` or `.github/actions/**`, protected by default: the PR can rewrite the checks the action counts. Setting `protected-paths-workflows` to `off` removes it; only do that knowingly |
| `PR author is the bot itself` | Self-approval is blocked by GitHub. Expected |
| `PR already approved (reviewDecision=APPROVED)` / `bot already approved head <sha>` | Idempotent no-op. Already done |
| `check_run:` / `workflow_run:` prefixed skips | The event carried no usable PR — draft, fork, wrong base, or a non-PR run |
| `PR base ref '<ref>' not in [...]` | The PR targets a branch outside `base-branch`. See [§2c](#2c-which-variable-value-won) |
| `promotion title …` | A PR matching `promotion-branches` (deprecated, see the `main` row below) needs a plain `chore:` title. Retitle it |
| `head … is not the tip of …` | The head branch moved. The `synchronize` run re-evaluates it — no action needed |
| `commit … has no merged PR into …` / `commit … came from #N, which has no standing approval` | Provenance failed: that code reached the head branch without an approval, possibly through a bypass. A human reviews it and approves the promotion |
| `promotion has 250 commits or more…` | The commit list may be partial. A human approves this one |
| `no Copilot review yet` on a PR into `main` | On a repo with a `develop` default branch, Copilot doesn't review PRs into `main`. Let [strspc-pr-approval](https://github.com/SteerSpec/strspc-pr-approval) approve promotions and releases, and set `STRSPC_PR_AUTO_APPROVE_EXCLUDE_HEADS` to the heads it handles. The `..._PROMOTION_BRANCHES`, `..._RELEASE_BRANCHES` and `..._RELEASE_AUTHOR` variables still work but are deprecated and go in v2 |
| `excluded: head '…' matches exclude-heads '…'` / `excluded: base '…' matches exclude-bases '…'` | Expected: this PR is left to strspc-pr-approval, which posts its own check. If it shouldn't be excluded, narrow `STRSPC_PR_AUTO_APPROVE_EXCLUDE_HEADS` or `..._EXCLUDE_BASES` |
| `release-author is not set…` / `release PR author … is not release-author` / `commit … is not by release-author` | The release path needs its author pinned. Check the value, including `[bot]`. A real mismatch means a person wrote this, so a human reviews it |
| `release PR changes …, which release-please does not own` | Not a generated file. If it's a version file, add it to `version-file` or `extra-files` in `release-please-config.json`. Otherwise a human reviews it |
| `cannot read release-please-config.json at …` / `… is not valid JSON` / `… has no packages` | The file must exist on the base branch |
| `… has N unpromoted commit(s): …; promote first` | Merging now would lose those from the changelog. Merge the promotion: release-please updates the PR, which re-evaluates it |
| `cannot compare … with … (404)…` | No such source branch. Use a bare base in `release-branches` |
| `evaluation failed: …` | An API error, deliberately converted to a skip so it never reds a required check. The status code is in the message. A `5xx` or dropped connection was already retried 3 times, so it means a GitHub outage: check githubstatus.com and re-run the job once it clears |

## 2a. Copilot's check is red but its review is clean

Copilot's **review** and Copilot's **check run** succeed or fail independently. The gate reads the
check, so a clean review sitting in the UI does not mean the check passed:

```
pr-auto-approve pr=42 decision=skip reason=failing check: copilot-pull-request-reviewer (failure)
```

The action is right to refuse — a red check is a red check, and approving past one would hollow out
the whole gate. But the cause is often GitHub-side and transient: Copilot finishes its analysis,
posts the review, then fails to report results back to its own backend.

Confirm by reading the Copilot job log:

```bash
gh run view <copilot-run-id> --log | grep -E 'resultCount=|sweagentd|CAPI proxy'
```

`resultCount=1` followed by `Error reporting results to sweagentd … CAPI proxy POST … fetch failed`
is the transient shape — the review was produced and delivered; only the status report died. A
genuine failure looks different, and the review will be missing rather than present.

**Nothing recovers it automatically.** All three obvious routes are dead ends:

| Attempt | Result |
|---|---|
| Re-run the Copilot run | `This workflow run cannot be retried` — it is a dynamic run |
| Re-request Copilot as a reviewer | `422 Reviews may only be requested from collaborators` |
| Wait for Copilot's review to re-trigger the action | Its review submission produces no workflow run at all |

**Recovery: push a new commit.** Only a new head SHA re-runs Copilot. Make it a real change rather
than an empty one if the branch is going to be reviewed by a human afterwards.

## 2b. The check is green and the PR still says REVIEW_REQUIRED

If `auto-approve` reports **success** but the PR was never approved, and the log has **no
`decision=` line at all**, the evaluation threw. API errors are deliberately converted to a skip so
an outage never reds a required check — which means a permanent misconfiguration looks exactly like
a healthy run.

```bash
gh run view <id> --log | grep 'evaluation failed'
```

The message names the request that was refused:

```
evaluation failed: 403 GET /repos/o/r/commits/<sha>/check-runs — Resource not accessible…
```

A `403` on `/check-runs` has one cause worth knowing: reading check runs needs the **`Checks`**
permission, and **fine-grained PATs cannot be granted it**. Reads must go through the workflow's
`GITHUB_TOKEN` (the `github-token` input, which defaults to it) and the caller must grant
`checks: read`. This fails *only on private repositories* — check runs are readable without the
permission on public ones — so it will have worked everywhere you tested.

## 2c. Which variable value won

The template reads each setting from `STRSPC_PR_AUTO_APPROVE_<INPUT>`. A repo variable replaces the
org one whole; an unset variable means the action's default; a literal in the caller's `with:`
beats both — except `base-branch`, which the job `if:` also reads: a literal `base-branch` with
the variable unset skips every PR to that branch with no run at all. Compare the two levels
before guessing:

```bash
gh variable list --repo <owner>/<repo> | grep STRSPC_PR_AUTO_APPROVE_
gh variable list --org <org> | grep STRSPC_PR_AUTO_APPROVE_
gh api orgs/<org>/actions/variables/<NAME> --jq '.visibility'            # all | private | selected
gh api orgs/<org>/actions/variables/<NAME>/repositories --jq '.repositories[].full_name'  # if selected
```

An org variable this repo has no access to reads as unset, so the repo silently gets the default
(for the base branch: `main`). A caller synced from an older template ignores the variables
entirely: check that its `with:` reads `vars.STRSPC_PR_AUTO_APPROVE_*`.

## 3. Tools that will mislead you

These cost real debugging time — prefer the right-hand column.

| Don't trust | Use instead | Why |
|---|---|---|
| `gh pr view --json reviews` | `gh api repos/{o}/{r}/pulls/{n}/reviews` | It **omits Copilot's review entirely**, making a reviewed PR look unreviewed |
| `gh pr checks` | `gh run view <id> --json status,conclusion` | Serves stale data — shows `pending` for runs that finished |
| The Copilot **workflow run** status | The **check run** on the head SHA | The workflow run can read `in_progress` long after the check completed |
| Copilot's **review** in the PR UI | The **check run** conclusion | They fail independently. A clean review can sit above a red check, and the gate reads the check — see [§2a](#2a-copilots-check-is-red-but-its-review-is-clean) |
| `gh run list --branch <pr-branch>` | `gh run list --workflow=auto-approve.yml` | `workflow_run` runs are attributed to the default branch |

Copilot's check on a commit:

```bash
gh api repos/{owner}/{repo}/commits/<head-sha>/check-runs \
  --jq '.check_runs[] | select(.name=="copilot-pull-request-reviewer") | "\(.status)/\(.conclusion)"'
```

Copilot's review, including its `commit_id` (which drives the freshness rule):

```bash
gh api repos/{owner}/{repo}/pulls/<n>/reviews \
  --jq '.[] | "\(.user.login) \(.state) \(.commit_id[0:8])"'
```

## 4. Confirming the wait actually worked

When `wait-for-copilot-seconds` is doing its job, the approving run stays alive for minutes rather
than seconds:

```bash
gh run view <id> --json attempt,startedAt,updatedAt,conclusion
```

`attempt: 1` with a multi-minute span between `startedAt` and `updatedAt` means it waited and
approved unattended. `attempt: 2` means a human re-ran it — the gap isn't closed yet.

The check-run wait logs one line saying what it did:

- `waiting up to Ns for copilot-pull-request-reviewer and N other check(s): …` means it started.
  Once started, it waits through every pending check, CI included, even after Copilot's finishes.
- `not waiting: <reason>` means it was passed over. The reason is a failed check, Copilot's
  check not pending (CI's completion has to re-trigger), `wait-for-copilot-seconds is 0`, or
  `PR needs no Copilot review`.
- `gave up waiting for <checks> after Ns` means the budget ran out. The run then skips exactly
  as before.

### Sweep runs

A `schedule` or `workflow_dispatch` run is a sweep. It evaluates every open PR and logs:

- `pr-auto-approve: sweep: N of M open PR(s) to evaluate`. Drafts, forks and other bases are not
  counted and leave no line.
- One `pr-auto-approve pr=<n> decision=… reason=…` line per PR, the same line an event run logs.
  `not waiting: a sweep does not wait` means a check was still pending, and the PR's own events
  will evaluate it.
- `pr-auto-approve sweep decision=… reason=…` at the end, the sweep's outputs.

A PR stuck unapproved with green checks and a clean review should be approved by the next sweep. If
it isn't, its own `pr=<n>` line in the sweep's log gives the reason. If no sweep ran, check that the
caller has the `schedule:` trigger on its default branch. GitHub disables schedules in a public repo
with no activity for 60 days.

### The status comment

With `comment-on-skip: blocking`, a PR waiting on a person carries one bot comment starting
`pr-auto-approve will not approve this PR:` with the reason. The run log says
`pr-auto-approve: status comment created on #<n>` (or `updated`, `deduplicated`). A comment that never
appears means the skip was not one a person must act on, the caller lacks the `comment-on-skip` `with:`
line, or the post failed: look for `could not update the status comment on #<n>`. A 403 there means
`bot-github-token` lacks `Pull requests: write`.

## 5. PR merged but still shows REVIEW_REQUIRED

The bot never approved; it was merged by a bypass. Check:

```bash
gh pr view <n> --json reviewDecision,mergeStateStatus
```

Common causes: it was the bootstrap PR that added the workflow (which cannot approve itself under
`pull_request_target`), or an unresolved review thread is blocking while the ruleset requires thread
resolution.
