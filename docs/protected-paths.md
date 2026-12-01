# Protected paths

Back to the [README](../README.md).

## Protected paths

Some files decide a repository's own policy, such as the rules `strspc check` enforces. A PR that
changes them shouldn't be approved just because Copilot found nothing to say. List them in
`protected-paths` and pick what happens in `protected-paths-mode`:

```yaml
protected-paths: 'rules/**,.strspc/**'
protected-paths-mode: 'manual'
```

`.github/workflows/**` and `.github/actions/**` are protected without being listed (see
[Built-in workflow protection](#built-in-workflow-protection)). Start from that value and add the files your
gating workflows run or read as config (see below).

| Mode | Every party allowed | Any party not allowed |
| ---- | ------------------- | --------------------- |
| `approve` | Normal rules | Normal rules |
| `manual` (default) | Wait for a human | Wait for a human |
| `allowlist` | Normal rules | Wait for a human |

Set them through `STRSPC_PR_AUTO_APPROVE_PROTECTED_PATHS`, `STRSPC_PR_AUTO_APPROVE_PROTECTED_PATHS_MODE`,
`STRSPC_PR_AUTO_APPROVE_PROTECTED_PATHS_ALLOWED` and `STRSPC_PR_AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS`.

- **A refusal comes first.** It beats the rounds threshold and `rounds-by-type`, `0` included.
- **Waiting withdraws.** Any bot approval of the PR is withdrawn, stamped or not. Human approvals are
  left alone.
- **Not knowing means waiting.** A PR of 300 or more files, or a comparison with no merge base, waits in
  `manual` and `allowlist`, because its file list can't be shown to be complete.
- **Being allowed skips nothing.** An allowed PR still needs green CI and a clean Copilot review, or
  enough rounds.
- **Promotion and release PRs aren't gated.** They carry changes already gated one PR at a time into
  their head branch.

## Checks the PR can rewrite

The action approves once every check on the PR's head has passed, but it can't tell what a check
tested. A workflow triggered by `pull_request`, or by `push` to the PR's branch, runs its definition
from the PR's own head, and its checks land on that commit. So a PR can
turn a gating job into a step that always passes, or delete the workflow. With `allow-no-checks: true`,
a PR that leaves no checks at all passes too. Copilot is no backstop: once `rounds-threshold` rounds
have run, its comments no longer block. Unprotected, anyone who can push a branch can get a bot
approval for a PR whose real checks never ran.

This caller itself is safe: `pull_request_target`, `workflow_run` and `schedule` run the default
branch's copy, so a PR can't change it for its own run. The checks it counts are not.

Protect everything a gating check depends on:

| What | Globs |
| ---- | ----- |
| Workflow and action definitions | `.github/workflows/**`, `.github/actions/**` (built in) |
| Files those workflows execute | the scripts they call, such as `scripts/**` or a `Makefile` |
| Files they read as config | package manifests and lockfiles (`package.json`, `package-lock.json`, `go.mod`, `go.sum`), linter configs, `.strspc/**` |
| The policy a check enforces | `rules/**` |

Globs support `*` and `**` only, with no braces, so list each name. Use `manual`, or `allowlist` with
only parties you trust to edit CI. `approve` applies the normal rules to these PRs and so protects
nothing here, the built-in globs included. The cost: in `manual`, every PR touching these files waits for a human, including
Dependabot's `github-actions` bumps and caller re-syncs. In `allowlist`, only the PRs with a party
not on the list wait. A required status check doesn't help here: it only requires that the check
passes, not what it ran.

The parties are the PR author and every commit's author and committer, matched by login without `@`
and ignoring case. A commit with no linked GitHub account isn't allowed, and `web-flow` as committer
(GitHub signing a web or merge commit) isn't counted. A PR of more than 250 commits waits.

### Built-in workflow protection

`.github/workflows/**` and `.github/actions/**` are protected even when `protected-paths` is empty,
under the same `protected-paths-mode` and `protected-paths-allowed`. A refusal that rests on them alone
says so:

```text
protected path '.github/workflows/ci.yml' changed (built-in workflow protection; set protected-paths-workflows to off to opt out); protected-paths-mode is manual
```

Set `protected-paths-workflows` to `off` (`STRSPC_PR_AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS`) to remove
them, for example in a repo where every workflow change is reviewed some other way. Only `off` (or
`false`) does it: an empty or unknown value keeps them, so a caller without the `with:` line is
protected too.

What it costs:

- **More PRs wait for a human:** every PR changing a workflow or a local action, Dependabot
  `github-actions` bumps and caller re-syncs included. In `allowlist`, only those with a party not on
  the list.
- **Every PR is compared.** In `manual` and `allowlist`, each PR that is not a promotion or release
  costs one file comparison, and an approval resting on it re-reads the merge base before and after
  approving. `approve`, like `off`, makes no comparison.
- **Large PRs wait.** A PR of 300 or more files, or one with no merge base, can't be shown not to touch
  a workflow, so it waits in `manual` and `allowlist`.
- **Promotions can stall.** With `promotion-branches`, a promotion is approved only when every PR it
  carries had a standing approval when it merged. A workflow PR that waited and was then merged
  without one, by a bypass for example, blocks the next promotion's approval. Approve such a PR
  rather than bypass it, which needs a reviewer other than its author.

Know the limits:

- **Agents that commit as your account count as you.** Allowing that account allows every agent using
  it. To tell agents apart, have each commit under its own account or GitHub App.
- **This covers accidents, not someone deliberately bypassing it.** Commit identity can be faked, so
  `allowlist` is not a security boundary. `manual` doesn't depend on identity.
- **Globs you leave out are open.** The built-in covers the workflow and action definitions, not the
  scripts and configs they run. A gating check reading an unprotected file can be changed by the
  PR it gates (see above).
- **A caller without the new `with:` lines never passes these inputs, and nothing reports it.** An
  organization variable can look active while protecting nothing, so sync each caller to the template.
