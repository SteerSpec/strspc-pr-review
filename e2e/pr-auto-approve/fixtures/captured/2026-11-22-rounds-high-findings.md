<!-- ccr-overview-v2 -->

### 🟡 Changes recommended

Critical classification and inheritance-validation gaps can misclassify malformed sub-realms and skip rules that should still be evaluated.

<details open>
<summary><strong>1 open issue</strong></summary>

- <picture><source media="(prefers-color-scheme: dark)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-dark.svg"><source media="(prefers-color-scheme: light)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-light.svg"><img src="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-light.png" alt="High severity" width="62" height="18" align="texttop"></picture> [Preserve parent layout validation when classifying sub-realms](https://github.com/SteerSpec/strspc-manager/pull/373#discussion_r4657620852) · New
</details>

<details>
<summary><strong>1 previously missed issue</strong></summary>

In code that hasn't changed since last review

<details>
<summary><picture><source media="(prefers-color-scheme: dark)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-dark.svg"><source media="(prefers-color-scheme: light)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-light.svg"><img src="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-light.png" alt="High severity" width="62" height="18" align="texttop"></picture> Validate child realm ID before propagating standard kind</summary>

`src/​internal/​realmkind/​realmkind.go:88`

The classifier treats any manifest in a declared child directory as the parent's sub-realm without validating the required ID convention. For example, a Standard root declaring `sub` plus `sub/realm.json` with `kind: "standard"` but an unrelated `realm.id` is rejected by realm-resolve as RR009, yet rule-resolve never runs that validation and this path still returns `standard`, so the malformed child's rules are skipped instead of evaluated. Validate the child ID (`parent.id + "." + name`) before propagating the standard kind.
</details>
</details>

<details>
<summary><strong>2 resolved since last review</strong></summary>

- <picture><source media="(prefers-color-scheme: dark)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-dark.svg"><source media="(prefers-color-scheme: light)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-light.svg"><img src="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-light.png" alt="High severity" width="62" height="18" align="texttop"></picture> [Fail closed when a declared sub-realm manifest is missing](https://github.com/SteerSpec/strspc-manager/pull/373#discussion_r4657602061)
- <picture><source media="(prefers-color-scheme: dark)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-dark.svg"><source media="(prefers-color-scheme: light)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-light.svg"><img src="https://github.githubassets.com/static/images/icons/copilot-code-review/high-v2-light.png" alt="High severity" width="62" height="18" align="texttop"></picture> [Reject undeclared nested standard Realm manifests](https://github.com/SteerSpec/strspc-manager/pull/373#discussion_r4657602045)
</details>

<sub>Review effort: Lite</sub>
