# Troubleshooting

Back to the [README](../README.md).

## Troubleshooting

Not approving? Every run logs a `reason`, also available as the `reason` output.

### Waiting on Copilot

| `reason` | Cause and fix |
| -------- | ------------- |
| `no Copilot review yet` | Copilot hasn't reviewed the PR. Enable **automatic Copilot code review**, see [Prerequisites](../README.md#prerequisites) |
| `no Copilot review yet (its last attempt errored; …)`<br>`… hit the requester's quota; …` | Copilot reviewed nothing: its run failed, or the person who requested the review ran out of Copilot quota. That review is ignored, not counted as clean or as a round. The text after `;` says whether the action re-requested it (`copilot-error-retries`), ran out of retries, or you should re-request it by hand |
| `latest Copilot review says it could not review any files` | Every changed file is excluded from Copilot review, so no review of this PR can come out clean, and it doesn't count as a round. Have a human approve it |
| `latest Copilot review requested changes` | Copilot posted `CHANGES_REQUESTED`, which always blocks. Address the feedback and push |
| `latest Copilot review has N comments` | Copilot left inline comments and the round count is below `rounds-threshold` (default 3). Resolve them, or let more rounds accrue |
| `rounds threshold reached, but the latest Copilot review of <sha> lists N high or critical finding(s)` | Copilot's review of this very commit lists high or critical findings, open or previously missed, so the rounds rule doesn't approve. More rounds won't help. Fix them and push, or have a human approve if they're wrong. With `; approval withdrawn`, the bot had approved the PR before that review arrived, and the action took its approval back |
| `latest Copilot review has N suppressed comment(s)` | Copilot's summary looked clean but it hid findings in a collapsed suppressed-comments block in the review body. Open the review, expand the section, and act on it, or let more rounds accrue |
| `latest Copilot review has verdict '…'`<br>`lists N open issue(s)`<br>`lists a previously missed issue`<br>`has section '…'`<br>`does not state no open issues` | The review's overview doesn't show it as clean, even with no new inline comments. Read the review body, fix or resolve what it lists, and push for a new review, or let more rounds accrue. `Needs a closer look` often leaves nothing to fix: read the sentence under the verdict, then have a human approve, or see [Passing Needs a closer look](how-it-works.md#passing-needs-a-closer-look). A verdict or section you don't recognise may mean Copilot changed its wording |
| `latest Copilot review has no verdict overview` | The review body isn't in the overview format the action reads, so it can't prove the review clean. Check that the reviewer really is Copilot, or let more rounds accrue |
| `latest Copilot review is for an older commit (...)` | You pushed after Copilot reviewed, so its verdict predates the current head. Wait for Copilot to re-review the new commit |
| `latest Copilot review has no commit_id...` | The review carries no commit, so it can't be tied to the head. This is unexpected from real Copilot reviews, so check the reviewer really is Copilot and not a synthetic review posted without a `commit_id` |

### PRs left to strspc-pr-approval

| `reason` | Cause and fix |
| -------- | ------------- |
| `excluded: head '…' matches exclude-heads '…'`<br>`excluded: base '…' matches exclude-bases '…'` | Expected: [strspc-pr-approval](https://github.com/SteerSpec/strspc-pr-approval) handles this PR and posts its own check. If it shouldn't be excluded, narrow `exclude-heads` or `exclude-bases` |

A run that still sets `promotion-branches`, `release-branches` or `release-author` logs a warning that
they are deprecated and go in v2. Move those PRs to strspc-pr-approval and set `exclude-heads` to
match them.

### Promotions that skip

The promotion path is deprecated and goes in v2.

| `reason` | Cause and fix |
| -------- | ------------- |
| `promotion title type '…' would be counted twice…`<br>`promotion title is marked breaking…`<br>`promotion title is not a Conventional Commit…` | Retitle the PR `chore: promote develop to main` |
| `head … is not the tip of …` | The head branch has moved. The `synchronize` run re-evaluates the new head, so there's nothing to do |
| `commit … has no merged PR into …` | The commit reached the head branch without a PR. Review it, then have a human approve the promotion |
| `commit … came from #N, which has no standing approval` | That PR merged without a [standing approval](how-it-works.md#promotion-prs): none at all, a dismissed one, one given after the merge, or one of an earlier commit. Have a human review what it changed and approve the promotion |
| `promotion has 250 commits or more…` | The commit list may be partial, so nothing can be proven. Promote more often, or have a human approve this one |
| `commit list does not include the evaluated head …` | The head was force-pushed during the run. The next run re-evaluates it |

### Release PRs that skip

The release path is deprecated and goes in v2.

| `reason` | Cause and fix |
| -------- | ------------- |
| `release-author is not set…` | `release-branches` needs `STRSPC_PR_AUTO_APPROVE_RELEASE_AUTHOR`. Set it to the login on your release PRs |
| `release PR author … is not release-author`<br>`commit … is not by release-author` | Someone other than release-please wrote this. Check `release-author`, including the `[bot]` suffix, then have a human review what changed |
| `cannot read release-please-config.json at …`<br>`… is not valid JSON`<br>`… has no packages` | The action needs that file on the base branch to know what release-please owns. Add it, or have a human approve |
| `release PR changes …, which release-please does not own` | A file outside the changelog, manifest and configured version files. If it's a version file, add it to `version-file` or `extra-files`. Otherwise have a human review it |
| `release PR changes 300 files or more…`<br>`release PR has 250 commits or more…`<br>`the comparison reported no merge base…` | Nothing can be proven from what the API returned. Have a human review it |
| `… has N unpromoted commit(s): …; promote first`<br>`… commits ahead of …; promote first` | Those commits would be lost from this release. Merge the promotion, and release-please updates this PR, which re-evaluates it |
| `cannot compare … with … (404)…` | The source branch doesn't exist. Use a bare base in `release-branches` |

### Waiting on CI

| `reason` | Cause and fix |
| -------- | ------------- |
| `check still running: <name>`<br>`no checks on head SHA yet` | CI hasn't finished. The action re-runs when it completes: through `workflow_run` for GitHub Actions CI, or `check_run` for third-party checks. If it never re-runs, see [If your CI is GitHub Actions](usage.md#if-your-ci-is-github-actions-you-need-workflow_run) |
| `failing check: <name> (<conclusion>)` | That check didn't pass. Fix CI: approval requires all checks green. An earlier bot approval of the PR is withdrawn |
| `required check not reported yet: <name>, …` | The base branch's rulesets or branch protection require that check, and nothing on the head reports it yet: GitHub Actions creates a workflow's checks only once its run is queued, which can be a minute after a faster third-party check has passed. The action re-runs when CI completes. If the check never appears (a path filter, a renamed job), GitHub won't let the PR merge either: fix the workflow or the rule (APPROVE-044) |
| `required check not passed yet: <name> (<state>), …` | A check the base requires is reported by a commit status, and its latest state isn't `success`: `pending` while it runs, `failure` or `error` once it has failed. Unlike a failing check run, this doesn't withdraw an earlier approval |
| `… — reading commit statuses was refused (403); grant \`statuses: read\` …` | A required check has no check run, and the caller's job can't read commit statuses to look for it there. Add `statuses: read` under the job's `permissions:`, or re-sync the caller from the template |
| `…; required checks: the rulesets of <base> (403) could not be read, …` | The action couldn't read which checks the base requires, so it gated only the checks already on the head, as before APPROVE-044. Rulesets need only metadata access and branch protection `contents: read`; a 404 usually means the token can't see the repository |

### The PR changed during the run

| `reason` | Cause and fix |
| -------- | ------------- |
| `head moved from … during evaluation`<br>`PR base changed from … during evaluation`<br>`PR title changed during evaluation…` | The PR's head, base branch or title changed while the run evaluated it, so nothing was approved under the stale inputs. The next run (push, retarget or `edited` event) re-evaluates, so nothing needs fixing unless it repeats on every run |
| `PR converted to draft during evaluation` | The PR became a draft during the run, so no approval was posted. Mark it ready for review, and the template re-evaluates on `ready_for_review` |
| `PR head, base, title or draft state changed while approving; approval withdrawn` | The same race, landing between the final re-read and the approval. The approval was posted and immediately dismissed, along with any second bot approval of the same head that a retried approval request left, and the next run re-evaluates |
| `check <name> failed (<conclusion>) while approving; approval withdrawn`<br>`could not re-read the checks after approving (…); approval withdrawn` | A check on the head failed between the run's check gate and its approval, typically while another run (a sweep, or a PR event run not yet cancelled) evaluated the same PR. The checks are read again once the approval is posted, and the approval is dismissed, along with any second bot approval of the same head. A check that only started is left alone: the run its completion starts re-evaluates |
| `base <branch> was rewritten (merge base … -> …) during evaluation`<br>`… while approving; approval withdrawn` | The base branch was force-pushed while the run evaluated a relaxed type or a protected-paths pass, so the diff the gate judged is no longer the PR's diff. Nothing is approved, or the approval is dismissed, and the next run re-evaluates. A base that merely moved on through unrelated merges keeps its merge base and doesn't trigger this |

### Relaxed types

| `reason` | Cause and fix |
| -------- | ------------- |
| `…; type '<type>' is relaxed to N round(s) but the PR touches files outside copilot-optional-paths, so the default M applies` | The title's type is below the default in `rounds-by-type`, but the diff reaches outside `copilot-optional-paths`, so the default rules apply. The text before `;` is the ordinary reason under those rules. Expected for a code change with a relaxed title, otherwise widen the globs |
| `evaluation failed: 403 … /compare/…`<br>`evaluation failed: 404 … /compare/…` | The changed-files listing for a relaxed type failed. A `403` means the **read** token lacks `contents: read`, so restore it in the caller's job permissions. A `404` means the evaluated head SHA is no longer on the PR after a force-push, and the next run re-evaluates the new head. Either way any earlier bot approval stamped with a relaxed threshold is **withdrawn first** (`Withdrawn: the changed files of … could not be listed …`) |
| `could not list the PR's reviews, so an earlier approval stamped with a relaxed rounds-by-type threshold cannot be found and withdrawn: …` | The job fails on purpose (`decision=error`): a skip would leave such an approval standing unseen. The action already retries a 5xx or a dropped connection 3 times (1 s, 4 s and 9 s apart), so this means the outage outlasted those retries or a rate limit hit. Re-run the job once GitHub recovers. A persistent `403` means the **read** token can't read pull requests |

### Protected paths

| `reason` | Cause and fix |
| -------- | ------------- |
| `protected path '<path>' changed; protected-paths-mode is manual` | The PR touches a file in `protected-paths`. Have a human review and approve it. Any bot approval was withdrawn |
| `protected path '<path>' changed; protected-paths-mode is allowlist and party '<login>' is not on protected-paths-allowed`<br>`… and commit … has an author or committer with no GitHub account`<br>`… and the PR has no author account` | Someone not on `protected-paths-allowed` wrote or committed part of the PR, or a commit isn't linked to a GitHub account. Have a human approve it, or add the login if it should be trusted |
| `… and the PR has N commits, more than the 250 that can be checked`<br>`… and the comparison returned M of N commits` | Not every commit could be read, so not every party is known. Have a human approve it |
| `changed files cannot be completely listed; protected-paths-mode is …`<br>`the comparison reported no merge base, so the changed files cannot be re-verified; …` | The PR changes 300 files or more, or GitHub's comparison came back incomplete, so it can't be shown to avoid protected paths. Have a human approve it |
| `evaluation failed: 403 … /compare/…` with `protected-paths` set | The file listing failed. Any bot approval was withdrawn first (`Withdrawn: the changed files of … could not be checked against protected-paths …`). A `403` means the **read** token lacks `contents: read` |
| `could not list the PR's reviews, so a bot approval on a protected path cannot be found and withdrawn: …` | The job fails on purpose (`decision=error`), since an approval may still stand. Re-run the job once GitHub recovers |

### Tokens and configuration

| `reason` | Cause and fix |
| -------- | ------------- |
| `evaluation failed: 403 … /check-runs` | The **read** token can't list check runs. Reads must use the workflow's `GITHUB_TOKEN` (the `github-token` input, default) and the caller must grant `checks: read`, because a fine-grained PAT can't be given the `Checks` permission. This fails **only on private repositories**, so it works everywhere you'd think to test it |
| `bot-login is empty: set the STRSPC_PR_AUTO_APPROVE_BOT_LOGIN organization or repository variable…` | The job fails on purpose. A blank `bot-login` also disables the caller's `github.actor != (vars.STRSPC_PR_AUTO_APPROVE_BOT_LOGIN \|\| …)` loop guard, so each approval would re-trigger the workflow. Set the variable at org or repo level, check an org variable's repository access, or hard-code the login in both places |
| `PR base ref '...' not in [...]`, optionally prefixed `check_run:` or `workflow_run:` | The PR targets a branch outside `base-branch`. Check `STRSPC_PR_AUTO_APPROVE_BASE_BRANCH` at repo and org level, see [Organization-wide configuration](usage.md#organization-wide-configuration) |
| No status comment, with `comment-on-skip: blocking` | The log line `could not update the status comment on #<n>` gives the cause: a 403 means `bot-github-token` lacks `Pull requests: write`. With no such line, the skip was not one a person must act on, or the caller lacks the template's `comment-on-skip` `with:` line. See [The status comment](usage.md#the-status-comment) |
| `pull_request_target` runs end in **Startup failure**, while `workflow_run` runs still approve | The repo is public and GitHub's default event policy blocks `pull_request_target`. The run's annotation says *"GitHub restricts `pull_request_target` on public repositories by default"*. Add an event policy for the caller workflow, see [Allow `pull_request_target` on a public repo](usage.md#allow-pull_request_target-on-a-public-repo) |
| `pull_request_review` runs triggered by `Copilot` end in **Failure** with 0 jobs and *"This run likely failed because of a workflow file issue"* | Expected, and the workflow file is fine. GitHub holds every run that Copilot's review starts at `action_required`, before any job exists, so the job `if:` cannot skip it. Unless a maintainer approves it (**Approve and run**), it never gets a job, and GitHub later concludes it as `failure`, usually when the PR is merged or closed, otherwise after 30 days. The approval comes from the `workflow_run` or sweep run, so only the red mark is affected. See [Copilot cannot re-trigger the workflow](usage.md#copilot-cannot-re-trigger-the-workflow) |
| Nothing runs at all | Confirm `BOT_GITHUB_TOKEN` belongs to `bot-login` with write access, and that `STRSPC_PR_AUTO_APPROVE_BOT_LOGIN` (or the older `PR_AUTO_APPROVE_BOT_LOGIN`) is set so the review-loop guard works. If the PR's base branch isn't in `STRSPC_PR_AUTO_APPROVE_BASE_BRANCH` (default `main`), the job `if:` skips it |

### Expected skips

| `reason` | Cause and fix |
| -------- | ------------- |
| `triggered by the bot's own review` | The run was started by the bot's approval and exits without evaluating. If you see many of these, the `if:` loop guard doesn't match `bot-login` |
| `PR author is the bot itself` | The bot can't approve its own PR, except in `sandbox-repos` |
