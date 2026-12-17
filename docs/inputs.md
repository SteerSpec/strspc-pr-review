# Reference: inputs and outputs

Every input of the action, its default, and its outputs. Back to the [README](../README.md).

## Inputs

### Required

| Input | Default | Description |
| ----- | ------- | ----------- |
| `bot-login` | | GitHub login of the bot that posts the approval |
| `bot-github-token` | | PAT for `bot-login`, used to post the approval. Needs `Pull requests: write` only |

### Approval rules

| Input | Default | Description |
| ----- | ------- | ----------- |
| `base-branch` | `main` | Base branch(es) PRs must target: one branch or a comma-separated set such as `develop,main` |
| `rounds-threshold` | `3` | Copilot review rounds before approving regardless of inline comments, unless Copilot's latest review of the current head lists a high or critical finding |
| `rounds-by-type` | `''` | Rounds per Conventional Commit type, read from the PR title, such as `docs:1,chore:0,fix:3,default:3`. `0` means Copilot isn't required for that type (approve on green CI). A type below the default applies only when every changed file matches `copilot-optional-paths`. Empty uses `rounds-threshold` for all PRs. See [Per-type rounds](per-type-rounds.md) |
| `copilot-optional-paths` | `**/*.md,docs/**/*.md` | Globs. A type mapped below the default (`0` included) applies only when every changed file matches, otherwise the PR uses the default (`default` entry, else `rounds-threshold`). Stops a code change from borrowing a relaxed title |
| `protected-paths` | `''` | Comma-separated globs, such as `scripts/**,package.json,rules/**,.strspc/**`: the files your checks run or read and the policy they enforce (a PR can otherwise rewrite the checks it is gated on). A PR changing a matching file is handled by `protected-paths-mode` before every other rule. Added to the built-in `.github/workflows/**` and `.github/actions/**`. See [Protected paths](protected-paths.md) |
| `protected-paths-mode` | `manual` | `manual` waits for a human, `allowlist` applies the normal rules only when every party is on `protected-paths-allowed`, `approve` always applies them, which also turns the built-in workflow protection off. An empty or unknown value means `manual` |
| `protected-paths-allowed` | `''` | Comma-separated logins, without `@`, for `allowlist`. Empty allows nobody |
| `protected-paths-workflows` | `on` | Protects `.github/workflows/**` and `.github/actions/**` as if they were in `protected-paths`. `off` (or `false`) removes them; an empty or unknown value means `on`. While on in `manual` or `allowlist` mode, every PR that is not a promotion or release costs one file comparison, and one of 300 or more files waits. Mode `approve` skips the comparison and the protection |
| `copilot-clean-on` | `verdict` | Which verdicts in Copilot's review overview can pass as clean. `verdict` passes only `Approval recommended`. `no-open-issues` also passes `Needs a closer look` when the body states `No open issues`. An unrecognised value reads as `verdict` and logs a warning. See [Passing Needs a closer look](how-it-works.md#passing-needs-a-closer-look) |
| `exclude-heads` | `''` | Comma-separated head-branch globs whose PRs this action leaves alone: no approval, no withdrawal, no review request, no status comment, and the sweep skips them. Set it to the PRs [strspc-pr-approval](https://github.com/SteerSpec/strspc-pr-approval) handles, such as `develop,release-please--**,chore/sync-release-*,chore/core-*,steerspec-sync/**`. `*` matches within one path segment, `**` across them. Empty excludes nothing |
| `exclude-bases` | `''` | Comma-separated base-branch globs whose PRs this action leaves alone, as `exclude-heads` does, such as `main`. Empty excludes nothing |
| `promotion-branches` | `''` | **Deprecated**, removed in v2: strspc-pr-approval approves promotions. Comma-separated `head:base` pairs approved without a Copilot review, such as `develop:main`. Each base must also be in `base-branch`. A malformed entry is ignored with a warning. Empty turns this off. See [Promotion PRs](how-it-works.md#promotion-prs) |
| `release-branches` | `''` | **Deprecated**, removed in v2: strspc-pr-approval approves release PRs. Comma-separated `source:base` pairs whose release-please PRs are approved without a Copilot review, such as `develop:main`, or a bare base for a repo with no source branch. Needs `release-author`, and each base must also be in `base-branch`. A malformed entry is ignored with a warning. Empty turns this off. See [Release PRs](how-it-works.md#release-prs) |
| `release-author` | `''` | **Deprecated** with `release-branches`. Login that must have authored a release PR and all its commits, such as `my-release-app[bot]`. Without it, `release-branches` refuses every release PR |
| `allow-no-checks` | `false` | When `true`, skip the "all checks must pass" gate when no external CI check runs exist for the head SHA, such as docs-only PRs. A check the base branch requires is still waited for |
| `companion-workflow` | `.github/workflows/pr-approval.yml` | strspc-pr-approval's caller file. An unfinished `strspc-pr-approval` check is not waited for only when GitHub Actions ran it from this file for an approver event, and a run of it from this file for a schedule or a dispatch of the default branch (its sweep) is ignored, finished or not (APPROVE-038); reading the run needs `actions: read`. Empty means the default; `off` = always waited for |

### Copilot

| Input | Default | Description |
| ----- | ------- | ----------- |
| `request-copilot-review` | `false` | When `true`, the action requests the Copilot review itself and skips types set to `0` in `rounds-by-type`. Turn off the ruleset's automatic Copilot review first. Needs `pull_request_target` with the `edited` type in the caller. Failures only warn |
| `copilot-error-retries` | `0` | Times to re-request Copilot's review on the same commit when Copilot reviewed nothing because its run errored or the requester was out of quota. Such reviews never approve or count as rounds. `0` disables, and failures only warn |
| `wait-for-copilot-seconds` | `0` | Seconds to wait for Copilot's review instead of skipping: while its check run is pending, for that and every other running check, and otherwise for the review itself when no check run exists. A failed check ends the wait. `0` disables. See [Copilot cannot re-trigger the workflow](usage.md#copilot-cannot-re-trigger-the-workflow) |

### Tokens

| Input | Default | Description |
| ----- | ------- | ----------- |
| `github-token` | `${{ github.token }}` | Token used for every **read**: check runs, the PR, its reviews. The default is what makes this work on private repos, see [Prerequisites](../README.md#prerequisites) |

### Status comment

| Input | Default | Description |
| ----- | ------- | ----------- |
| `comment-on-skip` | `off` | `blocking` explains a skip a person must act on in one PR comment: a protected path waiting for a human, a failing check, a Copilot review that requested changes, or a promotion or release PR whose proof failed. Posted with `bot-github-token` and edited in place when the reason changes; other skips and approvals only update an existing comment. An unknown value means `off`. See [The status comment](usage.md#the-status-comment) |

### Slack

| Input | Default | Description |
| ----- | ------- | ----------- |
| `slack-channel` | `alert-pr-notifications` | Slack channel for notifications |
| `slack-bot-token` | `''` | Slack bot token (`xoxb-...`) with `chat:write` scope |

### Testing only

| Input | Default | Description |
| ----- | ------- | ----------- |
| `sandbox-repos` | `''` | Comma-separated `owner/repo` list where bot-authored PRs are allowed (e2e only) |
| `test-copilot-logins` | `''` | Extra logins treated as Copilot in sandbox repos (e2e only) |

## Outputs

| Output | Description |
| ------ | ----------- |
| `decision` | `approved`, `skip`, or `error` |
| `reason` | Human-readable explanation |
