// SPDX-License-Identifier: Apache-2.0
// Unit tests for the pr-auto-approve decision logic.
// Run with: node --test scripts/pr-auto-approve/

const { test } = require('node:test');
const assert = require('node:assert/strict');
const decide = require('./decide.js');

// Configure module-level env so all tests share the same bot/sandbox/branch
// defaults — override per-test as needed.
process.env.AUTO_APPROVE_BOT_LOGIN = 'axeptio-bot';
process.env.AUTO_APPROVE_SANDBOX_REPOS = 'axeptio/test-only-repo,axeptio/tech-scripts';
process.env.AUTO_APPROVE_BASE_BRANCH = 'develop';
process.env.AUTO_APPROVE_ROUNDS_THRESHOLD = '3';

// -- Test helpers ---------------------------------------------------------

// Default check-runs fixture: one completed successful CI check so tests
// focused on review logic don't trip over the empty-checks guard.
const DEFAULT_CHECK_RUNS = [
  {
    name: 'ci',
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-04-15T10:00:00Z',
    app: { id: 1 },
    details_url: 'https://github.com/x/y/actions/runs/777',
  },
];

function withReviewDefaults(r) {
  if (!r || typeof r !== 'object') return r;
  const out = { ...r };
  if (!('commit_id' in out)) out.commit_id = 'deadbeef';
  if (!('body' in out)) out.body = overviewBody();
  return out;
}

function makeFakeGithub({
  checkRuns = DEFAULT_CHECK_RUNS,
  reviews = [],
  reviewComments = {},
  createReviewImpl,
  getPrImpl,
  reviewDecision = null,
  graphqlImpl,
  changedFiles = ['README.md'],
  // Commits on the comparison, for the protected-paths allowlist. The fake
  // pages them as the compare endpoint does.
  commits = [],
  totalCommits = commits.length,
  // Replaces the whole compare response (or throws); `calls.compare` still records.
  compareImpl,
  // The base branch's required status checks: rules from GET rules/branches
  // (the ruleset shape), and classic protection's required_status_checks as
  // GET /branches returns it. Each *Impl replaces its response (or throws).
  branchRules = [],
  classicRequired = null,
  branchRulesImpl,
  getBranchImpl,
  // The head's commit statuses, as the combined-status endpoint lists them.
  statuses = [],
  statusImpl,
} = {}) {
  const calls = { createReview: [], graphql: [], compare: [], dismiss: [], branchRules: [], getBranch: [], status: [] };

  const paginate = async (fn, params, mapper) => {
    const pages = await fn(params);
    if (mapper) return mapper(pages);
    return pages.data;
  };

  const github = {
    paginate,
    graphql: async (query, vars) => {
      calls.graphql.push({ query, vars });
      if (graphqlImpl) return graphqlImpl(query, vars);
      return { repository: { pullRequest: { reviewDecision } } };
    },
    rest: {
      checks: {
        listForRef: async () => ({ data: { total_count: checkRuns.length, check_runs: checkRuns } }),
      },
      repos: {
        getBranchRules: async (args) => {
          calls.branchRules.push(args);
          if (branchRulesImpl) return branchRulesImpl(args);
          return { data: branchRules };
        },
        getBranch: async (args) => {
          calls.getBranch.push(args);
          if (getBranchImpl) return getBranchImpl(args);
          return {
            data: {
              name: args.branch,
              protected: Boolean(classicRequired),
              protection: {
                enabled: Boolean(classicRequired),
                required_status_checks: classicRequired ||
                  { enforcement_level: 'off', contexts: [], checks: [] },
              },
            },
          };
        },
        getCombinedStatusForRef: async (args) => {
          calls.status.push(args);
          if (statusImpl) return statusImpl(args);
          return { data: { state: 'success', total_count: statuses.length, statuses } };
        },
        // The compare endpoint puts the files on the first page only, capped at
        // 300: one object, not a paginated list.
        compareCommitsWithBasehead: async (args) => {
          calls.compare.push(args);
          if (compareImpl) return compareImpl(args, calls.compare.length);
          const perPage = args.per_page || 250;
          const page = args.page || 1;
          return {
            data: {
              merge_base_commit: { sha: 'mb000001' },
              files: changedFiles.map((filename) => ({ filename })),
              total_commits: totalCommits,
              commits: commits.slice((page - 1) * perPage, page * perPage),
            },
          };
        },
      },
      pulls: {
        get: async ({ pull_number }) => {
          if (getPrImpl) return getPrImpl(pull_number);
          return {
            data: {
              number: pull_number,
              draft: false,
              user: { login: 'someone' },
              head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
              base: { ref: 'develop' },
              html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
            },
          };
        },
        // Reviews default to naming the head SHA — in production Copilot's latest
        // review normally IS of the current commit, so "fresh" is the right default
        // for the many fixtures that aren't about freshness. Tests that exercise the
        // staleness guard set commit_id explicitly (including `commit_id: undefined`
        // to represent a review that carries no commit at all).
        // Likewise a review with no `body` key gets a clean overview body, the only
        // shape that can approve; tests about the body set it explicitly
        // (including `body: undefined`).
        listReviews: async () => ({
          data: reviews.map((r) => withReviewDefaults(r)),
        }),
        listCommentsForReview: async ({ review_id }) => ({
          data: reviewComments[review_id] || [],
        }),
        createReview: async (args) => {
          calls.createReview.push(args);
          if (createReviewImpl) return createReviewImpl(args);
          return { data: { id: 999, state: 'APPROVED' } };
        },
        dismissReview: async (args) => {
          calls.dismiss.push(args);
          return { data: {} };
        },
      },
    },
  };

  return { github, calls };
}

function makeCore() {
  const outputs = {};
  const summaryBuffer = [];
  const warnings = [];
  return {
    outputs,
    summaryBuffer,
    warnings,
    setOutput: (k, v) => {
      outputs[k] = v;
    },
    info: () => {},
    error: () => {},
    warning: (m) => {
      warnings.push(m);
    },
    summary: {
      addRaw(s) {
        summaryBuffer.push(s);
        return this;
      },
      async write() {
        /* no-op for tests */
      },
    },
  };
}

function makeContext({
  prOverrides = {},
  runId = 111,
  owner = 'axeptio',
  // Default to the sandbox repo so test-login-override tests work without
  // per-test plumbing. Production-path tests that care about the sandbox
  // gate (e.g. "override ignored outside sandbox") pass an explicit repo.
  repo = 'test-only-repo',
} = {}) {
  const pr = {
    number: 42,
    draft: false,
    html_url: 'https://github.com/axeptio/test-repo/pull/42',
    user: { login: 'someone' },
    head: { sha: 'deadbeef', repo: { full_name: `${owner}/${repo}` } },
    base: { ref: 'develop' },
    ...prOverrides,
  };
  return {
    runId,
    repo: { owner, repo },
    payload: { pull_request: pr },
  };
}

// -- Tests ---------------------------------------------------------------

test('skip: no pull_request payload', async () => {
  const core = makeCore();
  const ctx = { runId: 1, repo: { owner: 'o', repo: 'r' }, payload: {} };
  const { github } = makeFakeGithub();
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no pull_request/);
});

// Would be approved if the gate let it through: a clean Copilot review on green
// CI. Without one, the tests below would skip for the wrong reason and pass.
function makeApprovableGithub(opts = {}) {
  return makeFakeGithub({
    reviews: [{
      id: 1,
      state: 'COMMENTED',
      commit_id: 'deadbeef',
      submitted_at: '2026-04-16T10:00:00Z',
      user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
    }],
    reviewComments: { 1: [] },
    ...opts,
  });
}

test('skip: draft PR in the event payload, without a caller guard', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub();
  const ctx = makeContext({ prOverrides: { draft: true } });
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /PR is draft/);
  assert.equal(calls.createReview.length, 0);
});

// workflow_run and check_run runs carry the default branch as their head, so
// the e2e harness can only tell which PR a run judged from this line.
test('the decision line names the PR it judged', async () => {
  const core = makeCore();
  const lines = [];
  core.info = (m) => lines.push(m);
  const { github } = makeApprovableGithub();
  const ctx = makeContext({ prOverrides: { number: 57, draft: true } });
  await decide({ github, context: ctx, core });
  assert.ok(
    lines.some((l) => /^pr-auto-approve pr=57 decision=skip reason=PR is draft/.test(l)),
    lines.join('\n'),
  );
});

test('the decision line says when no PR was resolved', async () => {
  const core = makeCore();
  const lines = [];
  core.info = (m) => lines.push(m);
  const { github } = makeFakeGithub();
  await decide({ github, context: { runId: 1, repo: { owner: 'o', repo: 'r' }, payload: {} }, core });
  assert.ok(lines.some((l) => /^pr-auto-approve pr=none decision=skip /.test(l)), lines.join('\n'));
});

test('skip: fork PR in the event payload, without a caller guard', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub();
  const ctx = makeContext({
    prOverrides: { head: { sha: 'deadbeef', repo: { full_name: 'someone-else/fork' } } },
  });
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /head repo does not match/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: PR whose head repo was deleted cannot be shown to be same-repo', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub();
  const ctx = makeContext({ prOverrides: { head: { sha: 'deadbeef', repo: null } } });
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /head repo does not match/);
  assert.equal(calls.createReview.length, 0);
});

test('approve: same-repo non-draft PR in the event payload still reaches approval', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub();
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.createReview.length, 1);
});

test('skip: PR author is the bot (in production repo)', async () => {
  const core = makeCore();
  const ctx = makeContext({
    owner: 'axeptio',
    repo: 'script-runner', // NOT a sandbox repo
    prOverrides: { user: { login: 'axeptio-bot' } },
  });
  const { github } = makeFakeGithub();
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /author is the bot/);
});

test('sandbox repo: bot-authored PR is NOT skipped (e2e harness path)', async () => {
  // Default makeContext repo is 'test-only-repo' — a sandbox.
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const ctx = makeContext({
    prOverrides: { user: { login: 'axeptio-bot' } },
  });
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-16T10:00:00Z', user: cp },
    ],
    reviewComments: { 1: [] },
  });
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.createReview.length, 1);
});

test('skip: no check runs on head SHA (CI not started yet)', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({ checkRuns: [] });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no checks on head SHA/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: no checks and allow-no-checks not set (default strict)', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({ checkRuns: [] });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no checks on head SHA/);
});

test('approve: no checks but allow-no-checks=true and copilot-clean', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const original = process.env.AUTO_APPROVE_ALLOW_NO_CHECKS;
  process.env.AUTO_APPROVE_ALLOW_NO_CHECKS = 'true';
  try {
    const { github, calls } = makeFakeGithub({
      checkRuns: [],
      reviews: [
        {
          id: 7,
          state: 'COMMENTED',
          submitted_at: '2026-04-15T10:00:00Z',
          user: cp,
        },
      ],
      reviewComments: { 7: [] },
    });
    const result = await decide({ github, context: makeContext(), core });
    assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
    assert.match(result.reason, /copilot-clean/);
    assert.equal(calls.createReview.length, 1);
  } finally {
    if (original == null) {
      delete process.env.AUTO_APPROVE_ALLOW_NO_CHECKS;
    } else {
      process.env.AUTO_APPROVE_ALLOW_NO_CHECKS = original;
    }
  }
});

test('skip: failing check run', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    checkRuns: [
      {
        name: 'build',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-04-15T10:00:00Z',
        app: { id: 1 },
        details_url: 'https://x/runs/999',
      },
    ],
  });
  const result = await decide({ github, context: makeContext(), core: core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /failing check: build/);
});

// A retitle reruns the title check on the same head: an approval given while the
// old title's check was green must not outlive the new title's failing check.
const FAILING_COMMITS = [{
  name: 'commits', status: 'completed', conclusion: 'failure',
  started_at: '2026-04-15T10:05:00Z', app: { id: 1 }, details_url: 'https://x/runs/888',
}];
const botApprovalOf = (id, login = 'axeptio-bot') => ({
  id, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login }, body: 'Auto-approved: copilot-clean.',
});

test('failing check withdraws the bot approval of the head, then skips', async () => {
  const core = makeCore();
  const reviews = [botApprovalOf(41)];
  const { github, calls } = makeFakeGithub({ checkRuns: FAILING_COMMITS, reviews });
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => {
    dismissed.push(a);
    reviews[0].state = 'DISMISSED';
    return { data: {} };
  };
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^failing check: commits \(failure\)/);
  assert.deepEqual(dismissed.map((d) => d.review_id), [41]);
  assert.match(dismissed[0].message, /^Withdrawn: failing check: commits \(failure\)\.$/);
  assert.equal(calls.createReview.length, 0);
});

test('failing check leaves approvals by others alone', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({ checkRuns: FAILING_COMMITS, reviews: [botApprovalOf(42, 'a-human')] });
  github.rest.pulls.dismissReview = async () => { throw new Error('must not dismiss'); };
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^failing check: commits/);
});

test('failing check fails closed when the bot approval cannot be withdrawn', async () => {
  const core = makeCore();
  const failures = [];
  core.setFailed = (m) => failures.push(m);
  const { github } = makeFakeGithub({ checkRuns: FAILING_COMMITS, reviews: [botApprovalOf(43)] });
  github.rest.pulls.dismissReview = async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); };
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'error');
  assert.match(result.reason, /could not withdraw the stale approval \(review 43\): 403 forbidden/);
  assert.equal(failures.length, 1);
});

test('a queued rerun with no timestamps hides the older green run of the same check', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    checkRuns: [
      { id: 1, name: 'commits', status: 'completed', conclusion: 'success', started_at: '2026-04-15T10:00:00Z', app: { id: 1 }, details_url: 'https://x/runs/1' },
      { id: 2, name: 'commits', status: 'queued', conclusion: null, started_at: null, completed_at: null, app: { id: 1 }, details_url: 'https://x/runs/2' },
    ],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^check still running: commits/);
  assert.equal(calls.createReview.length, 0);
});

test('self-pending filter: current workflow run is ignored', async () => {
  const core = makeCore();
  const ctx = makeContext({ runId: 12345 });
  const { github } = makeFakeGithub({
    checkRuns: [
      {
        // current workflow's own check — should be filtered out by runId match
        name: 'Auto-approve if Copilot conditions met',
        status: 'in_progress',
        conclusion: null,
        started_at: '2026-04-15T10:00:00Z',
        app: { id: 15368 },
        details_url: 'https://github.com/x/y/actions/runs/12345/job/99',
      },
      {
        // a regular CI check that passed — so we don't trip the empty guard
        name: 'ci',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-04-15T10:05:00Z',
        app: { id: 1 },
        details_url: 'https://github.com/x/y/actions/runs/777',
      },
    ],
    reviews: [
      {
        id: 1,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T09:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 1: [] },
  });
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('self-filter is bounded: /runs/111 must not match /runs/1111', async () => {
  const core = makeCore();
  // runId is 111; another workflow's check has details_url /runs/1111.
  // If the filter were a loose .includes(), the non-self check would be
  // dropped and the empty-checks guard would skip approval.
  const ctx = makeContext({ runId: 111 });
  const { github, calls } = makeFakeGithub({
    checkRuns: [
      {
        name: 'unrelated-ci',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-04-15T10:00:00Z',
        app: { id: 1 },
        details_url: 'https://github.com/x/y/actions/runs/1111', // different run!
      },
    ],
    reviews: [
      {
        id: 1,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T09:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 1: [] },
  });
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.createReview.length, 1);
});

test('rerun dedupe: old failure replaced by newer success', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    checkRuns: [
      {
        name: 'lint',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-04-15T09:00:00Z',
        app: { id: 7 },
        details_url: 'https://x/runs/1',
      },
      {
        name: 'lint',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-04-15T10:00:00Z',
        app: { id: 7 },
        details_url: 'https://x/runs/2',
      },
    ],
    reviews: [
      {
        id: 1,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:30:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 1: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved');
});

test('cancelled check conclusion is non-blocking', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github } = makeFakeGithub({
    checkRuns: [
      {
        name: 'ci',
        status: 'completed',
        conclusion: 'cancelled',
        started_at: '2026-04-15T10:00:00Z',
        app: { id: 1 },
        details_url: 'https://x/runs/999',
      },
    ],
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T10:30:00Z', user: cp },
    ],
    reviewComments: { 1: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('stale check conclusion is non-blocking', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github } = makeFakeGithub({
    checkRuns: [
      {
        name: 'ci',
        status: 'completed',
        conclusion: 'stale',
        started_at: '2026-04-15T10:00:00Z',
        app: { id: 1 },
        details_url: 'https://x/runs/999',
      },
    ],
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T10:30:00Z', user: cp },
    ],
    reviewComments: { 1: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('failure/timed_out conclusions still block approval', async () => {
  for (const conclusion of ['failure', 'timed_out', 'action_required']) {
    const core = makeCore();
    const { github } = makeFakeGithub({
      checkRuns: [
        {
          name: 'ci',
          status: 'completed',
          conclusion,
          started_at: '2026-04-15T10:00:00Z',
          app: { id: 1 },
          details_url: 'https://x/runs/999',
        },
      ],
    });
    const result = await decide({ github, context: makeContext(), core });
    assert.equal(result.decision, 'skip', `expected skip for ${conclusion}`);
    assert.match(result.reason, /failing check/, `expected failing-check reason for ${conclusion}`);
  }
});

test('skip: pending non-self check', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    checkRuns: [
      {
        name: 'integration-tests',
        status: 'in_progress',
        conclusion: null,
        started_at: '2026-04-15T10:00:00Z',
        app: { id: 42 },
        details_url: 'https://x/runs/888',
      },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /integration-tests/);
});

test('idempotent: skip when latest bot review is APPROVED', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 10,
        state: 'APPROVED',
        submitted_at: '2026-04-15T10:00:00Z',
        commit_id: 'deadbeef', // approved the current head → idempotent skip
        user: { login: 'axeptio-bot' },
      },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /already approved/);
  assert.equal(calls.createReview.length, 0);
});

test('idempotency: stale APPROVED for an old commit does NOT block re-approval of the new head', async () => {
  // The bot approved a PRIOR commit; a new push has since moved the head to
  // 'deadbeef'. The stale approval must NOT short-circuit — under branch
  // protection the bot has to re-approve the new head SHA.
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 10,
        state: 'APPROVED',
        submitted_at: '2026-04-15T09:00:00Z',
        commit_id: 'oldsha0000', // approved an earlier commit, not the current head
        user: { login: 'axeptio-bot' },
      },
      {
        id: 11,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: cp,
      },
    ],
    reviewComments: { 11: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.createReview.length, 1);
});

test('idempotency: bot approval superseded by a later COMMENT review is NOT idempotent', async () => {
  // Historical approval exists but the latest bot review is a plain COMMENT,
  // so we should NOT short-circuit — we can approve again.
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 10,
        state: 'APPROVED',
        submitted_at: '2026-04-15T09:00:00Z',
        user: { login: 'axeptio-bot' },
      },
      {
        id: 11,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T09:30:00Z',
        user: { login: 'axeptio-bot' },
      },
      {
        id: 12,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: cp,
      },
    ],
    reviewComments: { 12: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved');
  assert.equal(calls.createReview.length, 1);
});

test('idempotency: DISMISSED bot approvals do not block a fresh approval', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 10,
        state: 'DISMISSED',
        submitted_at: '2026-04-15T09:00:00Z',
        user: { login: 'axeptio-bot' },
      },
      {
        id: 11,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: cp,
      },
    ],
    reviewComments: { 11: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved');
  assert.equal(calls.createReview.length, 1);
});

test('gate: reviewDecision=APPROVED skips before the REST review checks', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  // A clean Copilot review would normally approve — the GraphQL gate must
  // short-circuit first because the PR is already APPROVED overall.
  const { github, calls } = makeFakeGithub({
    reviewDecision: 'APPROVED',
    reviews: [
      { id: 7, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', user: cp },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /reviewDecision=APPROVED/);
  assert.equal(calls.graphql.length, 1);
  assert.equal(calls.createReview.length, 0);
});

test('gate: reviewDecision=REVIEW_REQUIRED does not gate; still approves when clean', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviewDecision: 'REVIEW_REQUIRED',
    reviews: [
      { id: 7, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', user: cp },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.graphql.length, 1);
  assert.equal(calls.createReview.length, 1);
});

test('gate: partial GraphQL response is handled by optional chaining (no gate, no crash)', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    graphqlImpl: () => ({}), // no repository field → reviewDecision resolves to undefined
    reviews: [
      { id: 7, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', user: cp },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.graphql.length, 1);
});

test('gate: GraphQL error falls through to REST checks (best-effort)', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const err = new Error('GraphQL: something went wrong');
  err.status = 502;
  const { github, calls } = makeFakeGithub({
    graphqlImpl: () => {
      throw err;
    },
    reviews: [
      { id: 7, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', user: cp },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.graphql.length, 1);
});

test('skip: no Copilot review yet', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({ reviews: [] });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no Copilot review/);
});

test('approve: copilot-clean (0 comments, COMMENTED state)', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved');
  assert.match(result.reason, /copilot-clean/);
  assert.equal(calls.createReview.length, 1);
  assert.equal(calls.createReview[0].event, 'APPROVE');
});

test('approve: copilot-clean with github-copilot[bot] identity', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 8,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: { login: 'github-copilot[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 8: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /copilot-clean/);
  assert.equal(calls.createReview.length, 1);
});

test('skip: latest Copilot review has comments', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 7: [{ id: 1, body: 'nit' }, { id: 2, body: 'nit2' }] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /2 comments/);
  assert.equal(calls.createReview.length, 0);
});

// Real production body shape, copied from axeptio/caas-styleguide#3502 review
// 4774139942: Copilot claims "no new comments" in the summary line while the
// actual finding sits in a collapsed block. listCommentsForReview returns 0 for
// these, so `reviewComments` is deliberately empty in the tests below.
function suppressedBody(count, summaryLine = 'generated no new comments') {
  return [
    '## Pull request overview',
    '',
    `Copilot reviewed 3 out of 3 changed files in this pull request and ${summaryLine}.`,
    '',
    '<details>',
    `<summary>Comments suppressed due to low confidence (${count})</summary>`,
    '',
    '**lib/thing.js:302**',
    '* this would throw a 500 on repeated query params',
    '</details>',
  ].join('\n');
}

// The 2026-08 body, transcribed from testbed-multi-org/strspc-pr-review-testbed
// PR#1 review 4999980534. GitHub renamed the collapsed block and dropped the
// "low confidence" framing; keep both shapes covered so a fix for one wording
// can't silently regress the other.
function suppressedBodyV2(count) {
  return [
    '## Pull request overview',
    '',
    `Copilot reviewed 1 out of 1 changed files in this pull request and generated ${count} comment.`,
    '',
    '<details>',
    `<summary>Suppressed comments (${count})</summary>`,
    '',
    `**Previously missed (${count})** — in code that hasn't changed since the last review.`,
    '',
    '**src/stats.js:47**',
    '* Interpolating `userId` directly into the path lets `/`, `?`, or `#` alter the request route.',
    '</details>',
  ].join('\n');
}

test('skip: 2026-08 "Suppressed comments" block blocks approval', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-08-22T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
        body: suppressedBodyV2(1),
      },
    ],
    // Empty, exactly as the real API behaves: listCommentsForReview does not
    // return suppressed findings, which is why the body scan exists.
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /1 suppressed comment/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: latest Copilot review suppressed low-confidence comments', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
        body: suppressedBody(1),
      },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /1 suppressed comment/);
  assert.equal(calls.createReview.length, 0);
});

// Real production body, SteerSpec/strspc-rules#83: a failed Copilot run still
// posts a COMMENTED review with no inline comments.
const ERRORED_BODY =
  'Copilot encountered an error and was unable to review this pull request. '
  + 'You can try again by re-requesting a review.';
const COPILOT = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };

test('skip: errored Copilot review on the head is not copilot-clean', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: ERRORED_BODY },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no Copilot review yet.*errored/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a CHANGES_REQUESTED review is not mistaken for an errored one', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 6, state: 'COMMENTED', submitted_at: '2026-10-29T09:00:00Z', user: COPILOT },
      { id: 7, state: 'CHANGES_REQUESTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: ERRORED_BODY },
    ],
    reviewComments: { 6: [], 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /requested changes/);
  assert.equal(calls.createReview.length, 0);
});

test('approve: a COMMENTED review that only quotes the no-review texts stays eligible', async () => {
  const core = makeCore();
  const quoted = [
    `> ${ERRORED_BODY}`,
    '',
    '> Copilot wasn\'t able to review any files in this pull request.',
    '',
    'This PR handles the "Copilot wasn\'t able to review any files in this pull request." body.',
  ].join('\n');
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-10-29T10:00:00Z',
        user: COPILOT,
        body: overviewBody({ extra: quoted }),
      },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /copilot-clean \(review 7/);
  assert.equal(calls.createReview.length, 1);
});

// Real production bodies of reviews in which Copilot reviewed nothing:
// SteerSpec/strspc-pr-review#87 (quota, three in a row) and
// SteerSpec/strspc-rules#87 (no reviewable files, under a green verdict).
const QUOTA_BODY = 'Copilot was unable to review this pull request because the user who requested the review '
  + 'has reached their quota limit.';
const NO_FILES_LINE = 'Copilot wasn\'t able to review any files in this pull request. Check if the **Files changed** in '
  + 'this pull request are included in [default exclusions](https://docs.github.com/en/copilot/reference/review-excluded-files).';
const NO_FILES_BODY = [
  '### 🟢 Approval recommended',
  '',
  'The review identifies no active issues, and the change is limited to correcting Markdown table delimiter spacing.',
  '',
  NO_FILES_LINE,
].join('\n');

test('skip: a quota-limited Copilot review is no review', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [{ id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: QUOTA_BODY }],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'no Copilot review yet (its last attempt hit the requester\'s quota; re-request a review)');
  assert.equal(calls.createReview.length, 0);
});

test('skip: an unknown "unable to review" reason stays the latest review and blocks', async () => {
  // Dropping it would let review 1, an older clean review of the same head, approve.
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-10-29T09:00:00Z', user: COPILOT },
      {
        id: 2, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT,
        body: 'Copilot was unable to review this pull request because of a reason not seen before.',
      },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.reason, 'latest Copilot review has no verdict overview');
  assert.equal(calls.createReview.length, 0);
});

test('a quota review that follows an errored one names the quota', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    reviews: [
      { id: 6, state: 'COMMENTED', submitted_at: '2026-10-29T09:00:00Z', user: COPILOT, body: ERRORED_BODY },
      { id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: QUOTA_BODY },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.match(result.reason, /its last attempt hit the requester's quota/);
});

test('an errored review that follows a quota one still says errored', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    reviews: [
      { id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T11:00:00Z', user: COPILOT, body: ERRORED_BODY },
      { id: 6, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: QUOTA_BODY },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.match(result.reason, /its last attempt errored/);
});

test('skip: a review of no files blocks, even under a clean verdict', async () => {
  for (const body of [NO_FILES_BODY, overviewBody({ extra: NO_FILES_LINE })]) {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      reviews: [{ id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body }],
    });
    const result = await decide({ github, context: makeContext(), core });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'latest Copilot review says it could not review any files');
    assert.equal(calls.createReview.length, 0);
  }
});

test('skip: a later no-files review of the head never falls back to an earlier clean one', async () => {
  // The no-files line can be matched anywhere in the body, so such a review is
  // kept as the latest rather than dropped: dropping it would let review 1 approve.
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: overviewBody() },
      {
        id: 2, state: 'COMMENTED', submitted_at: '2026-10-29T11:00:00Z', user: COPILOT,
        body: overviewBody({ verdict: '🟡 Changes recommended', issues: OPEN_ISSUES, extra: NO_FILES_LINE }),
      },
    ],
    reviewComments: { 1: [], 2: [{ id: 1 }] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
});

test('approve: a no-files review does not stop the rounds rule once enough real rounds exist', async () => {
  // APPROVE-005: the rounds rule approves whatever the latest review says, so
  // that no review can wedge a PR.
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-10-20T10:00:00Z', commit_id: 'c0ffee01', user: COPILOT },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-10-20T11:00:00Z', commit_id: 'c0ffee02', user: COPILOT },
      { id: 3, state: 'COMMENTED', submitted_at: '2026-10-20T12:00:00Z', commit_id: 'c0ffee03', user: COPILOT },
      { id: 4, state: 'COMMENTED', submitted_at: '2026-10-20T13:00:00Z', user: COPILOT, body: NO_FILES_BODY },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.reason, '3-rounds (3 Copilot reviews)');
  assert.equal(calls.createReview.length, 1);
});

test('skip: reviews that reviewed nothing do not count toward the rounds threshold', async () => {
  // #87's shape: two real rounds on older commits, then quota bodies, with a
  // no-files review in between.
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-10-20T10:00:00Z', commit_id: 'c0ffee01', user: COPILOT, body: overviewBody() },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-10-20T11:00:00Z', commit_id: 'c0ffee02', user: COPILOT, body: overviewBody() },
      { id: 3, state: 'COMMENTED', submitted_at: '2026-10-20T12:00:00Z', user: COPILOT, body: QUOTA_BODY },
      { id: 4, state: 'COMMENTED', submitted_at: '2026-10-20T13:00:00Z', user: COPILOT, body: NO_FILES_BODY },
      { id: 5, state: 'COMMENTED', submitted_at: '2026-10-20T14:00:00Z', user: COPILOT, body: QUOTA_BODY },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.doesNotMatch(result.reason, /rounds/);
  assert.equal(result.reason, 'latest Copilot review says it could not review any files');
  assert.equal(calls.createReview.length, 0);
});

test('a CHANGES_REQUESTED review that mentions no reviewable files still blocks', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [{ id: 7, state: 'CHANGES_REQUESTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: NO_FILES_BODY }],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.match(result.reason, /requested changes/);
  assert.equal(calls.createReview.length, 0);
});

// Copilot has posted only overview bodies since 2026-10 (852 sampled, none
// legacy). A body the gate cannot read as an overview cannot prove the review
// clean, whatever it says.
test('skip: a legacy "generated no new comments" body is not proof of a clean review', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [{
      id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT,
      body: 'Copilot reviewed 3 out of 3 changed files in this pull request and generated no new comments.',
    }],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /latest Copilot review has no verdict overview/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: an empty Copilot review body is not proof of a clean review', async () => {
  for (const body of ['', undefined, null, '   \n']) {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      reviews: [{ id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body }],
    });
    const result = await decide({ github, context: makeContext(), core });
    assert.equal(result.decision, 'skip', `body ${JSON.stringify(body)}`);
    assert.match(result.reason, /latest Copilot review has no verdict overview/);
    assert.equal(calls.createReview.length, 0);
  }
});

// -- copilot-error-retries ----------------------------------------------

function erroredOnHead(id, hour, commit = 'deadbeef') {
  return {
    id, state: 'COMMENTED', submitted_at: `2026-10-29T${hour}:00:00Z`, commit_id: commit, user: COPILOT, body: ERRORED_BODY,
  };
}

// The shape GraphQL gave for a pending Copilot request on #179 (2026-11-05).
const PENDING_COPILOT = { __typename: 'Bot', login: 'copilot-pull-request-reviewer' };

// `pendingReviewers` are GraphQL requestedReviewer nodes. The REST list is set
// to the same logins, as a REST check would read them, so a test also proves
// the REST list is not what decides.
async function runWithRetries(retries, reviews, requestImpl, pendingReviewers = [], { restReviewers, graphqlError, graphqlData } = {}) {
  const prev = process.env.AUTO_APPROVE_COPILOT_ERROR_RETRIES;
  if (retries === undefined) delete process.env.AUTO_APPROVE_COPILOT_ERROR_RETRIES;
  else process.env.AUTO_APPROVE_COPILOT_ERROR_RETRIES = retries;
  try {
    const core = makeCore();
    const warnings = [];
    core.warning = (m) => warnings.push(m);
    const { github, calls } = makeFakeGithub({ reviews, reviewComments: {} });
    const requested = [];
    const originalGet = github.rest.pulls.get;
    github.rest.pulls.get = async (a) => {
      const out = await originalGet(a);
      return { ...out, data: { ...out.data, requested_reviewers: restReviewers || [] } };
    };
    const originalGraphql = github.graphql;
    github.graphql = async (query, vars) => {
      if (!/reviewRequests/.test(query)) return originalGraphql(query, vars);
      if (graphqlError) throw graphqlError;
      if (graphqlData !== undefined) return graphqlData;
      const nodes = pendingReviewers.map((requestedReviewer) => ({ requestedReviewer }));
      return { repository: { pullRequest: { reviewRequests: { nodes } } } };
    };
    github.rest.pulls.requestReviewers = async (a) => {
      if (requestImpl) return requestImpl(a);
      requested.push(a);
      return { data: {} };
    };
    const result = await decide({ github, context: makeContext(), core });
    return { result, requested, warnings, calls };
  } finally {
    if (prev === undefined) delete process.env.AUTO_APPROVE_COPILOT_ERROR_RETRIES;
    else process.env.AUTO_APPROVE_COPILOT_ERROR_RETRIES = prev;
  }
}

test('retries off by default: errored review is not re-requested', async () => {
  const { result, requested } = await runWithRetries(undefined, [erroredOnHead(7, '10')]);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /errored; re-request a review\)/);
  assert.equal(requested.length, 0);
});

test('retries=2: first errored review on the head is re-requested', async () => {
  const { result, requested, calls } = await runWithRetries('2', [erroredOnHead(7, '10')]);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /re-requested, retry 1\/2/);
  assert.deepEqual(requested[0].reviewers, ['copilot-pull-request-reviewer[bot]']);
  assert.equal(requested[0].pull_number, 42);
  assert.equal(calls.createReview.length, 0);
});

test('retries=1: a second errored review on the head exhausts the budget', async () => {
  const { result, requested } = await runWithRetries('1', [erroredOnHead(7, '10'), erroredOnHead(8, '11')]);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /reviewed nothing 2 time\(s\) on this head; retries exhausted/);
  assert.equal(requested.length, 0);
});

test('retries: an errored review of an older commit neither spends nor triggers the budget', async () => {
  const { result, requested } = await runWithRetries('2', [erroredOnHead(7, '10', 'cafebabe')]);
  assert.equal(result.decision, 'skip');
  assert.equal(requested.length, 0);
});

test('retries: errored head attempt on top of a stale clean review is re-requested', async () => {
  const stale = { id: 6, state: 'COMMENTED', submitted_at: '2026-10-29T09:00:00Z', commit_id: 'cafebabe', user: COPILOT };
  const { result, requested } = await runWithRetries('2', [stale, erroredOnHead(7, '10')]);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /older commit.*errored \(re-requested, retry 1\/2\)/);
  assert.equal(requested.length, 1);
});

test('retries: a stale review with retries off keeps the plain waiting reason plus the errored hint', async () => {
  const stale = { id: 6, state: 'COMMENTED', submitted_at: '2026-10-29T09:00:00Z', commit_id: 'cafebabe', user: COPILOT };
  const { requested, result } = await runWithRetries(undefined, [stale, erroredOnHead(7, '10')]);
  assert.match(result.reason, /waiting for re-review; its attempt on this head errored \(re-request a review\)/);
  assert.equal(requested.length, 0);
});

test('retries: a Copilot request already pending is not requested again', async () => {
  const { result, requested } = await runWithRetries(
    '2', [erroredOnHead(7, '10')], undefined, [PENDING_COPILOT],
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /re-request already pending, retry 1\/2/);
  assert.equal(requested.length, 0);
});

test('retries: the pending request is read from GraphQL, which REST leaves out', async () => {
  // Live shape: REST requested_reviewers is empty while GraphQL holds the request.
  const { result, requested } = await runWithRetries(
    '2', [erroredOnHead(7, '10')], undefined, [PENDING_COPILOT], { restReviewers: [] },
  );
  assert.match(result.reason, /re-request already pending/);
  assert.equal(requested.length, 0);
});

test('retries: an unrelated bot with "copilot" in its login does not mask the retry', async () => {
  const { result, requested } = await runWithRetries(
    '2', [erroredOnHead(7, '10')], undefined, [{ __typename: 'Bot', login: 'copilot-helper' }],
  );
  assert.match(result.reason, /re-requested, retry 1\/2/);
  assert.equal(requested.length, 1);
});

test('retries: a user named like the Copilot bot does not mask the retry', async () => {
  const { result, requested } = await runWithRetries(
    '2', [erroredOnHead(7, '10')], undefined, [{ __typename: 'User', login: 'copilot-pull-request-reviewer' }],
  );
  assert.match(result.reason, /re-requested, retry 1\/2/);
  assert.equal(requested.length, 1);
});

test('retries: a failed pending-request lookup does not re-request', async () => {
  const { result, requested, warnings } = await runWithRetries(
    '2', [erroredOnHead(7, '10')], undefined, [],
    { graphqlError: Object.assign(new Error('Something went wrong'), { status: 502 }) },
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /automatic re-request failed/);
  assert.match(warnings.join('\n'), /could not re-request a Copilot review: 502/);
  assert.equal(requested.length, 0);
});

for (const [label, graphqlData] of [
  ['a null pullRequest', { repository: { pullRequest: null } }],
  ['a null repository', { repository: null }],
  ['no nodes list', { repository: { pullRequest: { reviewRequests: null } } }],
]) {
  test(`retries: an incomplete GraphQL response (${label}) does not re-request`, async () => {
    const { result, requested, warnings } = await runWithRetries(
      '2', [erroredOnHead(7, '10')], undefined, [], { graphqlData },
    );
    assert.match(result.reason, /automatic re-request failed/);
    assert.match(warnings.join('\n'), /review requests could not be read/);
    assert.equal(requested.length, 0);
  });
}

test('retries: a re-request failure only warns and still skips', async () => {
  const { result, warnings } = await runWithRetries('2', [erroredOnHead(7, '10')], async () => {
    throw Object.assign(new Error('Validation Failed'), { status: 422 });
  });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /automatic re-request failed/);
  assert.match(warnings.join('\n'), /could not re-request a Copilot review: 422/);
});

test('retries: a real review on the head means no re-request', async () => {
  const { result, requested } = await runWithRetries('2', [
    erroredOnHead(7, '10'),
    { id: 8, state: 'COMMENTED', submitted_at: '2026-10-29T10:05:00Z', commit_id: 'deadbeef', user: COPILOT },
  ]);
  assert.equal(requested.length, 0);
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('getErrorRetries: only a positive integer enables retries', () => {
  for (const [raw, want] of [[undefined, 0], ['', 0], ['0', 0], ['-1', 0], ['abc', 0], ['2', 2], [' 3 ', 3], ['2foo', 0], ['2.5', 0], ['1e3', 0]]) {
    assert.equal(decide.getErrorRetries({ AUTO_APPROVE_COPILOT_ERROR_RETRIES: raw }), want, String(raw));
  }
});

test('skip: errored reviews do not count toward the rounds threshold', async () => {
  const core = makeCore();
  const mk = (id, h) => ({
    id, state: 'COMMENTED', submitted_at: `2026-10-29T${h}:00:00Z`, commit_id: 'cafebabe', user: COPILOT, body: ERRORED_BODY,
  });
  const { github, calls } = makeFakeGithub({ reviews: [mk(1, '08'), mk(2, '09'), mk(3, '10')] });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
});

test('approve: a real clean review after an errored one is copilot-clean', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: ERRORED_BODY },
      { id: 8, state: 'COMMENTED', submitted_at: '2026-10-29T10:05:00Z', user: COPILOT },
    ],
    reviewComments: { 7: [], 8: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /copilot-clean \(review 8/);
  assert.equal(calls.createReview.length, 1);
});

test('skip: errored review after a stale clean review does not approve', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 6, state: 'COMMENTED', submitted_at: '2026-10-29T09:00:00Z', commit_id: 'cafebabe', user: COPILOT },
      { id: 7, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', user: COPILOT, body: ERRORED_BODY },
    ],
    reviewComments: { 6: [], 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /older commit/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: suppressed count is reported (plural)', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
        body: suppressedBody(2),
      },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /2 suppressed comment/);
  assert.equal(calls.createReview.length, 0);
});

test('approve: a clean overview without a suppressed block is copilot-clean', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
        body: overviewBody(),
      },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /copilot-clean/);
  assert.equal(calls.createReview.length, 1);
});

test('skip: latest Copilot review is for an older commit', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        commit_id: 'cafebabe', // makeContext() head.sha is 'deadbeef'
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /older commit \(cafebabe\)/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: latest Copilot review has no commit_id (cannot prove freshness)', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        commit_id: undefined, // present-but-empty: opts out of the helper's fresh default
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  // Distinct from the stale-SHA wording: no SHA is reported, because there is none.
  assert.match(result.reason, /has no commit_id/);
  assert.doesNotMatch(result.reason, /older commit/);
  assert.equal(calls.createReview.length, 0);
});

test('approve: Copilot review matching the head SHA is fresh', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        commit_id: 'deadbeef',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
    reviewComments: { 7: [] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /copilot-clean/);
  assert.equal(calls.createReview.length, 1);
});

// Mirrors the CHANGES_REQUESTED and suppressed-comments scoping: the rounds
// threshold is the one path that must never be able to deadlock a PR.
test('3-rounds rule still approves on a stale Copilot review', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', commit_id: 'cafebabe', user: cp },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', commit_id: 'cafebabe', user: cp },
      { id: 3, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', commit_id: 'cafebabe', user: cp },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /3-rounds \(3 Copilot reviews\)/);
  assert.equal(calls.createReview.length, 1);
});

test('skip: latest Copilot review requested changes', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'CHANGES_REQUESTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /requested changes/);
});

test('approve: 3 rounds of Copilot reviews (even with comments)', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', user: cp },
      { id: 3, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', user: cp },
    ],
    // No listCommentsForReview needed — 3-rounds bypasses the latest-clean check
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved');
  assert.match(result.reason, /3-rounds \(3 Copilot reviews\)/);
  assert.equal(calls.createReview.length, 1);
});

test('approve: custom rounds_threshold of 2 approves after 2 reviews', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const original = process.env.AUTO_APPROVE_ROUNDS_THRESHOLD;
  process.env.AUTO_APPROVE_ROUNDS_THRESHOLD = '2';
  try {
    const { github, calls } = makeFakeGithub({
      reviews: [
        { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp },
        { id: 2, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', user: cp },
      ],
    });
    const result = await decide({ github, context: makeContext(), core });
    assert.equal(result.decision, 'approved');
    assert.match(result.reason, /2-rounds \(2 Copilot reviews\)/);
    assert.equal(calls.createReview.length, 1);
  } finally {
    process.env.AUTO_APPROVE_ROUNDS_THRESHOLD = original;
  }
});

test('skip: 2 reviews with threshold=3 does not trigger 3-rounds rule', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', user: cp },
    ],
    reviewComments: { 2: [{ id: 1, body: 'nit' }] },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /1 comments/);
  assert.equal(calls.createReview.length, 0);
});

test('DISMISSED copilot reviews do not count toward rounds', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'DISMISSED', submitted_at: '2026-04-15T08:00:00Z', user: cp },
      { id: 2, state: 'DISMISSED', submitted_at: '2026-04-15T09:00:00Z', user: cp },
      {
        id: 3,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: cp,
      },
    ],
    reviewComments: { 3: [{ id: 1, body: 'nit' }] }, // latest has a comment → skip
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /1 comments/);
});

test('createReview failure becomes a clean skip', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const err = new Error('Resource not accessible by integration');
  err.status = 403;
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 7, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', user: cp },
    ],
    reviewComments: { 7: [] },
    createReviewImpl: () => {
      throw err;
    },
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /approval API call failed: 403/);
  assert.equal(calls.createReview.length, 1);
});

test('PENDING copilot reviews are excluded from the count', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      // PENDING = draft review, has no submitted_at — must not count
      { id: 1, state: 'PENDING', submitted_at: null, user: cp },
      { id: 2, state: 'PENDING', submitted_at: null, user: cp },
      { id: 3, state: 'PENDING', submitted_at: null, user: cp },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no Copilot review yet/);
  assert.equal(calls.createReview.length, 0);
});

test('3-rounds rule does NOT approve when latest review is CHANGES_REQUESTED', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', user: cp },
      {
        id: 3,
        state: 'CHANGES_REQUESTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: cp,
      },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /requested changes/);
  assert.equal(calls.createReview.length, 0);
});

// The suppressed-comments gate lives on the copilot-clean path only. The
// rounds threshold stays an unconditional escape hatch — gating it too would
// leave a PR whose suppressed block never clears permanently unapprovable.
test('3-rounds rule still approves despite a suppressed-comments block', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', user: cp },
      {
        id: 3,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: cp,
        body: suppressedBody(1),
      },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /3-rounds \(3 Copilot reviews\)/);
  assert.equal(calls.createReview.length, 1);
});

// Shape of the review bodies Copilot posts since 2026-10, trimmed from real
// reviews: SteerSpec/strspc-pr-review#127 and #128, SteerSpec/strspc-manager#177.
const NO_OPEN_ISSUES = '**No open issues** 🎉';
const OPEN_ISSUES = [
  '<details open>',
  '<summary><strong>1 open issue</strong></summary>',
  '',
  '- <picture><img alt="High severity"></picture> [Prevent approval before title checks finish](https://example.test/r1)',
  '</details>',
].join('\n');
const PREVIOUSLY_MISSED = [
  '<details>',
  '<summary><strong>1 previously missed issue</strong></summary>',
  '',
  'In code that hasn\'t changed since last review',
  '</details>',
].join('\n');
function overviewBody({ verdict = '🟢 Approval recommended', issues = NO_OPEN_ISSUES, extra = '' } = {}) {
  return [
    '<!-- ccr-overview-v2 -->',
    '',
    `### ${verdict}`,
    '',
    'The review summary sentence.',
    '',
    issues,
    '',
    extra,
    '',
    '<details>',
    '<summary><strong>What changed in this PR</strong></summary>',
    '',
    'This pull request changes things.',
    '</details>',
    '',
    '<sub>Review effort: Lite</sub>',
  ].join('\n');
}

// `cleanOn` sets copilot-clean-on for this run; leave it out for the default.
async function decideOnBody(body, cleanOn) {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    reviews: [
      {
        id: 7,
        state: 'COMMENTED',
        submitted_at: '2026-04-15T10:00:00Z',
        user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
        body,
      },
    ],
    reviewComments: { 7: [] },
  });
  const prev = process.env.AUTO_APPROVE_COPILOT_CLEAN_ON;
  if (cleanOn === undefined) delete process.env.AUTO_APPROVE_COPILOT_CLEAN_ON;
  else process.env.AUTO_APPROVE_COPILOT_CLEAN_ON = cleanOn;
  try {
    const result = await decide({ github, context: makeContext(), core });
    return { result, calls, core };
  } finally {
    if (prev === undefined) delete process.env.AUTO_APPROVE_COPILOT_CLEAN_ON;
    else process.env.AUTO_APPROVE_COPILOT_CLEAN_ON = prev;
  }
}

test('approve: overview review with an approval verdict and no open issues', async () => {
  const { result, calls } = await decideOnBody(overviewBody());
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /copilot-clean/);
  assert.equal(calls.createReview.length, 1);
});

test('skip: overview review still lists an open issue', async () => {
  // Real case, #127: a green verdict over a High issue left from an earlier
  // round. The inline-comment count is 0 because the review added no new thread.
  const { result, calls } = await decideOnBody(overviewBody({ issues: OPEN_ISSUES }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /1 open issue/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: overview review with a previously missed issue only in the body', async () => {
  const { result, calls } = await decideOnBody(overviewBody({ extra: PREVIOUSLY_MISSED }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /previously missed/);
  assert.equal(calls.createReview.length, 0);
});

const CLOSER_LOOK = '🔵 Needs a closer look';

test('skip: Needs a closer look with no open issues, by default', async () => {
  // A sample of 352 SteerSpec PRs found 70 such reviews, 25 of which named a
  // concrete defect or finding in the verdict sentence, e.g. .github#9: "Two hidden
  // findings ... were omitted from the published review". `No open issues` covers
  // published threads only, so passing this verdict has to be a repo's own choice.
  const { result, calls } = await decideOnBody(overviewBody({ verdict: CLOSER_LOOK }));
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, `latest Copilot review has verdict '${CLOSER_LOOK}'`);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a blank copilot-clean-on is the default, because an unset variable sends blank', async () => {
  const { result, calls, core } = await decideOnBody(overviewBody({ verdict: CLOSER_LOOK }), '');
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
  assert.deepEqual(core.warnings, []);
});

test('approve: copilot-clean-on=no-open-issues passes Needs a closer look and names it', async () => {
  // Real case, SteerSpec/strspc-CLI#177: nothing to fix, and the author cannot approve.
  const { result, calls } = await decideOnBody(overviewBody({ verdict: CLOSER_LOOK }), 'no-open-issues');
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(result.reason, "copilot-clean (review 7, verdict 'Needs a closer look', no open issues)");
  assert.equal(calls.createReview.length, 1);
  assert.match(calls.createReview[0].body, /verdict 'Needs a closer look', no open issues/);
});

test('skip: copilot-clean-on=verdict keeps Needs a closer look from approving', async () => {
  const { result, calls } = await decideOnBody(overviewBody({ verdict: CLOSER_LOOK }), 'verdict');
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, `latest Copilot review has verdict '${CLOSER_LOOK}'`);
  assert.equal(calls.createReview.length, 0);
});

test('approve: the default still passes an approval verdict', async () => {
  const { result } = await decideOnBody(overviewBody());
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(result.reason, "copilot-clean (review 7, verdict 'Approval recommended', no open issues)");
});

test('skip: an unrecognised copilot-clean-on takes the strict reading and warns', async () => {
  // A typo must not quietly opt in to the looser reading.
  const { result, calls, core } = await decideOnBody(overviewBody({ verdict: CLOSER_LOOK }), 'no-open-issue');
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
  assert.ok(
    core.warnings.some((w) => w.includes('copilot-clean-on') && w.includes('no-open-issue')),
    `expected a warning naming the value, got ${JSON.stringify(core.warnings)}`,
  );
});

test('getCopilotCleanOn: only an exact no-open-issues opts in', () => {
  for (const [raw, want] of [
    [undefined, 'verdict'],
    ['', 'verdict'],
    ['   ', 'verdict'],
    ['no-open-issues', 'no-open-issues'],
    [' No-Open-Issues ', 'no-open-issues'],
    ['verdict', 'verdict'],
    [' VERDICT ', 'verdict'],
    ['verdicts', 'verdict'],
    ['true', 'verdict'],
  ]) {
    assert.equal(decide.getCopilotCleanOn({ AUTO_APPROVE_COPILOT_CLEAN_ON: raw }), want, String(raw));
  }
});

test('skip: Changes recommended with no open issues, in both copilot-clean-on modes', async () => {
  for (const cleanOn of ['no-open-issues', 'verdict']) {
    const { result, calls } = await decideOnBody(overviewBody({ verdict: '🟡 Changes recommended' }), cleanOn);
    assert.equal(result.decision, 'skip', cleanOn);
    assert.match(result.reason, /Changes recommended/, cleanOn);
    assert.equal(calls.createReview.length, 0, cleanOn);
  }
});

test('skip: an unknown verdict with no open issues, in both copilot-clean-on modes', async () => {
  for (const cleanOn of ['no-open-issues', 'verdict']) {
    const { result, calls } = await decideOnBody(overviewBody({ verdict: '🟣 Something new' }), cleanOn);
    assert.equal(result.decision, 'skip', cleanOn);
    assert.match(result.reason, /Something new/, cleanOn);
    assert.equal(calls.createReview.length, 0, cleanOn);
  }
});

test('skip: Needs a closer look still lists an open issue', async () => {
  const { result, calls } = await decideOnBody(
    overviewBody({ verdict: CLOSER_LOOK, issues: OPEN_ISSUES }),
    'no-open-issues',
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /1 open issue/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: Needs a closer look that stops saying it has no open issues', async () => {
  const { result, calls } = await decideOnBody(
    overviewBody({ verdict: CLOSER_LOOK, issues: 'Nothing else to report.' }),
    'no-open-issues',
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no open issues/i);
  assert.equal(calls.createReview.length, 0);
});

test('skip: Needs a closer look with a previously missed issue', async () => {
  const { result, calls } = await decideOnBody(
    overviewBody({ verdict: CLOSER_LOOK, extra: PREVIOUSLY_MISSED }),
    'no-open-issues',
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /previously missed/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: Needs a closer look with a collapsed section this code has never seen', async () => {
  const section = ['<details>', '<summary>Why a human should look</summary>', '', 'Text.', '</details>'].join('\n');
  const { result, calls } = await decideOnBody(
    overviewBody({ verdict: CLOSER_LOOK, extra: section }),
    'no-open-issues',
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /has section 'Why a human should look'/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a verdict that only contains the closer-look wording', async () => {
  for (const verdict of ['Not Needs a closer look', 'Needs a closer look at the auth change']) {
    const { result, calls } = await decideOnBody(overviewBody({ verdict }), 'no-open-issues');
    assert.equal(result.decision, 'skip', verdict);
    assert.equal(calls.createReview.length, 0, verdict);
  }
});

test('skip: a review body with no overview is not proof of a clean review', async () => {
  const { result, calls } = await decideOnBody('## Pull request overview\n\nLooks fine.');
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'latest Copilot review has no verdict overview');
  assert.equal(calls.createReview.length, 0);
});

test('skip: overview review with a verdict this code has never seen', async () => {
  const { result, calls } = await decideOnBody(overviewBody({ verdict: '🟣 Something new' }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /Something new/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: overview review that stops saying it has no open issues', async () => {
  const { result, calls } = await decideOnBody(overviewBody({ issues: 'Nothing else to report.' }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no open issues/i);
  assert.equal(calls.createReview.length, 0);
});

// The failure that already shipped twice is a format change reading as clean, so
// a later marker version and a dropped marker must both still be recognised.
test('skip: a later overview marker version keeps the same rules', async () => {
  const body = overviewBody({ verdict: '🟡 Changes recommended' })
    .replace('ccr-overview-v2', 'ccr-overview-v3');
  const { result, calls } = await decideOnBody(body);
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
});

test('skip: a verdict heading with the marker removed keeps the same rules', async () => {
  const body = overviewBody({ verdict: '🟡 Changes recommended' })
    .replace('<!-- ccr-overview-v2 -->', '');
  const { result, calls } = await decideOnBody(body);
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
});

test('skip: an overview quoted in a code fence does not make a body an overview', async () => {
  const body = [
    '## Pull request overview',
    '',
    'Copilot reviewed 3 out of 3 changed files in this pull request and generated no new comments.',
    '',
    '```',
    overviewBody(),
    '```',
  ].join('\n');
  const { result } = await decideOnBody(body);
  assert.equal(result.reason, 'latest Copilot review has no verdict overview');
});

test('approve: a verdict quoted in a code fence is not the review verdict', async () => {
  const fenced = ['```', overviewBody({ verdict: '🟡 Changes recommended' }), '```'].join('\n');
  const { result } = await decideOnBody(overviewBody({ extra: fenced }));
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('approve: a resolved-issues section does not block an overview review', async () => {
  // Real case, #128's last round.
  const resolved = [
    '<details>',
    '<summary><strong>2 resolved since last review</strong></summary>',
    '',
    '- [Document both exceptions](https://example.test/r2)',
    '</details>',
  ].join('\n');
  const { result } = await decideOnBody(overviewBody({ extra: resolved }));
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('skip: overview review with a collapsed section this code has never seen', async () => {
  const section = [
    '<details>',
    '<summary><strong>2 deferred concerns</strong></summary>',
    '',
    'Something Copilot started reporting after this code was written.',
    '</details>',
  ].join('\n');
  const { result, calls } = await decideOnBody(overviewBody({ extra: section }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /2 deferred concerns/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a summary tag with attributes still counts as a section', async () => {
  const section = '<details>\n<summary class="x">1 previously missed issue</summary>\n</details>';
  const { result, calls } = await decideOnBody(overviewBody({ extra: section }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /previously missed/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a fence cannot hide an open issue inside an overview review', async () => {
  const fenced = ['```', OPEN_ISSUES, '```'].join('\n');
  const { result, calls } = await decideOnBody(overviewBody({ extra: fenced }));
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
});

test('skip: "No open issues" only counts before the collapsed sections', async () => {
  const quoted = ['<details>', '**No open issues**', '</details>'].join('\n');
  const { result, calls } = await decideOnBody(
    overviewBody({ issues: 'Nothing else to report.', extra: quoted }),
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no open issues/i);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a marker that is not a plain version keeps the same rules', async () => {
  // An unknown verdict, so the marker alone has to identify the overview.
  const body = overviewBody({ verdict: '🟣 Something new' })
    .replace('ccr-overview-v2', 'ccr-overview-v3-beta');
  const { result, calls } = await decideOnBody(body);
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
});

test('skip: text before the overview marker does not hide the overview', async () => {
  const body = `A new preamble.\n\n${overviewBody({ verdict: '🟣 Something new' })}`;
  const { result, calls } = await decideOnBody(body);
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
});

test('skip: a fenced approval verdict is not the review verdict', async () => {
  const fence = ['```', '### 🟢 Approval recommended', '```'].join('\n');
  const body = overviewBody({ verdict: '🟡 Changes recommended' })
    .replace('<!-- ccr-overview-v2 -->', `<!-- ccr-overview-v2 -->\n\n${fence}`);
  const { result, calls } = await decideOnBody(body);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /Changes recommended/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a fenced "No open issues" is not the statement', async () => {
  const fence = ['```', NO_OPEN_ISSUES, '```'].join('\n');
  const { result, calls } = await decideOnBody(overviewBody({ issues: fence }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no open issues/i);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a verdict that only ends in the approval wording', async () => {
  const { result, calls } = await decideOnBody(overviewBody({ verdict: 'Not Approval recommended' }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /Not Approval recommended/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: an unknown verdict with the marker removed', async () => {
  const body = overviewBody({ verdict: '🟣 Something new' })
    .replace('<!-- ccr-overview-v2 -->', '');
  const { result, calls } = await decideOnBody(body);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /Something new/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: a previously missed issue outside a collapsed section', async () => {
  const { result, calls } = await decideOnBody(
    overviewBody({ extra: '1 previously missed issue: a finding in plain text.' }),
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /previously missed/);
  assert.equal(calls.createReview.length, 0);
});

test('skip: the earlier "Previously missed (N)" wording in plain text', async () => {
  const { result, calls } = await decideOnBody(
    overviewBody({ extra: '**Previously missed (1)** — in code that hasn\'t changed since the last review.' }),
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /previously missed/);
  assert.equal(calls.createReview.length, 0);
});

test('approve: prose about previously missed issues is not a finding', async () => {
  // Real wording from the summary of a review of this gate's own PR.
  const { result } = await decideOnBody(
    overviewBody({ extra: 'Adds overview parsing for verdicts, open issues, and previously missed issues.' }),
  );
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('skip: a collapsed section with no summary is an unknown section', async () => {
  const section = ['<details>', 'Content with no label.', '</details>'].join('\n');
  const { result, calls } = await decideOnBody(overviewBody({ extra: section }));
  assert.equal(result.decision, 'skip');
  assert.equal(calls.createReview.length, 0);
});

// Same escape hatch as the suppressed block above.
// A Copilot review that lists high or critical findings, trimmed from the real
// review of SteerSpec/strspc-manager#373 (2026-11-22) that the rounds threshold
// approved over (#211): one open High issue, one previously missed High issue in
// a nested block, and two High issues resolved since the last review.
const pic = (sev) => `<picture><source media="(prefers-color-scheme: dark)" srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/${sev.toLowerCase()}-v2-dark.svg"><img src="https://github.githubassets.com/static/images/icons/copilot-code-review/${sev.toLowerCase()}-v2-light.png" alt="${sev} severity" width="62" height="18" align="texttop"></picture>`;
function severityBody({ open = ['High'], missed = ['High'], resolved = ['High', 'High'], verdict = '🟡 Changes recommended' } = {}) {
  const parts = ['<!-- ccr-overview-v2 -->', '', `### ${verdict}`, '', 'Gaps can misclassify malformed sub-realms.', ''];
  if (open.length) {
    parts.push('<details open>', `<summary><strong>${open.length} open issue${open.length > 1 ? 's' : ''}</strong></summary>`, '');
    open.forEach((sev, k) => parts.push(`- ${pic(sev)} [Open finding ${k}](https://example.test/o${k}) · New`));
    parts.push('</details>', '');
  } else {
    parts.push('**No open issues** 🎉', '');
  }
  if (missed.length) {
    parts.push('<details>', `<summary><strong>${missed.length} previously missed issue${missed.length > 1 ? 's' : ''}</strong></summary>`, '',
      'In code that hasn\'t changed since last review', '');
    missed.forEach((sev, k) => parts.push('<details>', `<summary>${pic(sev)} Missed finding ${k}</summary>`, '',
      '`src/internal/realmkind/realmkind.go:88`', '', 'Validate the child ID before propagating the kind.', '</details>'));
    parts.push('</details>', '');
  }
  if (resolved.length) {
    parts.push('<details>', `<summary><strong>${resolved.length} resolved since last review</strong></summary>`, '');
    resolved.forEach((sev, k) => parts.push(`- ${pic(sev)} [Resolved finding ${k}](https://example.test/r${k})`));
    parts.push('</details>', '');
  }
  parts.push('<sub>Review effort: Lite</sub>');
  return parts.join('\n');
}

async function decideRounds(latestBody, { latestCommit = 'deadbeef' } = {}) {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', user: cp },
      { id: 3, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', commit_id: latestCommit, user: cp, body: latestBody },
    ],
  });
  const result = await decide({ github, context: makeContext(), core });
  return { result, calls };
}

test('3-rounds rule still approves despite a low-severity open issue in an overview review', async () => {
  const { result, calls } = await decideRounds(severityBody({ open: ['Low'], missed: [], resolved: [] }));
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /3-rounds \(3 Copilot reviews\)/);
  assert.equal(calls.createReview.length, 1);
});

test('3-rounds rule still approves over medium findings and a suppressed low note (APPROVE-005)', async () => {
  const { result } = await decideRounds(severityBody({ open: ['Medium'], missed: ['Low'], resolved: [] }));
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('3-rounds rule refuses when the current head\'s review lists high findings (APPROVE-042, #211)', async () => {
  const { result, calls } = await decideRounds(severityBody());
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason,
    'rounds threshold reached, but the latest Copilot review of deadbeef lists 2 high or critical finding(s)');
  assert.equal(calls.createReview.length, 0);
});

test('3-rounds rule refuses on a previously missed high finding alone (APPROVE-042)', async () => {
  const { result } = await decideRounds(severityBody({ open: [], missed: ['High'], resolved: [] }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /lists 1 high or critical finding\(s\)$/);
});

test('3-rounds rule refuses on a critical open finding (APPROVE-042)', async () => {
  const { result } = await decideRounds(severityBody({ open: ['Critical', 'Low'], missed: [], resolved: [] }));
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /lists 1 high or critical finding\(s\)$/);
});

test('3-rounds rule ignores high findings that are only resolved since the last review', async () => {
  const { result } = await decideRounds(severityBody({ open: [], missed: [], resolved: ['High', 'Critical'] }));
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('3-rounds rule still approves over high findings in a review of an older commit (escape hatch, APPROVE-005)', async () => {
  const { result } = await decideRounds(severityBody(), { latestCommit: 'cafebabe' });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /3-rounds/);
});

test('3-rounds rule ignores a severity label quoted inside a fenced block', async () => {
  const body = severityBody({ open: ['Low'], missed: [], resolved: [] })
    .replace('[Open finding 0]', '[Open finding 0]\n\n```html\n<img alt="High severity">\n```\n');
  const { result } = await decideRounds(body);
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
});

test('countHighFindings counts open and previously missed, not resolved', () => {
  const { countHighFindings } = require('./decide');
  assert.equal(countHighFindings(severityBody()), 2);
  assert.equal(countHighFindings(severityBody({ open: ['High', 'Critical'], missed: [], resolved: [] })), 2);
  assert.equal(countHighFindings(severityBody({ open: [], missed: [], resolved: ['High'] })), 0);
  assert.equal(countHighFindings(''), 0);
  assert.equal(countHighFindings(null), 0);
});

// The bot approved the head on the rounds threshold while Copilot's latest
// review was of an older commit (#255 follow-up). Copilot then reviews the head
// itself: a fourth round, whose body decides whether the approval may stand.
// `reviewDecision` defaults to APPROVED, as the bot's approval makes it in a repo
// that requires reviews: that gate returns before the bot's own idempotency check.
async function decideAfterRoundsApproval(latestBody, {
  latestCommit = 'deadbeef', reviewDecision = 'APPROVED', approver = 'axeptio-bot',
  rounds = 4, dismissImpl,
} = {}) {
  const core = makeCore();
  const failures = [];
  core.setFailed = (m) => failures.push(m);
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const reviews = [];
  for (let i = 1; i < rounds; i += 1) {
    reviews.push({ id: i, state: 'COMMENTED', submitted_at: `2026-04-15T0${i}:00:00Z`, commit_id: 'cafebabe', user: cp });
  }
  reviews.push({
    id: 20, state: 'APPROVED', submitted_at: '2026-04-15T08:30:00Z', commit_id: 'deadbeef',
    user: { login: approver }, body: 'Auto-approved: 3-rounds (3 Copilot reviews).',
  });
  reviews.push({ id: 30, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', commit_id: latestCommit, user: cp, body: latestBody });
  const { github, calls } = makeFakeGithub({ reviews, reviewDecision });
  const dismissed = [];
  github.rest.pulls.dismissReview = dismissImpl || (async (a) => {
    dismissed.push(a);
    reviews.find((r) => r.id === a.review_id).state = 'DISMISSED';
    return { data: {} };
  });
  const result = await decide({ github, context: makeContext(), core });
  return { result, calls, dismissed, failures };
}

for (const reviewDecision of ['APPROVED', null]) {
  test(`a later review of the head listing high findings withdraws the bot's approval (APPROVE-043, reviewDecision=${reviewDecision})`, async () => {
    const { result, calls, dismissed } = await decideAfterRoundsApproval(severityBody(), { reviewDecision });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason,
      'rounds threshold reached, but the latest Copilot review of deadbeef lists 2 high or critical finding(s); approval withdrawn');
    assert.deepEqual(dismissed.map((d) => d.review_id), [20]);
    assert.equal(dismissed[0].message,
      'Withdrawn: the latest Copilot review of deadbeef lists 2 high or critical finding(s).');
    assert.equal(calls.createReview.length, 0);
  });
}

test('a high-finding withdrawal fails closed when the approval cannot be dismissed (APPROVE-014, APPROVE-043)', async () => {
  const { result, failures } = await decideAfterRoundsApproval(severityBody(), {
    dismissImpl: async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); },
  });
  assert.equal(result.decision, 'error');
  assert.match(result.reason, /could not withdraw the stale approval \(review 20\): 403 forbidden/);
  assert.equal(failures.length, 1);
});

// Every other state keeps the idempotency short-circuit: nothing is dismissed.
for (const [name, body, opts] of [
  ['high findings in a review of an older commit', () => severityBody(), { latestCommit: 'cafebabe', reviewDecision: null }],
  ['only medium and low findings on the head', () => severityBody({ open: ['Medium'], missed: ['Low'], resolved: [] }), { reviewDecision: null }],
  ['high findings only resolved since the last review', () => severityBody({ open: [], missed: [], resolved: ['High'] }), { reviewDecision: null }],
]) {
  test(`a bot approval of the head stands over ${name}`, async () => {
    const { result, dismissed } = await decideAfterRoundsApproval(body(), opts);
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'bot already approved head deadbeef');
    assert.equal(dismissed.length, 0);
  });
}

test('high findings below the rounds threshold do not withdraw a bot approval of the head', async () => {
  const { result, dismissed } = await decideAfterRoundsApproval(severityBody(), { rounds: 2, reviewDecision: null });
  assert.equal(result.reason, 'bot already approved head deadbeef');
  assert.equal(dismissed.length, 0);
});

test('high findings on the head leave a human approval alone', async () => {
  const { result, dismissed } = await decideAfterRoundsApproval(severityBody(), { approver: 'a-human', reviewDecision: 'APPROVED' });
  assert.equal(result.reason, 'PR already approved (reviewDecision=APPROVED)');
  assert.equal(dismissed.length, 0);
});

test('high findings on the head do not withdraw a copilot-optional approval', async () => {
  await withRoundsByType('chore:0', async () => {
    const core = makeCore();
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const { github } = makeFakeGithub({
      reviews: [
        { id: 20, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' }, body: 'Auto-approved. <!-- pr-auto-approve:threshold=0 -->' },
        { id: 30, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', user: cp, body: severityBody() },
      ],
      getPrImpl: getPrWithTitle('chore(deps): bump x'),
    });
    github.rest.pulls.dismissReview = async () => { throw new Error('must not dismiss'); };
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'chore(deps): bump x' } }),
    });
    assert.equal(result.reason, 'bot already approved head deadbeef');
  });
});

test('top-level try/catch: checks.listForRef throws → clean skip', async () => {
  const core = makeCore();
  const err = new Error('Bad credentials');
  err.status = 401;
  const { github } = makeFakeGithub();
  github.rest.checks.listForRef = async () => {
    throw err;
  };
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /evaluation failed: 401 Bad credentials/);
});

// Listing the reviews is the first thing a type that needs Copilot does, to
// find and withdraw an earlier relaxed approval. A failure THERE is an error,
// not a skip: a skip would leave an approval the run never found standing.
test('pulls.listReviews throwing before the stale-approval check is an error, not a skip', async () => {
  const core = makeCore();
  const failures = [];
  core.setFailed = (m) => failures.push(m);
  const err = new Error('rate limit exceeded');
  err.status = 403;
  const { github, calls } = makeFakeGithub();
  github.rest.pulls.listReviews = async () => {
    throw err;
  };
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'error');
  assert.equal(result.reason, "could not list the PR's reviews, so an earlier approval stamped with a relaxed rounds-by-type threshold cannot be found and withdrawn: 403 rate limit exceeded");
  assert.equal(failures.length, 1);
  assert.equal(calls.createReview.length, 0);
});

// Once the stale check is behind us (a type 0 PR runs none), the same failure
// is the ordinary "evaluation failed" skip: no approval can be hiding.
test('top-level try/catch: pulls.listReviews throws after the stale-approval check → clean skip', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({ getPrImpl: getPrWithTitle('docs: x') });
    github.rest.pulls.listReviews = async () => {
      throw Object.assign(new Error('rate limit exceeded'), { status: 403 });
    };
    const result = await decide({ github, context: makeContext({ prOverrides: { title: 'docs: x' } }), core });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /evaluation failed: 403 rate limit/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('test-login override: AUTO_APPROVE_COPILOT_TEST_LOGINS treats listed users as Copilot', async () => {
  const core = makeCore();
  const original = process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS;
  process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS = 'axeptio-bot, some-other-test-user';
  try {
    const { github, calls } = makeFakeGithub({
      reviews: [
        {
          id: 77,
          state: 'COMMENTED',
          submitted_at: '2026-04-16T10:00:00Z',
          user: { login: 'axeptio-bot', type: 'User' },
        },
      ],
      reviewComments: { 77: [] },
    });
    const result = await decide({ github, context: makeContext(), core });
    assert.equal(result.decision, 'approved');
    assert.match(result.reason, /copilot-clean/);
    assert.equal(calls.createReview.length, 1);
  } finally {
    if (original === undefined) delete process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS;
    else process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS = original;
  }
});

test('test-login override: unset env means default behavior (axeptio-bot review ignored)', async () => {
  const core = makeCore();
  // Make sure the env is unset for this test
  const original = process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS;
  delete process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS;
  try {
    const { github, calls } = makeFakeGithub({
      reviews: [
        {
          id: 77,
          state: 'COMMENTED',
          submitted_at: '2026-04-16T10:00:00Z',
          user: { login: 'axeptio-bot', type: 'User' },
        },
      ],
    });
    const result = await decide({ github, context: makeContext(), core });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /no Copilot review yet/);
    assert.equal(calls.createReview.length, 0);
  } finally {
    if (original !== undefined) process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS = original;
  }
});

test('parseTestLogins: honors value only inside the sandbox allowlist', () => {
  const env = { AUTO_APPROVE_COPILOT_TEST_LOGINS: 'axeptio-bot, some-test-user' };
  // Inside sandbox → parsed.
  assert.deepEqual(
    [...decide.parseTestLogins(env, { owner: 'axeptio', repo: 'test-only-repo' })],
    ['axeptio-bot', 'some-test-user'],
  );
  // Outside sandbox → ignored, empty set.
  assert.equal(
    decide.parseTestLogins(env, { owner: 'axeptio', repo: 'script-runner' }).size,
    0,
  );
  assert.equal(
    decide.parseTestLogins(env, { owner: 'malicious', repo: 'pwn' }).size,
    0,
  );
  // Empty input → empty set regardless of caller.
  assert.equal(
    decide.parseTestLogins({}, { owner: 'axeptio', repo: 'test-only-repo' }).size,
    0,
  );
});

test('parseTestLogins: malformed logins are dropped with a warning', () => {
  const warnings = [];
  const warn = (msg) => warnings.push(msg);
  const env = {
    AUTO_APPROVE_COPILOT_TEST_LOGINS: 'valid-user, foo bar, , $$$bad, ok[bot]',
  };
  const result = decide.parseTestLogins(
    env,
    { owner: 'axeptio', repo: 'test-only-repo' },
    warn,
  );
  assert.deepEqual([...result], ['valid-user', 'ok[bot]']);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /foo bar/);
  assert.match(warnings[1], /\$\$\$bad/);
});

test('test-login override is IGNORED outside the sandbox allowlist', async () => {
  // Simulates a malicious/misconfigured consumer setting test_copilot_logins
  // in a production repo. decide.js must not honor it.
  const core = makeCore();
  const original = process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS;
  process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS = 'axeptio-bot';
  try {
    const { github, calls } = makeFakeGithub({
      reviews: [
        {
          id: 77,
          state: 'COMMENTED',
          submitted_at: '2026-04-16T10:00:00Z',
          user: { login: 'axeptio-bot', type: 'User' },
        },
      ],
      reviewComments: { 77: [] },
    });
    // Production-like repo (not on allowlist)
    const ctx = makeContext({ owner: 'axeptio', repo: 'script-runner' });
    const result = await decide({ github, context: ctx, core });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /no Copilot review yet/);
    assert.equal(calls.createReview.length, 0);
  } finally {
    if (original === undefined) delete process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS;
    else process.env.AUTO_APPROVE_COPILOT_TEST_LOGINS = original;
  }
});

test('isCopilot helper: strict allowlist (no substring fallback)', () => {
  assert.equal(
    decide.isCopilot({ login: 'copilot-pull-request-reviewer[bot]' }),
    true,
  );
  // No regex fallback: a third-party bot with "copilot" in its login is
  // NOT treated as Copilot (could be spoofed). Must be on the allowlist.
  assert.equal(
    decide.isCopilot({ login: 'some-copilot-clone[bot]', type: 'Bot' }),
    false,
  );
  assert.equal(decide.isCopilot({ login: 'alice', type: 'User' }), false);
  assert.equal(decide.isCopilot(null), false);
});

test('makeIsCopilot: test logins extend the allowlist without replacing it', () => {
  const matches = decide.makeIsCopilot(new Set(['axeptio-bot']));
  assert.equal(matches({ login: 'axeptio-bot', type: 'User' }), true);
  // Real Copilot must still match when test logins are set.
  assert.equal(matches({ login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' }), true);
  assert.equal(matches({ login: 'alice', type: 'User' }), false);
  assert.equal(matches(null), false);
  // No test logins: the plain allowlist itself.
  assert.equal(decide.makeIsCopilot(new Set()), decide.isCopilot);
});

test('check runs past the first page are read: a failure on page 2 blocks approval', async () => {
  const core = makeCore();
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    ...DEFAULT_CHECK_RUNS[0], name: `ci-${i}`,
  }));
  const page2 = [{ ...DEFAULT_CHECK_RUNS[0], name: 'late-check', conclusion: 'failure' }];
  const { github, calls } = makeFakeGithub({
    reviews: [CLEAN_COPILOT_REVIEW],
    reviewComments: { 1: [] },
  });
  const pages = [];
  github.rest.checks.listForRef = async ({ page, per_page }) => {
    pages.push(page);
    assert.equal(per_page, 100);
    const runs = page === 1 ? page1 : page === 2 ? page2 : [];
    return { data: { total_count: page1.length + page2.length, check_runs: runs } };
  };
  const result = await decide({ github, context: makeContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /failing check: late-check \(failure\)/);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(calls.createReview.length, 0);
});

test('countSuppressedComments: parses the real Copilot markup', () => {
  // Exact strings observed in production (axeptio/caas-api#2280,
  // axeptio/caas-styleguide#3502/#3501/#3496/#3493).
  assert.equal(
    decide.countSuppressedComments(
      '<summary>Comments suppressed due to low confidence (1)</summary>',
    ),
    1,
  );
  assert.equal(
    decide.countSuppressedComments(
      '<summary>Comments suppressed due to low confidence (2)</summary>',
    ),
    2,
  );
  // 2026-08 wording, observed live on testbed-multi-org/strspc-pr-review-testbed
  // PR#1 review 4999980534. GitHub replaced the phrase outright — the old
  // wording no longer appears at all, so matching only it reads every real
  // suppressed block as zero and auto-approves the PR.
  assert.equal(
    decide.countSuppressedComments('<summary>Suppressed comments (1)</summary>'),
    1,
  );
  assert.equal(
    decide.countSuppressedComments('<summary>Suppressed comments (4)</summary>'),
    4,
  );
  // The 2026-08 block subtitles the findings by *why* they were withheld, and
  // "previously missed" is not low confidence. The gate exists to catch
  // findings that listCommentsForReview hides, whatever the stated reason, so
  // this must still count.
  assert.equal(
    decide.countSuppressedComments(
      [
        '<details>',
        '<summary>Suppressed comments (1)</summary>',
        '',
        "**Previously missed (1)** — in code that hasn't changed since the last review.",
        '',
        '**src/stats.js:47**',
        '* interpolating userId into the path lets callers alter the route',
        '</details>',
      ].join('\n'),
    ),
    1,
  );
  // Wording drift tolerance: singular noun, odd casing, and a heading that
  // stops printing the count. These are summary headings, not bare phrases —
  // the bare phrase is deliberately not enough on its own (see below).
  assert.equal(
    decide.countSuppressedComments('<summary>Comment suppressed due to low confidence</summary>'),
    1,
  );
  assert.equal(
    decide.countSuppressedComments('<summary>SUPPRESSED COMMENTS (5)</summary>'),
    5,
  );
  assert.equal(decide.countSuppressedComments('<summary>Suppressed comment</summary>'), 1);
  // Second pass: a counted heading outside <summary>, so the gate survives
  // GitHub dropping <details>/<summary> rather than going silent.
  assert.equal(decide.countSuppressedComments('COMMENTS SUPPRESSED DUE TO LOW CONFIDENCE (3)'), 3);
  assert.equal(decide.countSuppressedComments('**Suppressed comments (2)**'), 2);
  assert.equal(decide.countSuppressedComments('### Suppressed comments (4)'), 4);

  // Ordinary prose must NOT count. Review bodies discuss their own diffs, so in
  // this repo especially the words show up as text. Counting those blocks a PR
  // that has no hidden findings at all.
  assert.equal(decide.countSuppressedComments('No suppressed comments were found'), 0);
  assert.equal(decide.countSuppressedComments('Copilot found no suppressed comments'), 0);
  assert.equal(decide.countSuppressedComments('a test for suppressed comment handling'), 0);
  // Counted prose mid-sentence: a count alone is not enough, the phrase has to
  // lead a line the way a heading does.
  assert.equal(decide.countSuppressedComments('No suppressed comments (3) were found'), 0);
  assert.equal(
    decide.countSuppressedComments('We assert Suppressed comments (5) is detected'),
    0,
  );
  // ...and it has to END the line too. A count on its own does not separate a
  // heading from a sentence that merely opens with the phrase.
  assert.equal(
    decide.countSuppressedComments('Suppressed comments (5) are documented below'),
    0,
  );

  // Fail-safe on the count itself: a block whose count is not a number is still
  // a block. Requiring digits would read it as no block at all — silence, which
  // is the failure direction that auto-approves hidden findings.
  assert.equal(decide.countSuppressedComments('<summary>Suppressed comments (N)</summary>'), 1);
  assert.equal(
    decide.countSuppressedComments('<summary>Suppressed comments (many)</summary>'),
    1,
  );
  assert.equal(decide.countSuppressedComments('**Suppressed comments (N)**'), 1);
  // ...and a heading stripped of BOTH its <details> wrapper and its count still
  // registers. The line anchors, not the count, are what exclude prose.
  assert.equal(decide.countSuppressedComments('**Suppressed comments**'), 1);
  assert.equal(
    decide.countSuppressedComments('Comments suppressed due to low confidence'),
    1,
  );

  // Fenced code is stripped before matching: Copilot quotes the offending lines
  // back, so a PR touching this very file must not trip its own gate.
  assert.equal(
    decide.countSuppressedComments(
      ['Here is the snippet under discussion:', '```', '<summary>Suppressed comments (9)</summary>', '```'].join('\n'),
    ),
    0,
  );
  // ...but a real block alongside a quoted one still counts, and reports the
  // REAL count rather than the quoted one.
  assert.equal(
    decide.countSuppressedComments(
      [
        '<details>',
        '<summary>Suppressed comments (1)</summary>',
        '',
        '```',
        '<summary>Suppressed comments (9)</summary>',
        '```',
        '</details>',
      ].join('\n'),
    ),
    1,
  );
  // Clean bodies and missing bodies must read as zero.
  assert.equal(
    decide.countSuppressedComments(
      'Copilot reviewed 3 out of 3 changed files and generated no new comments.',
    ),
    0,
  );
  assert.equal(decide.countSuppressedComments(''), 0);
  assert.equal(decide.countSuppressedComments(null), 0);
  assert.equal(decide.countSuppressedComments(undefined), 0);
});

test('getBaseBranches: comma-separated value parses to a trimmed Set', () => {
  assert.deepEqual(
    [...decide.getBaseBranches({ AUTO_APPROVE_BASE_BRANCH: 'develop, staging ,main' })],
    ['develop', 'staging', 'main'],
  );
});

test('getBaseBranches: single value parses to a one-element Set', () => {
  assert.deepEqual(
    [...decide.getBaseBranches({ AUTO_APPROVE_BASE_BRANCH: 'main' })],
    ['main'],
  );
});

test('getBaseBranches: whitespace-only / empty / unset falls back to {main}', () => {
  assert.deepEqual([...decide.getBaseBranches({ AUTO_APPROVE_BASE_BRANCH: '   ' })], ['main']);
  assert.deepEqual([...decide.getBaseBranches({ AUTO_APPROVE_BASE_BRANCH: '' })], ['main']);
  assert.deepEqual([...decide.getBaseBranches({ AUTO_APPROVE_BASE_BRANCH: ' , , ' })], ['main']);
  assert.deepEqual([...decide.getBaseBranches({})], ['main']);
});

// -- check_run event tests ---------------------------------------------------

// Returns a context shaped like a check_run:completed event (no pull_request).
function makeCheckRunContext({ prNumber = 42, checkRunName = 'ci' } = {}) {
  return {
    runId: 111,
    repo: { owner: 'axeptio', repo: 'test-only-repo' },
    payload: {
      check_run: {
        name: checkRunName,
        pull_requests: prNumber != null ? [{ number: prNumber }] : [],
      },
    },
  };
}

test('check_run event: extracts PR and approves on 3-rounds', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const threeReviews = [
    { id: 1, state: 'COMMENTED', submitted_at: '2026-04-20T07:35:00Z', user: cp },
    { id: 2, state: 'COMMENTED', submitted_at: '2026-04-20T07:49:00Z', user: cp },
    { id: 3, state: 'COMMENTED', submitted_at: '2026-04-20T08:05:00Z', user: cp },
  ];
  const { github, calls } = makeFakeGithub({ reviews: threeReviews });
  const result = await decide({ github, context: makeCheckRunContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /3-rounds/);
  assert.equal(calls.createReview.length, 1);
});

test('check_run event: outputs pr_url/pr_number/pr_author for the caller Slack fallback', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github } = makeFakeGithub({
    reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-20T08:00:00Z', user: cp }],
    reviewComments: { 1: [] },
  });
  const result = await decide({ github, context: makeCheckRunContext({ prNumber: 77 }), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(core.outputs.pr_url, 'https://github.com/axeptio/test-only-repo/pull/77');
  assert.equal(core.outputs.pr_number, '77');
  assert.equal(core.outputs.pr_author, 'someone');
  // The default fixture sets no title, so it must fall back to an empty
  // string rather than 'undefined' leaking into a Slack message.
  assert.equal(core.outputs.pr_title, '');
});

test('no pull_request in event: pr_* outputs stay empty (no PR was ever resolved)', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const result = await decide({
    github,
    context: { runId: 1, repo: { owner: 'axeptio', repo: 'test-only-repo' }, payload: {} },
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.equal(core.outputs.pr_url, '');
  assert.equal(core.outputs.pr_number, '');
  assert.equal(core.outputs.pr_author, '');
});

test('check_run event: no associated PRs → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const result = await decide({
    github,
    context: makeCheckRunContext({ prNumber: null }),
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no associated PRs/);
});

test('check_run event: invalid PR number → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const ctx = {
    runId: 111,
    repo: { owner: 'axeptio', repo: 'test-only-repo' },
    payload: { check_run: { name: 'ci', pull_requests: [{ number: 'bad' }] } },
  };
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /missing valid number/);
});

test('check_run event: PR targets non-develop branch → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    getPrImpl: (pull_number) => ({
      data: {
        number: pull_number,
        draft: false,
        user: { login: 'someone' },
        head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
        base: { ref: 'main' },
        html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
      },
    }),
  });
  const result = await decide({ github, context: makeCheckRunContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /not in \[/);
});

test('check_run event: draft PR → skip with check_run: PR is draft', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    getPrImpl: (pull_number) => ({
      data: {
        number: pull_number,
        draft: true,
        user: { login: 'someone' },
        head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
        base: { ref: 'develop' },
        html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
      },
    }),
  });
  const result = await decide({ github, context: makeCheckRunContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /PR is draft/);
});

test('check_run event: PR base in the configured multi-branch set is eligible', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const original = process.env.AUTO_APPROVE_BASE_BRANCH;
  process.env.AUTO_APPROVE_BASE_BRANCH = 'develop,staging';
  try {
    const { github, calls } = makeFakeGithub({
      getPrImpl: (pull_number) => ({
        data: {
          number: pull_number,
          draft: false,
          user: { login: 'someone' },
          head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
          base: { ref: 'staging' }, // in the set → eligible
          html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
        },
      }),
      reviews: [
        { id: 1, state: 'COMMENTED', submitted_at: '2026-04-20T08:00:00Z', user: cp },
      ],
      reviewComments: { 1: [] },
    });
    const result = await decide({ github, context: makeCheckRunContext(), core });
    assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
    assert.equal(calls.createReview.length, 1);
  } finally {
    if (original == null) delete process.env.AUTO_APPROVE_BASE_BRANCH;
    else process.env.AUTO_APPROVE_BASE_BRANCH = original;
  }
});

test('check_run event: PR base outside the configured multi-branch set → skip', async () => {
  const core = makeCore();
  const original = process.env.AUTO_APPROVE_BASE_BRANCH;
  process.env.AUTO_APPROVE_BASE_BRANCH = 'develop,staging';
  try {
    const { github } = makeFakeGithub({
      getPrImpl: (pull_number) => ({
        data: {
          number: pull_number,
          draft: false,
          user: { login: 'someone' },
          head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
          base: { ref: 'main' }, // not in {develop, staging}
          html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
        },
      }),
    });
    const result = await decide({ github, context: makeCheckRunContext(), core });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /not in \[/);
  } finally {
    if (original == null) delete process.env.AUTO_APPROVE_BASE_BRANCH;
    else process.env.AUTO_APPROVE_BASE_BRANCH = original;
  }
});

// -- base-branch gate on payload events ---------------------------------------
// The template has no `branches:` filter (the set comes from a variable, which
// `on:` cannot read) and its job `if:` is only a substring pre-filter, so the
// action must enforce the exact set for pull_request_target/pull_request_review.

test('pull_request_target: PR base outside base-branch → skip, no approval', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({});
  const result = await decide({
    github,
    context: makeContext({ prOverrides: { base: { ref: 'main' } } }), // env: develop
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, "PR base ref 'main' not in [develop]");
  assert.equal(calls.createReview.length, 0);
});

test('pull_request_target: substring of a configured branch is not a match', async () => {
  // The caller's if: uses contains(), so 'dev' gets through it for 'develop'.
  const core = makeCore();
  const { github } = makeFakeGithub({});
  const result = await decide({
    github,
    context: makeContext({ prOverrides: { base: { ref: 'dev' } } }),
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, "PR base ref 'dev' not in [develop]");
});

test('pull_request_target: PR without a base → skip rather than approve', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({});
  const result = await decide({
    github,
    context: makeContext({ prOverrides: { base: undefined } }),
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, "PR base ref '' not in [develop]");
});

test('pull_request_target: base in a spaced multi-branch set is eligible', async () => {
  const core = makeCore();
  const original = process.env.AUTO_APPROVE_BASE_BRANCH;
  process.env.AUTO_APPROVE_BASE_BRANCH = 'develop, staging';
  try {
    const { github, calls } = makeFakeGithub({
      // The action re-reads the PR mid-evaluation; it must still target staging.
      getPrImpl: (pull_number) => ({
        data: {
          number: pull_number,
          draft: false,
          user: { login: 'someone' },
          head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
          base: { ref: 'staging' },
          html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
        },
      }),
      reviews: [
        {
          id: 7,
          state: 'COMMENTED',
          submitted_at: '2026-04-15T10:00:00Z',
          user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
        },
      ],
      reviewComments: { 7: [] },
    });
    const result = await decide({
      github,
      context: makeContext({ prOverrides: { base: { ref: 'staging' } } }),
      core,
    });
    assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
    assert.equal(calls.createReview.length, 1);
  } finally {
    if (original == null) delete process.env.AUTO_APPROVE_BASE_BRANCH;
    else process.env.AUTO_APPROVE_BASE_BRANCH = original;
  }
});

// -- workflow_run event tests -------------------------------------------------

// Returns a context shaped like a workflow_run:completed event (no pull_request).
function makeWorkflowRunContext({
  prNumber = 42,
  conclusion = 'success',
  headRepoFullName = 'axeptio/test-only-repo',
} = {}) {
  return {
    runId: 111,
    repo: { owner: 'axeptio', repo: 'test-only-repo' },
    payload: {
      workflow_run: {
        conclusion,
        pull_requests: prNumber != null ? [{ number: prNumber }] : [],
        head_repository: headRepoFullName != null ? { full_name: headRepoFullName } : null,
      },
    },
  };
}

test('workflow_run event: extracts PR and approves on 3-rounds', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const threeReviews = [
    { id: 1, state: 'COMMENTED', submitted_at: '2026-04-20T07:35:00Z', user: cp },
    { id: 2, state: 'COMMENTED', submitted_at: '2026-04-20T07:49:00Z', user: cp },
    { id: 3, state: 'COMMENTED', submitted_at: '2026-04-20T08:05:00Z', user: cp },
  ];
  const { github, calls } = makeFakeGithub({ reviews: threeReviews });
  const result = await decide({ github, context: makeWorkflowRunContext(), core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.match(result.reason, /3-rounds/);
  assert.equal(calls.createReview.length, 1);
});

test('workflow_run event: skipped conclusion → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const result = await decide({
    github,
    context: makeWorkflowRunContext({ conclusion: 'skipped' }),
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /conclusion is skipped/);
});

// The retitle case end to end: the title check fails on a head the bot already
// approved, and its failed workflow run is what re-enters the action.
test('workflow_run event: a failed run withdraws the bot approval of the head', async () => {
  const core = makeCore();
  const reviews = [botApprovalOf(51)];
  const { github, calls } = makeFakeGithub({ checkRuns: FAILING_COMMITS, reviews });
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => {
    dismissed.push(a);
    reviews[0].state = 'DISMISSED';
    return { data: {} };
  };
  const result = await decide({
    github,
    context: makeWorkflowRunContext({ conclusion: 'failure' }),
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^failing check: commits \(failure\)/);
  assert.deepEqual(dismissed.map((d) => d.review_id), [51]);
  assert.equal(calls.createReview.length, 0);
});

test('workflow_run event: a failed run on a green head does not approve on its own', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub();
  const result = await decide({
    github,
    context: makeWorkflowRunContext({ conclusion: 'failure' }),
    core,
  });
  // The check gate reads the head: green CI and no Copilot review → the usual skip.
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no Copilot review yet/);
  assert.equal(calls.createReview.length, 0);
});

test('workflow_run event: no associated PRs → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const result = await decide({
    github,
    context: makeWorkflowRunContext({ prNumber: null }),
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /no associated PRs/);
});

test('workflow_run event: invalid PR number → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const ctx = {
    runId: 111,
    repo: { owner: 'axeptio', repo: 'test-only-repo' },
    payload: {
      workflow_run: {
        conclusion: 'success',
        pull_requests: [{ number: 'bad' }],
        head_repository: { full_name: 'axeptio/test-only-repo' },
      },
    },
  };
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /missing valid number/);
});

test('workflow_run event: head repo mismatch → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const result = await decide({
    github,
    context: makeWorkflowRunContext({ headRepoFullName: 'someone-else/fork' }),
    core,
  });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /head repo does not match/);
});

test('workflow_run event: PR targets ineligible base branch → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    getPrImpl: (pull_number) => ({
      data: {
        number: pull_number,
        draft: false,
        user: { login: 'someone' },
        head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
        base: { ref: 'main' },
        html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
      },
    }),
  });
  const result = await decide({ github, context: makeWorkflowRunContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /not in \[/);
});

test('workflow_run event: fetched PR head repo mismatch (fork) → skip', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    getPrImpl: (pull_number) => ({
      data: {
        number: pull_number,
        draft: false,
        user: { login: 'someone' },
        head: { sha: 'deadbeef', repo: { full_name: 'someone-else/fork' } },
        base: { ref: 'develop' },
        html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
      },
    }),
  });
  const result = await decide({ github, context: makeWorkflowRunContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /PR head repo does not match/);
});

test('workflow_run event: draft PR → skip with workflow_run: PR is draft', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    getPrImpl: (pull_number) => ({
      data: {
        number: pull_number,
        draft: true,
        user: { login: 'someone' },
        head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
        base: { ref: 'develop' },
        html_url: `https://github.com/axeptio/test-only-repo/pull/${pull_number}`,
      },
    }),
  });
  const result = await decide({ github, context: makeWorkflowRunContext(), core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /PR is draft/);
});

// -- Waiting for Copilot's review check -----------------------------------
//
// Copilot cannot re-trigger the workflow (its check run is GITHUB_TOKEN-created,
// and runs it triggers are held at action_required), so when its check is
// outstanding the only way to reach a decision is to wait here — through every
// other pending check too, since CI's own re-trigger can be lost (#198).

const CI_OK = {
  name: 'ci',
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-04-15T10:00:00Z',
  app: { id: 1 },
};
const copilotCheck = (status, conclusion = null) => ({
  name: 'copilot-pull-request-reviewer',
  status,
  conclusion,
  started_at: '2026-04-15T10:01:00Z',
  app: { id: 15368 },
});
const CLEAN_COPILOT_REVIEW = {
  id: 1,
  state: 'COMMENTED',
  submitted_at: '2026-04-16T10:00:00Z',
  commit_id: 'deadbeef',
  user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
};

// Returns a github fake whose listForRef walks `sequence`, holding on the last
// entry, plus a counter so tests can assert whether polling happened at all.
function makePollingGithub(sequence, opts = {}) {
  const { reviewSequence, ...rest } = opts;
  const { github, calls } = makeFakeGithub(rest);
  const state = { calls: 0, reviewCalls: 0 };
  github.rest.checks.listForRef = async () => {
    const runs = sequence[Math.min(state.calls, sequence.length - 1)];
    state.calls++;
    return { data: { total_count: runs.length, check_runs: runs } };
  };
  if (reviewSequence) {
    github.rest.pulls.listReviews = async () => {
      const rs = reviewSequence[Math.min(state.reviewCalls, reviewSequence.length - 1)];
      state.reviewCalls++;
      return { data: rs.map((r) => withReviewDefaults(r)) };
    };
  }
  return { github, calls, state };
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('wait off by default: pending Copilot check skips immediately without polling', async () => {
  const core = makeCore();
  const { github, state } = makePollingGithub([[CI_OK, copilotCheck('in_progress')]]);
  const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /check still running: copilot-pull-request-reviewer/);
  assert.equal(state.calls, 1, 'must not poll when the wait is not opted into');
});

test('wait on: Copilot check completing on a later poll leads to approval', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const { github, calls, state } = makePollingGithub(
      [
        [CI_OK, copilotCheck('in_progress')],
        [CI_OK, copilotCheck('in_progress')],
        [CI_OK, copilotCheck('completed', 'success')],
      ],
      { reviews: [CLEAN_COPILOT_REVIEW], reviewComments: { 1: [] } },
    );
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
    assert.equal(calls.createReview.length, 1);
    assert.ok(state.calls >= 3, `expected polling, saw ${state.calls} fetches`);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: Copilot check never finishing skips after the timeout, with a warning', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '1';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '400';
  try {
    const core = makeCore();
    const warnings = [];
    core.warning = (m) => warnings.push(m);
    const { github, state } = makePollingGithub([[CI_OK, copilotCheck('in_progress')]]);
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /check still running: copilot-pull-request-reviewer/);
    assert.ok(state.calls > 1, 'should have polled before giving up');
    assert.ok(
      warnings.some((w) => /gave up waiting for copilot-pull-request-reviewer after 1s/.test(w)),
      `expected a give-up warning, got: ${JSON.stringify(warnings)}`,
    );
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

// Copilot no longer registers a check run on the head SHA, so the review
// itself is the only thing to wait for (strspc-pr-review#86).
test('wait on: Copilot review arriving on a later poll leads to approval', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const { github, calls, state } = makePollingGithub([[CI_OK]], {
      reviewSequence: [[], [], [CLEAN_COPILOT_REVIEW]],
      reviewComments: { 1: [] },
    });
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
    assert.equal(calls.createReview.length, 1);
    assert.ok(state.reviewCalls >= 3, `expected review polling, saw ${state.reviewCalls} fetches`);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: an errored review arriving during polling is named in the skip reason', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '1';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '400';
  try {
    const core = makeCore();
    const errored = {
      id: 9, state: 'COMMENTED', submitted_at: '2026-10-29T10:00:00Z', commit_id: 'deadbeef', user: COPILOT, body: ERRORED_BODY,
    };
    const { github, calls } = makePollingGithub([[CI_OK]], { reviewSequence: [[], [errored]] });
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /no Copilot review yet.*errored/);
    assert.equal(calls.createReview.length, 0);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: Copilot review never arriving skips after the timeout, with a warning', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '1';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '400';
  try {
    const core = makeCore();
    const warnings = [];
    core.warning = (m) => warnings.push(m);
    const { github, state } = makePollingGithub([[CI_OK]], { reviewSequence: [[]] });
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /no Copilot review yet/);
    assert.ok(state.reviewCalls > 1, 'should have polled the reviews before giving up');
    assert.ok(
      warnings.some((w) => /gave up waiting for a Copilot review of deadbeef/.test(w)),
      `expected a give-up warning, got: ${JSON.stringify(warnings)}`,
    );
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: a stale Copilot review is re-polled until one names the head', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const stale = { ...CLEAN_COPILOT_REVIEW, commit_id: 'cafebabe' };
    const fresh = { ...CLEAN_COPILOT_REVIEW, id: 2, submitted_at: '2026-04-16T10:05:00Z' };
    const { github, calls, state } = makePollingGithub([[CI_OK]], {
      reviewSequence: [[stale], [stale], [stale, fresh]],
      reviewComments: { 1: [], 2: [] },
    });
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
    assert.equal(calls.createReview.length, 1);
    assert.ok(state.reviewCalls >= 3, `expected review polling, saw ${state.reviewCalls} fetches`);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: a check failing while polling for the review blocks approval', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const { github, calls } = makePollingGithub(
      [[CI_OK], [{ ...CI_OK, conclusion: 'failure' }]],
      { reviewSequence: [[], [CLEAN_COPILOT_REVIEW]], reviewComments: { 1: [] } },
    );
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /failing check: ci \(failure\)/);
    assert.equal(calls.createReview.length, 0, 'must not approve on stale CI results');
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: a check going pending while polling for the review blocks approval', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const { github, calls } = makePollingGithub(
      [[CI_OK], [CI_OK, { ...CI_OK, name: 'late-check', status: 'in_progress', conclusion: null }]],
      { reviewSequence: [[], [CLEAN_COPILOT_REVIEW]], reviewComments: { 1: [] } },
    );
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /check still running: late-check/);
    assert.equal(calls.createReview.length, 0);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: check runs vanishing while polling for the review blocks approval', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const { github, calls } = makePollingGithub(
      [[CI_OK], []],
      { reviewSequence: [[], [CLEAN_COPILOT_REVIEW]], reviewComments: { 1: [] } },
    );
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /no checks on head SHA yet/);
    assert.equal(calls.createReview.length, 0);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

// strspc-pr-review#198: the only run started on an early workflow (PR title)
// while CI and Copilot were both pending; Copilot then finished before CI, and
// CI's workflow_run never arrived. The run must wait through both.
const CI_PENDING = { ...CI_OK, status: 'in_progress', conclusion: null };
const CI_FAILED = { ...CI_OK, conclusion: 'failure' };
const withInfo = (core) => {
  const infos = [];
  core.info = (m) => infos.push(m);
  return infos;
};

test('wait on: CI and Copilot both pending, Copilot first → waits through CI and approves (#198)', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const infos = withInfo(core);
    const { github, calls, state } = makePollingGithub(
      [
        [CI_PENDING, copilotCheck('in_progress')],
        [CI_PENDING, copilotCheck('completed', 'success')],
        [CI_OK, copilotCheck('completed', 'success')],
      ],
      { reviews: [CLEAN_COPILOT_REVIEW], reviewComments: { 1: [] } },
    );
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
    assert.equal(calls.createReview.length, 1);
    assert.ok(state.calls >= 3, `expected polling through CI, saw ${state.calls} fetches`);
    const started = infos.filter((m) => /pr-auto-approve: waiting up to 30s for copilot-pull-request-reviewer/.test(m));
    assert.equal(started.length, 1, `expected one start line, got: ${JSON.stringify(infos)}`);
    assert.match(started[0], /and 1 other check\(s\): ci$/);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: CI and Copilot both pending, CI first → waits for Copilot and approves', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const { github, calls } = makePollingGithub(
      [
        [CI_PENDING, copilotCheck('in_progress')],
        [CI_OK, copilotCheck('in_progress')],
        [CI_OK, copilotCheck('completed', 'success')],
      ],
      { reviews: [CLEAN_COPILOT_REVIEW], reviewComments: { 1: [] } },
    );
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
    assert.equal(calls.createReview.length, 1);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: a check failing during the wait ends it at once with the failing-check skip', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const infos = withInfo(core);
    const { github, calls, state } = makePollingGithub([
      [CI_PENDING, copilotCheck('in_progress')],
      [CI_FAILED, copilotCheck('in_progress')],
      [CI_FAILED, copilotCheck('completed', 'success')],
    ]);
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /failing check: ci \(failure\)/);
    assert.equal(state.calls, 2, 'must stop polling as soon as a check fails');
    assert.ok(infos.includes('pr-auto-approve: wait ended: check failed: ci'), JSON.stringify(infos));
    assert.equal(calls.createReview.length, 0);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: CI still pending when the budget runs out → warning names it', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '1';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '400';
  try {
    const core = makeCore();
    const warnings = [];
    core.warning = (m) => warnings.push(m);
    const { github } = makePollingGithub([
      [CI_PENDING, copilotCheck('in_progress')],
      [CI_PENDING, copilotCheck('completed', 'success')],
    ]);
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /check still running: ci/);
    assert.ok(
      warnings.some((w) => /gave up waiting for ci after 1s/.test(w)),
      `expected a give-up warning naming ci, got: ${JSON.stringify(warnings)}`,
    );
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

test('wait on: Copilot check not pending → no wait, and the log says why', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '300';
  try {
    const core = makeCore();
    const infos = withInfo(core);
    const { github, state } = makePollingGithub([[CI_PENDING]]);
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /check still running: ci/);
    assert.equal(state.calls, 1, 'nothing starts the wait without a pending Copilot check');
    assert.ok(
      infos.some((m) => m === "pr-auto-approve: not waiting: Copilot's check is not pending; 1 other check(s) pending: ci"),
      `expected a not-waiting line, got: ${JSON.stringify(infos)}`,
    );
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
  }
});

test('wait off: a pending check logs that the wait is disabled', async () => {
  const core = makeCore();
  const infos = withInfo(core);
  const { github } = makePollingGithub([[CI_PENDING, copilotCheck('in_progress')]]);
  await decide({ github, context: makeContext(), core, sleep: realSleep });
  assert.ok(
    infos.includes('pr-auto-approve: not waiting: wait-for-copilot-seconds is 0'),
    `expected a not-waiting line, got: ${JSON.stringify(infos)}`,
  );
});

test('wait on: an already-failed check short-circuits the wait (no timeout burned)', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '300';
  try {
    const core = makeCore();
    const { github, state } = makePollingGithub([
      [{ ...CI_OK, conclusion: 'failure' }, copilotCheck('in_progress')],
    ]);
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /failing check: ci \(failure\)/);
    assert.equal(state.calls, 1, 'approval is already impossible — must not poll');
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
  }
});

test('wait on: Copilot check finishing red is still caught by the failing-check gate', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '30';
  process.env.AUTO_APPROVE_COPILOT_POLL_MS = '5';
  try {
    const core = makeCore();
    const { github, calls } = makePollingGithub(
      [
        [CI_OK, copilotCheck('in_progress')],
        [CI_OK, copilotCheck('completed', 'failure')],
      ],
      { reviews: [CLEAN_COPILOT_REVIEW], reviewComments: { 1: [] } },
    );
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /failing check: copilot-pull-request-reviewer \(failure\)/);
    assert.equal(calls.createReview.length, 0);
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
    delete process.env.AUTO_APPROVE_COPILOT_POLL_MS;
  }
});

// --- token split (t9w.16) ------------------------------------------------
//
// Reads go through `github` (the workflow's GITHUB_TOKEN, which can hold the
// Checks permission) and only the approval goes through `botGithub` (the bot
// PAT, which cannot). Getting this backwards is invisible on a public repo and
// breaks every private one, so it is pinned here rather than left to review.

test('token split: the approval goes to botGithub, never to github', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-16T10:00:00Z', user: cp }],
    reviewComments: { 1: [] },
  });

  const botCalls = [];
  const botGithub = {
    rest: {
      pulls: {
        createReview: async (args) => {
          botCalls.push(args);
          return { data: { id: 99 } };
        },
      },
    },
  };

  const result = await decide({ github, botGithub, context: makeContext(), core });

  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(botCalls.length, 1, 'approval must be posted by the bot client');
  assert.equal(botCalls[0].event, 'APPROVE');
  assert.equal(calls.createReview.length, 0, 'the read client must never post the approval');
});

test('token split: botGithub defaults to github, so one-client callers still work', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-16T10:00:00Z', user: cp }],
    reviewComments: { 1: [] },
  });

  const result = await decide({ github, context: makeContext(), core });

  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.createReview.length, 1);
});

// --- diagnosable failures (t9w.16) ---------------------------------------

test('evaluation failure names the request that was refused', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github } = makeFakeGithub({
    reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp }],
  });
  const err = new Error('Resource not accessible by personal access token');
  err.status = 403;
  err.request = { method: 'GET', url: 'https://api.github.com/repos/o/r/pulls/1/reviews/1/comments' };
  // The review-comments call, not the reviews one: listing the reviews fails
  // closed as an error (it is how a stale relaxed approval is found), and on a
  // pull_request event pulls.get is never called, so overriding it proves nothing.
  github.rest.pulls.listCommentsForReview = async () => { throw err; };

  const result = await decide({ github, context: makeContext(), core });

  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^evaluation failed: 403 GET \/repos\/o\/r\/pulls\/1\/reviews\/1\/comments /);
  // Unrelated 403s must not carry the Checks hint, or it stops meaning anything.
  assert.doesNotMatch(result.reason, /Checks permission/);
});

test('a 403 on check-runs explains that fine-grained PATs cannot read them', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const err = new Error('Resource not accessible by personal access token');
  err.status = 403;
  err.request = {
    method: 'GET',
    url: 'https://api.github.com/repos/o/r/commits/abc123/check-runs',
  };
  github.rest.checks.listForRef = async () => { throw err; };

  const result = await decide({ github, context: makeContext(), core });

  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /GET \/repos\/o\/r\/commits\/abc123\/check-runs/);
  assert.match(result.reason, /Checks permission, which fine-grained PATs cannot be granted/);
  assert.match(result.reason, /checks: read/);
});

test('an error with no request object still produces a usable reason', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub();
  const err = new Error('socket hang up');
  github.rest.checks.listForRef = async () => { throw err; };

  const result = await decide({ github, context: makeContext(), core });

  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'evaluation failed: socket hang up');
});

// -- Per-commit-type rounds (rounds-by-type) -------------------------------

test('parseCommitType: scope, breaking marker, case, non-conventional', () => {
  assert.equal(decide.parseCommitType('fix: x'), 'fix');
  assert.equal(decide.parseCommitType('feat(api)!: x'), 'feat');
  assert.equal(decide.parseCommitType('DOCS: x'), 'docs');
  assert.equal(decide.parseCommitType('  chore(deps): x'), 'chore');
  assert.equal(decide.parseCommitType('Update readme'), null);
  assert.equal(decide.parseCommitType(''), null);
  assert.equal(decide.parseCommitType(undefined), null);
});

test('parseRoundsByType: trims, lowercases, keeps 0, drops malformed entries', () => {
  const map = decide.parseRoundsByType(' Docs : 1, chore:0 ,bogus,fix:x,:2,default:3');
  assert.deepEqual([...map], [['docs', 1], ['chore', 0], ['default', 3]]);
  assert.equal(decide.parseRoundsByType('').size, 0);
});

test('resolveThreshold: type, default, then rounds-threshold fallback', () => {
  const env = { AUTO_APPROVE_ROUNDS_BY_TYPE: 'docs:1,default:2', AUTO_APPROVE_ROUNDS_THRESHOLD: '4' };
  assert.deepEqual(decide.resolveThreshold('docs: x', env), { threshold: 1, type: 'docs', defaultThreshold: 2, roundsThreshold: 4 });
  assert.deepEqual(decide.resolveThreshold('fix: x', env), { threshold: 2, type: 'fix', defaultThreshold: 2, roundsThreshold: 4 });
  assert.deepEqual(decide.resolveThreshold('no type', env), { threshold: 2, type: null, defaultThreshold: 2, roundsThreshold: 4 });
  const noDefault = { AUTO_APPROVE_ROUNDS_BY_TYPE: 'docs:1', AUTO_APPROVE_ROUNDS_THRESHOLD: '4' };
  assert.deepEqual(decide.resolveThreshold('fix: x', noDefault), { threshold: 4, type: 'fix', defaultThreshold: 4, roundsThreshold: 4 });
  assert.equal(decide.resolveThreshold('docs: x', noDefault).defaultThreshold, 4);
  assert.equal(decide.resolveThreshold('fix: x', {}).threshold, 3);
});

// pulls.get answering with the same title the event carried, as GitHub would.
function getPrWithTitle(title, sha = 'deadbeef') {
  return (num) => ({
    data: {
      number: num, draft: false, title, user: { login: 'someone' }, base: { ref: 'develop' },
      head: { sha, repo: { full_name: 'axeptio/test-only-repo' } },
    },
  });
}

async function withRoundsByType(value, fn) {
  const original = process.env.AUTO_APPROVE_ROUNDS_BY_TYPE;
  process.env.AUTO_APPROVE_ROUNDS_BY_TYPE = value;
  try {
    return await fn();
  } finally {
    if (original === undefined) delete process.env.AUTO_APPROVE_ROUNDS_BY_TYPE;
    else process.env.AUTO_APPROVE_ROUNDS_BY_TYPE = original;
  }
}

// The rounds-by-type gate in isolation. The built-in workflow protection would
// compare the files first and serve its comparison to the gate, so tests about
// the gate's own listing and re-verification turn it off.
async function withRoundsByTypeAlone(value, fn) {
  const original = process.env.AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS;
  process.env.AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS = 'off';
  try {
    return await withRoundsByType(value, fn);
  } finally {
    if (original === undefined) delete process.env.AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS;
    else process.env.AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS = original;
  }
}

test('rounds-by-type: docs threshold 1 approves after a single commented review', async () => {
  await withRoundsByType('docs:1', async () => {
    const core = makeCore();
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const { github, calls } = makeFakeGithub({
      reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp }],
      getPrImpl: getPrWithTitle('docs: fix typo'),
    });
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'docs: fix typo' } }),
    });
    assert.equal(result.decision, 'approved');
    assert.match(result.reason, /1-rounds \(1 Copilot reviews\)/);
    assert.equal(calls.createReview.length, 1);
  });
});

test('rounds-by-type: unmapped type keeps the global threshold', async () => {
  await withRoundsByType('docs:1', async () => {
    const core = makeCore();
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const { github } = makeFakeGithub({
      reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp }],
      reviewComments: { 1: [{ id: 10 }] },
    });
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'fix: a bug' } }),
    });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /1 comments/);
  });
});

test('rounds-by-type: threshold 0 approves with no Copilot review once CI is green', async () => {
  await withRoundsByType('chore:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      reviews: [], getPrImpl: getPrWithTitle('chore(deps): bump x'),
    });
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'chore(deps): bump x' } }),
    });
    assert.equal(result.decision, 'approved');
    assert.match(result.reason, /copilot-optional \(type chore/);
    assert.match(calls.createReview[0].body, /pr-auto-approve:threshold=0/);
    assert.equal(calls.createReview.length, 1);
  });
});

test('rounds-by-type: threshold 0 still requires green CI', async () => {
  await withRoundsByType('chore:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      checkRuns: [{ ...DEFAULT_CHECK_RUNS[0], conclusion: 'failure' }],
    });
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'chore: x' } }),
    });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /failing check/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('rounds-by-type: threshold 0 is blocked by a Copilot CHANGES_REQUESTED review', async () => {
  await withRoundsByType('chore:0', async () => {
    const core = makeCore();
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const { github, calls } = makeFakeGithub({
      reviews: [{ id: 1, state: 'CHANGES_REQUESTED', submitted_at: '2026-04-15T08:00:00Z', user: cp }],
    });
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'chore: x' } }),
    });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /requested changes/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('filesMatchPaths: globs, nesting, empty list', () => {
  const g = ['**/*.md', 'docs/**'];
  assert.equal(decide.filesMatchPaths(['README.md', 'a/b/c.md', 'docs/x/y.png'], g), true);
  assert.equal(decide.filesMatchPaths(['README.md', 'src/a.js'], g), false);
  assert.equal(decide.filesMatchPaths(['a.mdx'], g), false);
  assert.equal(decide.filesMatchPaths([], g), false);
});

test('default copilot-optional-paths admits Markdown only, matching action.yml', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const actionYml = fs.readFileSync(path.join(__dirname, '..', '..', 'action.yml'), 'utf8');
  const declared = /copilot-optional-paths:\n(?:.*\n)*?\s+default: '([^']*)'/.exec(actionYml);
  assert.ok(declared, 'action.yml declares a copilot-optional-paths default');
  assert.equal(declared[1], decide.getOptionalPaths({}).join(','));
  const g = decide.getOptionalPaths({});
  assert.deepEqual(g, ['**/*.md', 'docs/**/*.md']);
  const cases = [
    { files: ['README.md', 'docs/guide.md', 'docs/a/b/c.md'], ok: true },
    { files: ['docs/build.js'], ok: false },
    { files: ['docs/index.html'], ok: false },
    { files: ['docs/x/y.png'], ok: false },
    { files: ['docs/README.MD'], ok: false },
    { files: ['docs/notes.md', 'docs/gen.py'], ok: false },
  ];
  for (const c of cases) {
    assert.equal(decide.filesMatchPaths(c.files, g), c.ok, c.files.join(','));
  }
  // A caller's explicit value is used as given.
  assert.deepEqual(decide.getOptionalPaths({ AUTO_APPROVE_COPILOT_OPTIONAL_PATHS: ' docs/** , *.txt ' }), ['docs/**', '*.txt']);
});

test('rounds-by-type: threshold 0 ignored when the PR touches code', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({ reviews: [], changedFiles: ['README.md', 'src/a.js'] });
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'docs: sneaky' } }),
    });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /no Copilot review yet/);
    assert.equal(calls.createReview.length, 0);
  });
});

// A type mapped BELOW the default is relaxed by the title alone, and the title
// is the author's. The path gate that always covered 0 covers every relaxed
// type: outside copilot-optional-paths the default rules apply.
test('rounds-by-type: a relaxed type (docs:1) is honoured only for a docs-only diff', async () => {
  await withRoundsByType('docs:1,default:3', async () => {
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const reviews = [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp }];
    const cases = [
      { changedFiles: ['README.md', 'docs/guide.md'], decision: 'approved', reason: /^1-rounds \(1 Copilot reviews\)$/ },
      { changedFiles: ['README.md', 'src/a.js'], decision: 'skip',
        reason: /^latest Copilot review has 1 comments; type 'docs' is relaxed to 1 round\(s\) but the PR touches files outside copilot-optional-paths, so the default 3 applies$/ },
    ];
    for (const c of cases) {
      const core = makeCore();
      const { github, calls } = makeFakeGithub({
        reviews, reviewComments: { 1: [{ id: 10 }] }, changedFiles: c.changedFiles,
        getPrImpl: getPrWithTitle('docs: x'),
      });
      const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
      assert.equal(result.decision, c.decision, `${c.changedFiles}: ${result.reason}`);
      assert.match(result.reason, c.reason);
      assert.equal(core.outputs.reason, result.reason);
      assert.equal(calls.createReview.length, c.decision === 'approved' ? 1 : 0);
    }
  });
});

test('rounds-by-type: the path gate falls back to the default entry, not rounds-threshold', async () => {
  // rounds-threshold is 3 (module env); default:2 must win, exactly as for a `fix:` PR.
  await withRoundsByType('docs:0,default:2', async () => {
    const core = makeCore();
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const { github, calls } = makeFakeGithub({
      reviews: [1, 2].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
      reviewComments: { 1: [{ id: 10 }], 2: [{ id: 11 }] },
      changedFiles: ['README.md', 'src/a.js'],
      getPrImpl: getPrWithTitle('docs: x'),
    });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'approved', result.reason);
    assert.match(result.reason, /^2-rounds \(2 Copilot reviews\); type 'docs' is relaxed to 0 round\(s\) .* the default 2 applies$/);
    // The approval body stays a plain reason; the stamp records the threshold actually used.
    assert.equal(calls.createReview[0].body, 'Auto-approved: 2-rounds (2 Copilot reviews).\n\n<!-- pr-auto-approve:threshold=2 -->');
  });
});

test('rounds-by-type: a type at or above the default never lists the changed files', async () => {
  await withRoundsByTypeAlone('docs:1,fix:5,default:3', async () => {
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    for (const title of ['fix: above', 'feat: at default', 'no type at all']) {
      const core = makeCore();
      const { github } = makeFakeGithub({
        reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp }],
        getPrImpl: getPrWithTitle(title),
      });
      github.rest.repos.compareCommitsWithBasehead = async () => { throw new Error(`listed files for ${title}`); };
      const result = await decide({ github, core, context: makeContext({ prOverrides: { title } }) });
      assert.equal(result.decision, 'approved', result.reason);
      assert.doesNotMatch(result.reason, /relaxed/);
    }
  });
});

// 0 is relaxed even when it IS the default: `default:0` must not waive Copilot
// for a code change, so it falls back to rounds-threshold exactly as 0 always did.
test('rounds-by-type: default:0 is still path-gated and falls back to rounds-threshold', async () => {
  await withRoundsByType('chore:0,default:0', async () => {
    const cases = [
      { title: 'fix: code', changedFiles: ['src/a.js'], decision: 'skip',
        reason: /^no Copilot review yet; type 'fix' is relaxed to 0 round\(s\) .* the default 3 applies$/ },
      { title: 'Update the thing', changedFiles: ['src/a.js'], decision: 'skip',
        reason: /^no Copilot review yet; type 'none' is relaxed to 0 round\(s\)/ },
      { title: 'fix: docs', changedFiles: ['README.md'], decision: 'approved', reason: /^copilot-optional \(type fix, rounds-by-type 0\)$/ },
    ];
    for (const c of cases) {
      const core = makeCore();
      const { github, calls } = makeFakeGithub({
        reviews: [], changedFiles: c.changedFiles, getPrImpl: getPrWithTitle(c.title),
      });
      const result = await decide({ github, core, context: makeContext({ prOverrides: { title: c.title } }) });
      assert.equal(result.decision, c.decision, `${c.title}: ${result.reason}`);
      assert.match(result.reason, c.reason);
      assert.equal(calls.createReview.length, c.decision === 'approved' ? 1 : 0);
    }
  });
});

test('rounds-by-type: 0 under rounds-threshold 1 with no default entry is still gated', async () => {
  const original = process.env.AUTO_APPROVE_ROUNDS_THRESHOLD;
  process.env.AUTO_APPROVE_ROUNDS_THRESHOLD = '1';
  try {
    await withRoundsByType('docs:0', async () => {
      const core = makeCore();
      const { github, calls } = makeFakeGithub({
        reviews: [], changedFiles: ['README.md', 'src/a.js'], getPrImpl: getPrWithTitle('docs: x'),
      });
      const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
      assert.equal(result.decision, 'skip');
      assert.match(result.reason, /^no Copilot review yet; type 'docs' is relaxed to 0 round\(s\) .* the default 1 applies$/);
      assert.equal(calls.createReview.length, 0);
    });
  } finally {
    process.env.AUTO_APPROVE_ROUNDS_THRESHOLD = original;
  }
});

test('a docs:1 approval of a docs-only diff is withdrawn once the PR touches code', async () => {
  await withRoundsByType('docs:1,default:3', async () => {
    const core = makeCore();
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const reviews = [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T07:00:00Z', user: cp },
      { id: 77, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' },
        body: 'Auto-approved: 1-rounds (1 Copilot reviews).\n\n<!-- pr-auto-approve:threshold=1 -->' },
    ];
    const { github, calls } = makeFakeGithub({
      reviewDecision: 'APPROVED', reviews, changedFiles: ['README.md', 'src/a.js'],
      reviewComments: { 1: [{ id: 10 }] }, getPrImpl: getPrWithTitle('docs: still says docs'),
    });
    const dismissed = [];
    github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); reviews[1].state = 'DISMISSED'; return { data: {} }; };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: still says docs' } }) });
    assert.equal(dismissed.length, 1);
    assert.equal(dismissed[0].review_id, 77);
    assert.match(dismissed[0].message, /^Withdrawn: the PR \(type docs\) touches files outside copilot-optional-paths and needs 3 Copilot review round\(s\)\.$/);
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /^latest Copilot review has 1 comments; type 'docs' is relaxed/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('rounds-by-type: threshold 0 aborts when the head moved during evaluation', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      reviews: [],
      getPrImpl: (num) => ({
        data: {
          number: num, draft: false, user: { login: 'someone' }, base: { ref: 'develop' },
          head: { sha: 'cafef00d', repo: { full_name: 'axeptio/test-only-repo' } },
        },
      }),
    });
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }),
    });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /head moved/);
    assert.equal(calls.createReview.length, 0);
  });
});

// The listing names the SHA under evaluation, so an A -> B -> A force-push
// between the listing and the pre-approval head re-read cannot hand the gate
// a different diff than the one approved.
test('the changed-files listing is pinned to the evaluated head SHA', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({ reviews: [], getPrImpl: getPrWithTitle('docs: x') });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'approved', result.reason);
    // Once for the gate, then once before and once after approving to prove the
    // merge base (hence the diff) did not move.
    assert.equal(calls.compare.length, 3);
    for (const c of calls.compare) {
      assert.equal(c.basehead, 'heads/develop...deadbeef');
      assert.equal(c.owner, 'axeptio');
      assert.equal(c.repo, 'test-only-repo');
    }
  });
});

test('a relaxed type that fell back to the default re-checks nothing: the approval does not rest on the diff', async () => {
  await withRoundsByTypeAlone('docs:1,default:3', async () => {
    const core = makeCore();
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const { github, calls } = makeFakeGithub({
      reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
      changedFiles: ['README.md', 'src/a.js'], getPrImpl: getPrWithTitle('docs: x'),
    });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'approved', result.reason);
    assert.match(result.reason, /^3-rounds \(3 Copilot reviews\); type 'docs' is relaxed/);
    assert.equal(calls.compare.length, 1);
  });
});

// A force-push of the base branch keeps base.ref and head.sha intact but can
// change the merge base, i.e. the diff the gate judged. Catch it both sides of
// the approval; a base that merely moved on keeps its merge base and passes.
test('base branch rewritten before approving: the relaxed approval is skipped', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({ reviews: [], getPrImpl: getPrWithTitle('docs: x') });
    let compares = 0;
    github.rest.repos.compareCommitsWithBasehead = async () => ({
      data: { merge_base_commit: { sha: compares++ === 0 ? 'mb000001' : 'mb000002' }, files: [{ filename: 'README.md' }] },
    });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'base develop was rewritten (merge base mb000001 -> mb000002) during evaluation; the next run re-evaluates the diff');
    assert.equal(calls.createReview.length, 0);
  });
});

test('base branch rewritten while approving: the relaxed approval is withdrawn', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({ reviews: [], getPrImpl: getPrWithTitle('docs: x') });
    let compares = 0;
    github.rest.repos.compareCommitsWithBasehead = async () => ({
      data: { merge_base_commit: { sha: compares++ < 2 ? 'mb000001' : 'mb000002' }, files: [{ filename: 'README.md' }] },
    });
    const dismissed = [];
    github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(calls.createReview.length, 1);
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'base develop was rewritten (merge base mb000001 -> mb000002) while approving; approval withdrawn');
    assert.equal(dismissed[0].review_id, 999);
    assert.equal(dismissed[0].message, 'Withdrawn: base develop was rewritten (merge base mb000001 -> mb000002) while approving.');
  });
});

test('a comparison with no merge base cannot be re-verified, so the relaxation is not granted', async () => {
  await withRoundsByTypeAlone('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({ reviews: [] });
    github.rest.repos.compareCommitsWithBasehead = async () => ({ data: { files: [{ filename: 'README.md' }] } });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, "no Copilot review yet; type 'docs' is relaxed to 0 round(s) but the comparison reported no merge base, so the diff cannot be re-verified and the default 3 applies");
    assert.equal(calls.createReview.length, 0);
  });
});

// The gate runs before the stale-approval withdrawal, so a failed file listing
// used to leave an earlier relaxed approval standing behind an "evaluation
// failed" skip. Withdraw first, then report the failure.
test('a failed file listing withdraws every stamped bot approval before skipping', async () => {
  await withRoundsByTypeAlone('docs:0', async () => {
    const core = makeCore();
    const reviews = [
      { id: 70, state: 'APPROVED', submitted_at: '2026-04-15T07:00:00Z', user: { login: 'axeptio-bot' },
        body: 'Auto-approved: copilot-clean (review 1, state=COMMENTED).' },
      { id: 71, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' },
        body: 'Auto-approved: copilot-optional.\n\n<!-- pr-auto-approve:threshold=0 -->' },
      { id: 72, state: 'APPROVED', submitted_at: '2026-04-15T09:00:00Z', user: { login: 'axeptio-bot' },
        body: 'Auto-approved: 1-rounds (1 Copilot reviews).\n\n<!-- pr-auto-approve:threshold=1 -->' },
      { id: 73, state: 'APPROVED', submitted_at: '2026-04-15T10:00:00Z', user: { login: 'someone-else' },
        body: '<!-- pr-auto-approve:threshold=0 -->' },
    ];
    const { github, calls } = makeFakeGithub({ reviews });
    github.rest.repos.compareCommitsWithBasehead = async () => {
      throw Object.assign(new Error('Resource not accessible by integration'), {
        status: 403,
        request: { method: 'GET', url: 'https://api.github.com/repos/axeptio/test-only-repo/compare/heads%2Fdevelop...deadbeef' },
      });
    };
    const dismissed = [];
    github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    // Only the bot's STAMPED approvals: the clean one holds under any threshold,
    // and another user's review is not ours to dismiss.
    assert.deepEqual(dismissed.map((d) => d.review_id), [71, 72]);
    assert.equal(dismissed[0].message, 'Withdrawn: the changed files of deadbeef could not be listed (403 Resource not accessible by integration), so a relaxed approval cannot be verified.');
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /^evaluation failed: 403 GET \/repos\/axeptio\/test-only-repo\/compare\/heads%2Fdevelop\.\.\.deadbeef Resource not accessible/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('a failed file listing followed by a failed review listing is an error, not a skip', async () => {
  await withRoundsByTypeAlone('docs:0', async () => {
    const core = makeCore();
    const failures = [];
    core.setFailed = (m) => failures.push(m);
    const { github, calls } = makeFakeGithub();
    github.rest.repos.compareCommitsWithBasehead = async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); };
    github.rest.pulls.listReviews = async () => { throw Object.assign(new Error('Server Error'), { status: 500 }); };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'error');
    assert.equal(result.reason, "could not list the PR's reviews, so an earlier approval stamped with a relaxed rounds-by-type threshold cannot be found and withdrawn: 500 Server Error");
    assert.equal(failures.length, 1);
    assert.equal(calls.createReview.length, 0);
  });
});

test('a failed file listing whose withdrawal also fails is an error, not a skip', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const failures = [];
    core.setFailed = (m) => failures.push(m);
    const { github } = makeFakeGithub({
      reviews: [{ id: 71, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' },
        body: 'x\n\n<!-- pr-auto-approve:threshold=0 -->' }],
    });
    github.rest.repos.compareCommitsWithBasehead = async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); };
    github.rest.pulls.dismissReview = async () => { throw Object.assign(new Error('boom'), { status: 500 }); };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'error');
    assert.match(result.reason, /^could not withdraw the stale approval \(review 71\): 500 boom$/);
    assert.equal(failures.length, 1);
  });
});

// The path gate compared headSha against the event's base branch. A retarget
// mid-run changes that diff, so it is re-read next to the head and the title.
test('PR retargeted mid-run: approval is skipped, not granted against the old base', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      reviews: [],
      getPrImpl: (num) => {
        const { data } = getPrWithTitle('docs: x')(num);
        return { data: { ...data, base: { ref: 'main' } } };
      },
    });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'PR base changed from develop to main during evaluation');
    assert.equal(calls.createReview.length, 0);
  });
});

// The event snapshot said ready for review; a conversion to draft after that has
// to stop the approval the same way a push or a retarget does.
test('PR converted to draft mid-run: approval is skipped', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      reviews: [],
      getPrImpl: (num) => {
        const { data } = getPrWithTitle('docs: x')(num);
        return { data: { ...data, draft: true } };
      },
    });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'PR converted to draft during evaluation');
    assert.equal(calls.createReview.length, 0);
  });
});

test('approval is withdrawn if the PR is converted to draft right after it is posted', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  let gets = 0;
  const { github } = makeFakeGithub({
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
    getPrImpl: (num) => {
      const { data } = getPrWithTitle('docs: x')(num);
      return { data: { ...data, draft: gets++ !== 0 } };
    },
  });
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
  const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'PR head, base, title or draft state changed while approving; approval withdrawn');
  assert.equal(dismissed[0].review_id, 999);
});

test('approval is withdrawn if the base changes right after it is posted', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  let gets = 0;
  const { github } = makeFakeGithub({
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
    getPrImpl: (num) => {
      const { data } = getPrWithTitle('docs: x')(num);
      return { data: { ...data, base: { ref: gets++ === 0 ? 'develop' : 'main' } } };
    },
  });
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
  const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'PR head, base, title or draft state changed while approving; approval withdrawn');
  assert.equal(dismissed[0].review_id, 999);
  assert.match(dismissed[0].message, /^Withdrawn: PR head, base, title or draft state changed while approving\.$/);
});

test('a head SHA the compare endpoint no longer knows is a clean skip that names the request', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({ reviews: [] });
    github.rest.repos.compareCommitsWithBasehead = async () => {
      throw Object.assign(new Error('Not Found'), {
        status: 404,
        request: { method: 'GET', url: 'https://api.github.com/repos/axeptio/test-only-repo/compare/develop...deadbeef' },
      });
    };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /^evaluation failed: 404 GET \/repos\/axeptio\/test-only-repo\/compare\/develop\.\.\.deadbeef Not Found$/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('a compare response without a files array is treated as an empty (unprovable) list', async () => {
  await withRoundsByTypeAlone('docs:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({ reviews: [] });
    github.rest.repos.compareCommitsWithBasehead = async () => ({ data: { status: 'identical' } });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /^no Copilot review yet; type 'docs' is relaxed/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('approval is pinned to the evaluated head commit', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp },
      { id: 2, state: 'COMMENTED', submitted_at: '2026-04-15T09:00:00Z', user: cp },
      { id: 3, state: 'COMMENTED', submitted_at: '2026-04-15T10:00:00Z', user: cp },
    ],
  });
  await decide({ github, core, context: makeContext() });
  assert.equal(calls.createReview[0].commit_id, 'deadbeef');
});

test('parseRoundsByType: rejects entries with extra fields', () => {
  const map = decide.parseRoundsByType('docs:0:oops,chore:1');
  assert.deepEqual([...map], [['chore', 1]]);
});

test('changedFileNames: a list at the 300-file compare cap cannot prove docs-only', () => {
  const big = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/${i}.md` }));
  assert.equal(decide.changedFileNames(big), null);
  assert.equal(decide.filesMatchPaths(decide.changedFileNames(big), ['docs/**']), false);
  assert.deepEqual(decide.changedFileNames([{ filename: 'b.md', previous_filename: 'a.md' }]), ['b.md', 'a.md']);
});

test('title edited mid-run: approval is skipped, not granted under the old type', async () => {
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  await withRoundsByType('docs:1', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp }],
      getPrImpl: getPrWithTitle('fix: now a fix'),
    });
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }),
    });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /title changed/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('retitled to a stricter type: the earlier no-Copilot approval is withdrawn', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const reviews = [{
      id: 77, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z',
      user: { login: 'axeptio-bot' },
      body: 'Auto-approved: copilot-optional.\n\n<!-- pr-auto-approve:threshold=0 -->',
    }];
    const { github, calls } = makeFakeGithub({
      reviewDecision: 'APPROVED',
      reviews,
      getPrImpl: getPrWithTitle('fix: really code'),
    });
    const dismissed = [];
    github.rest.pulls.dismissReview = async (a) => {
      dismissed.push(a);
      reviews[0].state = 'DISMISSED';
      return { data: {} };
    };
    const result = await decide({
      github, core, context: makeContext({ prOverrides: { title: 'fix: really code' } }),
    });
    assert.equal(dismissed.length, 1);
    assert.equal(dismissed[0].review_id, 77);
    // Re-evaluated under the fix rules: no Copilot review yet, so no new approval.
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /no Copilot review yet/);
    assert.equal(calls.createReview.length, 0);
  });
});

test('an ordinary bot approval (no marker) is never withdrawn', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    reviewDecision: 'APPROVED',
    reviews: [{ id: 5, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' }, body: 'Auto-approved: copilot-clean.' }],
  });
  github.rest.pulls.dismissReview = async () => { throw new Error('must not dismiss'); };
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /already approved/);
});

const MARKED_APPROVAL = () => [{
  id: 77, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z',
  user: { login: 'axeptio-bot' },
  body: 'Auto-approved: copilot-optional.\n\n<!-- pr-auto-approve:threshold=0 -->',
}];

test('stale no-Copilot approval is withdrawn even when CI is failing', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const reviews = MARKED_APPROVAL();
    const { github } = makeFakeGithub({
      reviews,
      checkRuns: [{ ...DEFAULT_CHECK_RUNS[0], conclusion: 'failure' }],
      getPrImpl: getPrWithTitle('fix: code'),
    });
    const dismissed = [];
    github.rest.pulls.dismissReview = async (a) => {
      dismissed.push(a);
      reviews[0].state = 'DISMISSED';
      return { data: {} };
    };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'fix: code' } }) });
    assert.equal(dismissed.length, 1);
    assert.match(result.reason, /failing check/);
  });
});

test('withdrawal failure fails closed with an error decision', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const failures = [];
    core.setFailed = (m) => failures.push(m);
    const { github, calls } = makeFakeGithub({ reviews: MARKED_APPROVAL(), getPrImpl: getPrWithTitle('fix: code') });
    github.rest.pulls.dismissReview = async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'fix: code' } }) });
    assert.equal(result.decision, 'error');
    assert.match(result.reason, /could not withdraw/);
    assert.equal(failures.length, 1);
    assert.equal(calls.createReview.length, 0);
  });
});

test('withdrawal falls back to the workflow token when the bot token is refused', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const { github } = makeFakeGithub({ reviews: MARKED_APPROVAL(), getPrImpl: getPrWithTitle('fix: code') });
    const dismissed = [];
    github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
    const botTried = [];
    const botGithub = { rest: { pulls: {
      dismissReview: async (a) => { botTried.push(a); throw Object.assign(new Error('forbidden'), { status: 403 }); },
      createReview: async () => { throw new Error('must not approve'); },
    } } };
    const result = await decide({ github, botGithub, core, context: makeContext({ prOverrides: { title: 'fix: code' } }) });
    assert.equal(botTried.length, 1);
    assert.equal(dismissed.length, 1);
    assert.notEqual(result.decision, 'error');
  });
});

test('withdrawal does not fall back on a non-permission error', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    core.setFailed = () => {};
    const { github } = makeFakeGithub({ reviews: MARKED_APPROVAL(), getPrImpl: getPrWithTitle('fix: code') });
    github.rest.pulls.dismissReview = async () => { throw new Error('must not be retried'); };
    const botGithub = { rest: { pulls: {
      dismissReview: async () => { throw Object.assign(new Error('boom'), { status: 500 }); },
    } } };
    const result = await decide({ github, botGithub, core, context: makeContext({ prOverrides: { title: 'fix: code' } }) });
    assert.equal(result.decision, 'error');
    assert.match(result.reason, /could not withdraw/);
  });
});

test('approval is withdrawn if the title changes right after it is posted', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  let gets = 0;
  const { github } = makeFakeGithub({
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
    getPrImpl: (num) => getPrWithTitle(gets++ === 0 ? 'docs: x' : 'fix: y')(num),
  });
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
  const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /approval withdrawn/);
  assert.equal(dismissed[0].review_id, 999);
});

test('re-read failing after approving withdraws the approval as a precaution', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  let gets = 0;
  const { github } = makeFakeGithub({
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
    getPrImpl: (num) => {
      if (gets++ > 0) throw new Error('boom');
      return getPrWithTitle('')(num);
    },
  });
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /approval withdrawn/);
  assert.equal(dismissed[0].review_id, 999);
});

test('re-read and withdrawal both failing after approving is an error, not a skip', async () => {
  const core = makeCore();
  const failures = [];
  core.setFailed = (m) => failures.push(m);
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  let gets = 0;
  const { github } = makeFakeGithub({
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
    getPrImpl: (num) => {
      if (gets++ > 0) throw new Error('boom');
      return getPrWithTitle('')(num);
    },
  });
  github.rest.pulls.dismissReview = async () => { throw new Error('forbidden'); };
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'error');
  assert.equal(failures.length, 1);
});

test('rounds-by-type: threshold 0 ignores a still-running Copilot check', async () => {
  await withRoundsByType('chore:0', async () => {
    const core = makeCore();
    const copilotName = 'copilot-pull-request-reviewer';
    const { github, calls } = makeFakeGithub({
      checkRuns: [...DEFAULT_CHECK_RUNS, { ...DEFAULT_CHECK_RUNS[0], name: copilotName, status: 'in_progress', conclusion: null }],
      getPrImpl: getPrWithTitle('chore: x'),
    });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'chore: x' } }) });
    assert.equal(result.decision, 'approved');
    assert.equal(calls.createReview.length, 1);
  });
});

test('a still-running Copilot check still holds a type that requires review', async () => {
  const core = makeCore();
  const copilotName = 'copilot-pull-request-reviewer';
  const { github } = makeFakeGithub({
    checkRuns: [...DEFAULT_CHECK_RUNS, { ...DEFAULT_CHECK_RUNS[0], name: copilotName, status: 'in_progress', conclusion: null }],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /check still running/);
});

test("a sibling run's in-progress auto-approve check is not treated as CI", async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    checkRuns: [
      ...DEFAULT_CHECK_RUNS,
      { ...DEFAULT_CHECK_RUNS[0], name: 'auto-approve', status: 'in_progress', conclusion: null,
        details_url: 'https://github.com/x/y/actions/runs/888/job/1' },
    ],
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'approved');
  assert.equal(calls.createReview.length, 1);
});

// A strspc-pr-approval check as GitHub Actions posts it, from run 999, plus a
// fake getWorkflowRun answering with `event` for that run (or failing).
function companionCase({ event, app = { id: 15368, slug: 'github-actions' }, status = 'in_progress',
  path = '.github/workflows/pr-approval.yml', name = 'strspc-pr-approval', conclusion = null, head_branch = 'develop' }) {
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const fake = makeFakeGithub({
    checkRuns: [
      ...DEFAULT_CHECK_RUNS,
      { ...DEFAULT_CHECK_RUNS[0], name, status, conclusion, app,
        started_at: '2026-04-15T11:00:00Z', details_url: 'https://github.com/x/y/actions/runs/999/job/1' },
    ],
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
  });
  fake.lookups = [];
  fake.github.rest.actions = {
    getWorkflowRun: async ({ run_id }) => {
      fake.lookups.push(run_id);
      if (!event) throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
      return { data: { id: run_id, event, path, head_branch } };
    },
  };
  return fake;
}

test("APPROVE-038: an in-progress strspc-pr-approval check run by an approver event is not treated as CI", async () => {
  for (const event of ['pull_request_target', 'pull_request_review', 'check_run', 'workflow_run']) {
    const { github, calls, lookups } = companionCase({ event });
    const result = await decide({ github, core: makeCore(), context: makeContext() });
    assert.equal(result.decision, 'approved', event);
    assert.equal(calls.createReview.length, 1, event);
    assert.ok(lookups.length >= 1 && lookups.every((id) => id === 999), event);
  }
});

test("APPROVE-038: a CI job named strspc-pr-approval is still waited for", async () => {
  for (const event of ['pull_request', 'push', 'merge_group']) {
    const { github, calls } = companionCase({ event });
    const result = await decide({ github, core: makeCore(), context: makeContext() });
    assert.equal(result.decision, 'skip', event);
    assert.match(result.reason, /check still running/, event);
    assert.equal(calls.createReview.length, 0, event);
  }
});

test("APPROVE-038: an unproven strspc-pr-approval check stays pending (no actions: read, not Actions)", async () => {
  for (const c of [{ event: null }, { event: 'workflow_run', app: { id: 2, slug: 'other-ci' } }]) {
    const { github, calls, lookups } = companionCase(c);
    const result = await decide({ github, core: makeCore(), context: makeContext() });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /check still running/);
    assert.equal(calls.createReview.length, 0);
    if (c.app) assert.equal(lookups.length, 0);
  }
});

// strspc-pr-review#225: callers generated before v1.12 lack `actions: read`, so
// the run lookup is refused. The check still counts (pending, or failing for a
// red sweep run), but the skip says why, and the run warns once.
test("APPROVE-038: a refused run lookup names actions: read, in the reason and one warning", async () => {
  const withRepo = (ctx) => ({ ...ctx, payload: { ...ctx.payload, repository: { default_branch: 'develop' } } });
  for (const opts of [{ event: null }, { event: null, status: 'completed', conclusion: 'failure' }]) {
    const { github, calls } = companionCase(opts);
    const core = makeCore();
    const result = await decide({ github, core, context: withRepo(makeContext()) });
    assert.equal(result.decision, 'skip', JSON.stringify(opts));
    assert.match(result.reason, opts.status ? /failing check: strspc-pr-approval/ : /check still running: strspc-pr-approval/);
    assert.match(result.reason, /actions: read/);
    assert.equal(calls.createReview.length, 0);
    assert.equal(core.warnings.filter((w) => /actions: read/.test(w)).length, 1);
  }
  // Any other lookup failure (a deleted run: 404) keeps the plain reason.
  const { github } = companionCase({ event: 'pull_request_target' });
  github.rest.actions.getWorkflowRun = async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); };
  const core = makeCore();
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.doesNotMatch(result.reason, /actions: read/);
  assert.equal(core.warnings.filter((w) => /actions: read/.test(w)).length, 0);
});

test("APPROVE-038: a caller job named strspc-pr-approval does not skip the run lookup", async () => {
  for (const [event, decision] of [['pull_request', 'skip'], ['workflow_run', 'approved']]) {
    const { github, calls, lookups } = companionCase({ event });
    const context = { ...makeContext(), job: 'strspc-pr-approval' };
    const result = await decide({ github, core: makeCore(), context });
    assert.equal(result.decision, decision, event);
    assert.ok(lookups.length >= 1, event);
    if (decision === 'skip') {
      assert.match(result.reason, /check still running: strspc-pr-approval/, event);
      assert.equal(calls.createReview.length, 0, event);
    }
  }
});

test("APPROVE-038: a sweep run of strspc-pr-approval or of this job is ignored, finished or not", async () => {
  // A sweep runs on the default branch's tip, the head of every promotion.
  const withRepo = (ctx) => ({ ...ctx, payload: { ...ctx.payload, repository: { default_branch: 'develop' } } });
  const decideCase = async (opts, env = {}) => withEnv(env, async () => {
    const { github, calls } = companionCase(opts);
    const result = await decide({ github, core: makeCore(), context: withRepo(makeContext()) });
    return { decision: result.decision, reason: result.reason, approvals: calls.createReview.length };
  });
  const red = { status: 'completed', conclusion: 'failure' };
  // The companion's: scheduled, or dispatched on the default branch.
  for (const opts of [{ event: 'schedule' }, { event: 'schedule', ...red }, { event: 'workflow_dispatch', ...red }]) {
    const r = await decideCase(opts);
    assert.equal(r.decision, 'approved', JSON.stringify(opts));
    assert.equal(r.approvals, 1);
  }
  // A dispatch of another branch ran that branch's copy: it still counts.
  const branch = await decideCase({ event: 'workflow_dispatch', head_branch: 'feature/x', ...red });
  assert.equal(branch.decision, 'skip');
  assert.match(branch.reason, /strspc-pr-approval/);
  // A finished event run of the companion still counts, as before.
  const eventRun = await decideCase({ event: 'workflow_run', ...red });
  assert.equal(eventRun.decision, 'skip');
  assert.equal(eventRun.approvals, 0);
  // This job's own sweep, identified by GITHUB_WORKFLOW_REF.
  const own = { name: 'auto-approve', path: '.github/workflows/auto-approve.yml', event: 'schedule', ...red };
  const ref = { GITHUB_WORKFLOW_REF: 'x/y/.github/workflows/auto-approve.yml@refs/heads/develop' };
  assert.equal((await decideCase(own, ref)).decision, 'approved');
  // Without it, its own file is unknown and the red check counts.
  const unknown = await decideCase(own, { GITHUB_WORKFLOW_REF: '' });
  assert.equal(unknown.decision, 'skip');
  assert.equal(unknown.approvals, 0);
});

test("APPROVE-038: only a run of the companion-workflow file is the companion", async () => {
  const run = async (opts, env = {}) => withEnv(env, async () => {
    const { github, calls, lookups } = companionCase({ event: 'pull_request_target', ...opts });
    const result = await decide({ github, core: makeCore(), context: makeContext() });
    return { decision: result.decision, reason: result.reason, approvals: calls.createReview.length, lookups: lookups.length };
  });
  // The default file, with or without the ref suffix a run's path can carry.
  assert.equal((await run({})).decision, 'approved');
  assert.equal((await run({ path: '.github/workflows/pr-approval.yml@refs/heads/main' })).decision, 'approved');
  // Another workflow with a job of that name is CI and is waited for.
  const other = await run({ path: '.github/workflows/ci.yml' });
  assert.equal(other.decision, 'skip');
  assert.match(other.reason, /check still running: strspc-pr-approval/);
  assert.equal(other.approvals, 0);
  // A configured file replaces the default.
  const custom = { AUTO_APPROVE_COMPANION_WORKFLOW: ' .github/workflows/approval.yml ' };
  assert.equal((await run({ path: '.github/workflows/approval.yml' }, custom)).decision, 'approved');
  assert.equal((await run({}, custom)).decision, 'skip');
  // Empty, as an unset repo variable arrives, is the default.
  assert.equal((await run({}, { AUTO_APPROVE_COMPANION_WORKFLOW: '' })).decision, 'approved');
  // 'off' turns the exemption off, without a lookup.
  const off = await run({}, { AUTO_APPROVE_COMPANION_WORKFLOW: 'off' });
  assert.equal(off.decision, 'skip');
  assert.equal(off.lookups, 0);
});

test("getCompanionWorkflow: unset or blank is the default, off is off, a value is trimmed", () => {
  const { getCompanionWorkflow, DEFAULT_COMPANION_WORKFLOW } = decide;
  assert.equal(DEFAULT_COMPANION_WORKFLOW, '.github/workflows/pr-approval.yml');
  assert.equal(getCompanionWorkflow({}), DEFAULT_COMPANION_WORKFLOW);
  assert.equal(getCompanionWorkflow({ AUTO_APPROVE_COMPANION_WORKFLOW: '  ' }), DEFAULT_COMPANION_WORKFLOW);
  assert.equal(getCompanionWorkflow({ AUTO_APPROVE_COMPANION_WORKFLOW: ' OFF ' }), '');
  assert.equal(getCompanionWorkflow({ AUTO_APPROVE_COMPANION_WORKFLOW: ' .github/workflows/x.yml ' }), '.github/workflows/x.yml');
});

test("APPROVE-038: a failed strspc-pr-approval check still counts", async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    checkRuns: [
      ...DEFAULT_CHECK_RUNS,
      { ...DEFAULT_CHECK_RUNS[0], name: 'strspc-pr-approval', status: 'completed', conclusion: 'failure',
        details_url: 'https://github.com/x/y/actions/runs/999/job/1' },
    ],
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.notEqual(result.decision, 'approved');
  assert.equal(calls.createReview.length, 0);
});

test('a rounds-rule approval is stamped with the threshold it relied on', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
  });
  await decide({ github, core, context: makeContext() });
  assert.match(calls.createReview[0].body, /pr-auto-approve:threshold=3/);
});

test('a copilot-clean approval carries no stamp', async () => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T08:00:00Z', user: cp }],
  });
  await decide({ github, core, context: makeContext() });
  assert.doesNotMatch(calls.createReview[0].body, /pr-auto-approve:threshold/);
});

test('docs:1 approval is withdrawn when a retitle raises the threshold to 3', async () => {
  await withRoundsByType('docs:1,fix:3', async () => {
    const core = makeCore();
    const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
    const reviews = [
      { id: 1, state: 'COMMENTED', submitted_at: '2026-04-15T07:00:00Z', user: cp },
      { id: 77, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' },
        body: 'Auto-approved: 1-rounds (1 Copilot reviews).\n\n<!-- pr-auto-approve:threshold=1 -->' },
    ];
    const { github, calls } = makeFakeGithub({
      reviewDecision: 'APPROVED', reviews, getPrImpl: getPrWithTitle('fix: now a fix'),
      reviewComments: { 1: [{ id: 10 }] },
    });
    const dismissed = [];
    github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); reviews[1].state = 'DISMISSED'; return { data: {} }; };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'fix: now a fix' } }) });
    assert.equal(dismissed.length, 1);
    assert.equal(dismissed[0].review_id, 77);
    assert.equal(calls.createReview.length, 0);
    assert.equal(result.decision, 'skip');
  });
});

test('an approval is kept when the threshold has not risen', async () => {
  await withRoundsByType('docs:1', async () => {
    const core = makeCore();
    const { github } = makeFakeGithub({
      reviewDecision: 'APPROVED',
      reviews: [{ id: 77, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' },
        body: 'x\n\n<!-- pr-auto-approve:threshold=1 -->' }],
      getPrImpl: getPrWithTitle('docs: still docs'),
    });
    github.rest.pulls.dismissReview = async () => { throw new Error('must not dismiss'); };
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: still docs' } }) });
    assert.match(result.reason, /already approved/);
  });
});

test('a COMPLETED failing check that shares the auto-approve name still blocks', async () => {
  const core = makeCore();
  const { github } = makeFakeGithub({
    checkRuns: [
      ...DEFAULT_CHECK_RUNS,
      { ...DEFAULT_CHECK_RUNS[0], name: 'auto-approve', status: 'completed', conclusion: 'failure',
        details_url: 'https://github.com/x/y/actions/runs/888/job/1' },
    ],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /failing check: auto-approve/);
});

test('threshold 0: a COMPLETED failing check named like Copilot still blocks', async () => {
  await withRoundsByType('chore:0', async () => {
    const core = makeCore();
    const { github } = makeFakeGithub({
      checkRuns: [...DEFAULT_CHECK_RUNS, { ...DEFAULT_CHECK_RUNS[0], name: 'copilot-pull-request-reviewer', conclusion: 'failure' }],
      getPrImpl: getPrWithTitle('chore: x'),
    });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'chore: x' } }) });
    assert.equal(result.decision, 'skip');
    assert.match(result.reason, /failing check/);
  });
});

test('an approval stamped with the legacy copilot-optional marker is still withdrawn', async () => {
  await withRoundsByType('docs:0', async () => {
    const core = makeCore();
    const reviews = [{
      id: 77, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' },
      body: 'Auto-approved: copilot-optional.\n\n<!-- pr-auto-approve:copilot-optional -->',
    }];
    const { github } = makeFakeGithub({
      reviewDecision: 'APPROVED', reviews, getPrImpl: getPrWithTitle('fix: code'),
    });
    const dismissed = [];
    github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); reviews[0].state = 'DISMISSED'; return { data: {} }; };
    await decide({ github, core, context: makeContext({ prOverrides: { title: 'fix: code' } }) });
    assert.equal(dismissed.length, 1);
  });
});

// -- bot-login misconfiguration and self-triggered runs ------------------

async function withBotLogin(value, fn) {
  const original = process.env.AUTO_APPROVE_BOT_LOGIN;
  if (value === undefined) delete process.env.AUTO_APPROVE_BOT_LOGIN;
  else process.env.AUTO_APPROVE_BOT_LOGIN = value;
  try {
    return await fn();
  } finally {
    process.env.AUTO_APPROVE_BOT_LOGIN = original;
  }
}

test('error: empty bot-login fails the job and names the variable', async () => {
  for (const value of ['', '   ', undefined]) {
    await withBotLogin(value, async () => {
      const core = makeCore();
      const failures = [];
      core.setFailed = (msg) => failures.push(msg);
      const { github, calls } = makeFakeGithub();
      const result = await decide({ github, context: makeContext(), core });
      assert.equal(result.decision, 'error');
      assert.match(result.reason, /PR_AUTO_APPROVE_BOT_LOGIN/);
      assert.equal(failures.length, 1);
      assert.equal(calls.createReview.length, 0);
    });
  }
});

test('skip: run triggered by the bot\'s own review', async () => {
  const core = makeCore();
  const ctx = makeContext();
  ctx.payload.review = { user: { login: 'axeptio-bot' }, state: 'approved' };
  const { github, calls } = makeFakeGithub();
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /bot's own review/);
  assert.equal(calls.createReview.length, 0);
});

test('a review by someone else still gets evaluated', async () => {
  const core = makeCore();
  const ctx = makeContext();
  ctx.payload.review = { user: { login: 'copilot-pull-request-reviewer[bot]' }, state: 'commented' };
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github, calls } = makeFakeGithub({
    reviews: [{ id: 1, state: 'COMMENTED', submitted_at: '2026-04-16T10:00:00Z', user: cp }],
    reviewComments: { 1: [] },
  });
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'approved', `got skip: ${result.reason}`);
  assert.equal(calls.createReview.length, 1);
});

// -- requestCopilotReview ------------------------------------------------

const COPILOT_ENV = { AUTO_APPROVE_ROUNDS_BY_TYPE: 'docs:0,default:3', AUTO_APPROVE_ROUNDS_THRESHOLD: '3' };

function requestSetup({ title, changedFiles, requestImpl }) {
  const { github } = makeFakeGithub({ changedFiles });
  const requested = [];
  github.rest.pulls.requestReviewers = async (a) => {
    if (requestImpl) return requestImpl(a);
    requested.push(a);
    return { data: {} };
  };
  const core = makeCore();
  const warnings = [];
  core.warning = (m) => warnings.push(m);
  const context = makeContext({ prOverrides: { title } });
  return { github, core, context, requested, warnings };
}

test('requestCopilotReview: docs-only PR of a type set to 0 does not request Copilot', async () => {
  const { github, core, context, requested } = requestSetup({ title: 'docs: fix typo', changedFiles: ['README.md'] });
  const out = await decide.requestCopilotReview({ github, core, context, env: COPILOT_ENV });
  assert.equal(out, 'skipped');
  assert.equal(requested.length, 0);
});

test('requestCopilotReview: type 0 touching code still requests Copilot', async () => {
  const { github, core, context, requested } = requestSetup({ title: 'docs: sneaky', changedFiles: ['README.md', 'src/app.js'] });
  const out = await decide.requestCopilotReview({ github, core, context, env: COPILOT_ENV });
  assert.equal(out, 'requested');
  assert.deepEqual(requested[0].reviewers, ['copilot-pull-request-reviewer[bot]']);
  assert.equal(requested[0].pull_number, 42);
});

test('requestCopilotReview: default type requests Copilot without listing files', async () => {
  const { github, core, context, requested } = requestSetup({ title: 'feat: thing', changedFiles: ['src/app.js'] });
  github.rest.repos.compareCommitsWithBasehead = async () => { throw new Error('listed files'); };
  const out = await decide.requestCopilotReview({ github, core, context, env: COPILOT_ENV });
  assert.equal(out, 'requested');
  assert.equal(requested.length, 1);
});

test('requestCopilotReview: the file listing is pinned to the event head SHA', async () => {
  const { github, core, context } = requestSetup({ title: 'docs: fix typo', changedFiles: ['README.md'] });
  const compared = [];
  const original = github.rest.repos.compareCommitsWithBasehead;
  github.rest.repos.compareCommitsWithBasehead = async (a) => { compared.push(a); return original(a); };
  await decide.requestCopilotReview({ github, core, context, env: COPILOT_ENV });
  assert.deepEqual(compared.map((c) => c.basehead), ['heads/develop...deadbeef']);
});

test('requestCopilotReview: an API error only warns', async () => {
  const { github, core, context, warnings } = requestSetup({
    title: 'feat: thing',
    changedFiles: ['src/app.js'],
    requestImpl: async () => { throw Object.assign(new Error('Validation Failed'), { status: 422 }); },
  });
  const out = await decide.requestCopilotReview({ github, core, context, env: COPILOT_ENV });
  assert.equal(out, 'error');
  assert.match(warnings[0], /could not request a Copilot review: 422 Validation Failed/);
});

// -- Transient API errors are retried (makeApiClient) ----------------------

test('makeApiClient puts the retry count in the retry options, not in request.retries', () => {
  const seen = [];
  const client = decide.makeApiClient((token, options) => { seen.push({ token, options }); return 'client'; }, 'tok');
  assert.equal(client, 'client');
  assert.deepEqual(seen, [{ token: 'tok', options: { retry: { enabled: true, retries: decide.API_RETRIES } } }]);
  assert.equal(decide.API_RETRIES, 3);
});

// github-script v9 hands the script a wrapped getOctokit (src/main.ts and
// src/create-configured-getoctokit.ts at the pinned SHA): with the `retries`
// input left at 0 its defaults are `retry: { enabled: false }` plus
// @actions/github's request defaults, merged under the caller's options, with
// the retry plugin always added. This rebuilds that wrapper around the real
// @actions/github and @octokit/plugin-retry (the versions github-script v9
// bundles), with a stub fetch and a 1 ms backoff unit instead of 1 s.
async function githubScriptGetOctokit(fetch) {
  const { getOctokit } = await import('@actions/github');
  const { retry } = await import('@octokit/plugin-retry');
  const defaults = { retry: { enabled: false, retryAfterBaseValue: 1 }, request: { fetch } };
  return (token, options = {}) => getOctokit(token, {
    ...defaults,
    ...options,
    request: { ...defaults.request, ...(options.request || {}) },
    retry: { ...defaults.retry, ...(options.retry || {}) },
  }, retry);
}

// A stub fetch that answers the approval POST from `answers` in turn (the last
// one repeats): a status code, or 'reset' for a dropped connection.
function approvalFetch(answers) {
  const posts = [];
  const fetch = async (url, init) => {
    assert.equal(init.method, 'POST');
    assert.match(String(url), /\/repos\/axeptio\/test-only-repo\/pulls\/42\/reviews$/);
    const answer = answers[Math.min(posts.length, answers.length - 1)];
    posts.push(answer);
    if (answer === 'reset') {
      throw Object.assign(new TypeError('fetch failed'), { cause: new Error('socket hang up') });
    }
    const body = answer === 200 ? { id: 999, state: 'APPROVED' } : { message: answer >= 500 ? 'Server Error' : 'Forbidden' };
    return new Response(JSON.stringify(body), { status: answer, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, posts };
}

async function approveThrough(answers) {
  const { fetch, posts } = approvalFetch(answers);
  const getOctokit = await githubScriptGetOctokit(fetch);
  const { github } = makeApprovableGithub();
  const botGithub = decide.makeApiClient(getOctokit, 'bot-pat');
  const result = await decide({ github, botGithub, core: makeCore(), context: makeContext() });
  return { result, posts };
}

test('a 502 on the approval is retried and the PR is approved', async () => {
  const { result, posts } = await approveThrough([502, 200]);
  assert.equal(result.decision, 'approved');
  assert.deepEqual(posts, [502, 200]);
});

test('a dropped connection on the approval is retried and the PR is approved', async () => {
  const { result, posts } = await approveThrough(['reset', 200]);
  assert.equal(result.decision, 'approved');
  assert.deepEqual(posts, ['reset', 200]);
});

test('a 5xx that persists through every retry still reports the API failure', async () => {
  const { result, posts } = await approveThrough([502]);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^approval API call failed: 502 /);
  assert.equal(posts.length, 1 + decide.API_RETRIES);
});

test('a 4xx on the approval is not retried', async () => {
  const { result, posts } = await approveThrough([403, 200]);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^approval API call failed: 403 /);
  assert.deepEqual(posts, [403]);
});

// Every github-script step builds its clients with makeApiClient and leaves the
// step's own `retries` input unset: that input retries 4xx too (see decide.js).
test('action.yml: every github-script step uses makeApiClient and no retries input', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const yml = fs.readFileSync(path.join(__dirname, '..', '..', 'action.yml'), 'utf8');
  const steps = yml.split(/\n {4}- name: /).slice(1).filter((s) => s.includes('actions/github-script@'));
  assert.equal(steps.length, 3);
  for (const step of steps) {
    const name = step.split('\n')[0];
    assert.match(step, /makeApiClient\(getOctokit, process\.env\.AUTO_APPROVE_GITHUB_TOKEN\)/, name);
    assert.match(step, /AUTO_APPROVE_GITHUB_TOKEN: \$\{\{ inputs\.github-token \}\}/, name);
    assert.doesNotMatch(step, /^\s+retries:/m, name);
    assert.doesNotMatch(step, /\bgithub\.(rest|graphql|paginate)\b/, name);
  }
});

// A retried approval POST can leave two bot approvals of the head: GitHub saved
// the first attempt but answered 502. Withdrawing after a mid-approval change
// must take back both, not only the review the POST finally returned.
function makeTwinApprovalGithub({ listReviewsImpl } = {}) {
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const bot = { login: 'axeptio-bot', type: 'User' };
  let gets = 0;
  const copilotReviews = [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp }));
  const { github } = makeFakeGithub({
    reviews: copilotReviews,
    getPrImpl: (num) => {
      const { data } = getPrWithTitle('docs: x')(num);
      return { data: { ...data, base: { ref: gets++ === 0 ? 'develop' : 'main' } } };
    },
  });
  let lists = 0;
  const original = github.rest.pulls.listReviews;
  github.rest.pulls.listReviews = async (a) => {
    lists += 1;
    if (listReviewsImpl) return listReviewsImpl(lists, original, a);
    // After the approval, the list holds the twin (998), the returned approval
    // (999), an older bot approval of another commit, and a dismissed one.
    if (lists === 1) return original(a);
    const { data } = await original(a);
    return { data: data.concat([
      { id: 997, state: 'APPROVED', commit_id: 'oldsha', user: bot },
      { id: 996, state: 'DISMISSED', commit_id: 'deadbeef', user: bot },
      { id: 998, state: 'APPROVED', commit_id: 'deadbeef', user: bot },
      { id: 999, state: 'APPROVED', commit_id: 'deadbeef', user: bot },
    ]) };
  };
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
  return { github, dismissed };
}

test('a change while approving withdraws a duplicate approval of the head too', async () => {
  const { github, dismissed } = makeTwinApprovalGithub();
  const result = await decide({ github, core: makeCore(), context: makeContext({ prOverrides: { title: 'docs: x' } }) });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'PR head, base, title or draft state changed while approving; approval withdrawn');
  assert.deepEqual(dismissed.map((d) => d.review_id), [999, 998]);
  assert.ok(dismissed.every((d) => d.message === 'Withdrawn: PR head, base, title or draft state changed while approving.'));
});

test('a change while approving fails the job if the reviews cannot be listed to find a duplicate', async () => {
  const { github, dismissed } = makeTwinApprovalGithub({
    listReviewsImpl: (n, original, a) => {
      if (n === 1) return original(a);
      throw Object.assign(new Error('Server Error'), { status: 502 });
    },
  });
  const core = makeCore();
  const failed = [];
  core.setFailed = (m) => failed.push(m);
  const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'docs: x' } }) });
  assert.equal(result.decision, 'error');
  assert.equal(result.reason, 'approved, then PR head, base, title or draft state changed while approving, and the reviews could not be listed to find a duplicate approval: 502 Server Error');
  assert.deepEqual(failed, [result.reason]);
  assert.deepEqual(dismissed.map((d) => d.review_id), [999]);
});

test('a change while approving fails the job if a duplicate approval cannot be withdrawn', async () => {
  const { github, dismissed } = makeTwinApprovalGithub();
  github.rest.pulls.dismissReview = async (a) => {
    if (a.review_id === 998) throw Object.assign(new Error('Server Error'), { status: 502 });
    dismissed.push(a);
    return { data: {} };
  };
  const result = await decide({ github, core: makeCore(), context: makeContext({ prOverrides: { title: 'docs: x' } }) });
  assert.equal(result.decision, 'error');
  assert.equal(result.reason, 'approved, then PR head, base, title or draft state changed while approving, and the approval could not be withdrawn (review 998): 502 Server Error');
  assert.deepEqual(dismissed.map((d) => d.review_id), [999]);
});

// A failed withdrawal must not stop the others: a retried dismissal that GitHub
// saved can answer 422, and the twin would otherwise stay.
test('a change while approving still withdraws the duplicate when the returned approval fails to', async () => {
  const { github } = makeTwinApprovalGithub();
  const tried = [];
  github.rest.pulls.dismissReview = async (a) => {
    tried.push(a.review_id);
    if (a.review_id === 999) throw Object.assign(new Error('Can not dismiss a dismissed review'), { status: 422 });
    return { data: {} };
  };
  const result = await decide({ github, core: makeCore(), context: makeContext({ prOverrides: { title: 'docs: x' } }) });
  assert.equal(result.decision, 'error');
  assert.equal(result.reason, 'approved, then PR head, base, title or draft state changed while approving, and the approval could not be withdrawn (review 999): 422 Can not dismiss a dismissed review');
  assert.deepEqual(tried, [999, 998]);
});

// GitHub can save an approval yet answer 5xx to the last attempt. The action
// then finds the saved approval and goes on as if the call had returned it.
function makeSavedApprovalGithub({ saved = true, listFails = false, baseChanges = false } = {}) {
  const bot = { login: 'axeptio-bot', type: 'User' };
  const { github, calls } = makeApprovableGithub();
  if (baseChanges) {
    let gets = 0;
    const getPr = github.rest.pulls.get;
    github.rest.pulls.get = async (a) => {
      const { data } = await getPr(a);
      return { data: { ...data, base: { ref: gets++ === 0 ? 'develop' : 'main' } } };
    };
  }
  let posted = false;
  github.rest.pulls.createReview = async (args) => {
    calls.createReview.push(args);
    posted = true;
    throw Object.assign(new Error('Server Error'), { status: 502 });
  };
  const listReviews = github.rest.pulls.listReviews;
  github.rest.pulls.listReviews = async (a) => {
    const { data } = await listReviews(a);
    if (!posted) return { data };
    if (listFails) throw Object.assign(new Error('Bad Gateway'), { status: 502 });
    return { data: saved ? data.concat([{ id: 555, state: 'APPROVED', commit_id: 'deadbeef', user: bot }]) : data };
  };
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
  return { github, dismissed };
}

test('an approval call that fails after GitHub saved the approval reads as approved', async () => {
  const { github, dismissed } = makeSavedApprovalGithub();
  const core = makeCore();
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'approved');
  assert.deepEqual(dismissed, []);
  assert.match(core.warnings.join('\n'), /approval API call failed: 502 Server Error, but GitHub saved the approval \(review 555\)/);
});

test('an approval saved despite a failed call is withdrawn if the PR changed while approving', async () => {
  const { github, dismissed } = makeSavedApprovalGithub({ baseChanges: true });
  const result = await decide({ github, core: makeCore(), context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'PR head, base, title or draft state changed while approving; approval withdrawn');
  assert.deepEqual(dismissed.map((d) => d.review_id), [555]);
});

test('an approval call that failed with nothing saved is a plain skip', async () => {
  const { github } = makeSavedApprovalGithub({ saved: false });
  const result = await decide({ github, core: makeCore(), context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'approval API call failed: 502 Server Error');
});

test('an approval call that failed, when the reviews cannot be listed, says so', async () => {
  const { github } = makeSavedApprovalGithub({ listFails: true });
  const result = await decide({ github, core: makeCore(), context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'approval API call failed: 502 Server Error; could not list the reviews to check whether it was saved: 502 Bad Gateway');
});

// -- Protected paths ------------------------------------------------------

// Sets each variable for the duration of fn, restoring the previous value.
async function withEnv(vars, fn) {
  const original = {};
  for (const [k, v] of Object.entries(vars)) {
    original[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('getProtectedPaths trims and drops empty globs', () => {
  assert.deepEqual(decide.getProtectedPaths({ AUTO_APPROVE_PROTECTED_PATHS: ' rules/** , ,.strspc/**,' }), ['rules/**', '.strspc/**']);
  assert.deepEqual(decide.getProtectedPaths({}), []);
});

test('getProtectedPathsMode: empty means manual without a warning', () => {
  const warned = [];
  assert.equal(decide.getProtectedPathsMode({ AUTO_APPROVE_PROTECTED_PATHS_MODE: '' }, (m) => warned.push(m)), 'manual');
  assert.equal(decide.getProtectedPathsMode({}, (m) => warned.push(m)), 'manual');
  assert.equal(warned.length, 0);
});

test('getProtectedPathsMode: an unknown mode means manual with a warning', () => {
  const warned = [];
  assert.equal(decide.getProtectedPathsMode({ AUTO_APPROVE_PROTECTED_PATHS_MODE: 'yolo' }, (m) => warned.push(m)), 'manual');
  assert.equal(warned.length, 1);
  assert.match(warned[0], /yolo/);
});

test('getProtectedPathsMode: spacing and case do not change the mode', () => {
  assert.equal(decide.getProtectedPathsMode({ AUTO_APPROVE_PROTECTED_PATHS_MODE: ' Allowlist ' }), 'allowlist');
  assert.equal(decide.getProtectedPathsMode({ AUTO_APPROVE_PROTECTED_PATHS_MODE: 'APPROVE' }), 'approve');
});

test('getProtectedPathsAllowed: spacing and case are forgiven, @ is not', () => {
  assert.deepEqual([...decide.getProtectedPathsAllowed({ AUTO_APPROVE_PROTECTED_PATHS_ALLOWED: ' Alice, ,bob,@carol' })], ['alice', 'bob', '@carol']);
});

test('firstProtectedMatch returns the first match, or null', () => {
  const globs = ['rules/**', '.strspc/**'];
  assert.equal(decide.firstProtectedMatch(['src/a.js', 'rules/APPROVE.json'], globs), 'rules/APPROVE.json');
  assert.equal(decide.firstProtectedMatch(['.strspc/config.yaml'], globs), '.strspc/config.yaml');
  assert.equal(decide.firstProtectedMatch(['rulesets/a.json', 'src/rules/a.json'], globs), null);
  assert.equal(decide.firstProtectedMatch([], globs), null);
  assert.equal(decide.firstProtectedMatch(['rules/a.json'], []), null);
});

const PROTECTED = { AUTO_APPROVE_PROTECTED_PATHS: 'rules/**,.strspc/**' };
const MANUAL = { ...PROTECTED, AUTO_APPROVE_PROTECTED_PATHS_MODE: 'manual' };
const BUILTIN_NOTE = 'built-in workflow protection; set protected-paths-workflows to off to opt out';
const BUILTIN_REFUSAL = (file, mode = 'manual') =>
  `protected path '${file}' changed (${BUILTIN_NOTE}); protected-paths-mode is ${mode}`;
const WORKFLOWS_OFF = { AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS: 'off' };
const MANUAL_REFUSAL = "protected path 'rules/APPROVE.json' changed; protected-paths-mode is manual";
const CANNOT_LIST = (mode = 'manual') => `changed files cannot be completely listed; protected-paths-mode is ${mode}`;
const NO_MERGE_BASE = (mode = 'manual') =>
  `the comparison reported no merge base, so the changed files cannot be re-verified; protected-paths-mode is ${mode}`;
const REWRITTEN = 'base develop was rewritten (merge base mb000001 -> mb000002) during evaluation; the next run re-evaluates the diff';

// A compare response with these files, whose merge base is bases[n - 1] on the
// nth call (the last one repeating).
function compareSequence(files, bases = ['mb000001'], extra = {}) {
  return (_, n) => ({
    data: {
      merge_base_commit: { sha: bases[Math.min(n, bases.length) - 1] },
      files: files.map((f) => (typeof f === 'string' ? { filename: f } : f)),
      ...extra,
    },
  });
}

const forbidden = () => Object.assign(new Error('Resource not accessible by integration'), {
  status: 403,
  request: { method: 'GET', url: 'https://api.github.com/repos/axeptio/test-only-repo/compare/heads%2Fdevelop...deadbeef' },
});

// Two bot approvals, one stamped and one not, plus two that are not ours to touch.
const BOT_AND_HUMAN_APPROVALS = [
  { id: 70, state: 'APPROVED', submitted_at: '2026-04-15T07:00:00Z', user: { login: 'axeptio-bot' },
    body: 'Auto-approved: copilot-clean.' },
  { id: 71, state: 'APPROVED', submitted_at: '2026-04-15T08:00:00Z', user: { login: 'axeptio-bot' },
    body: 'Auto-approved: copilot-optional.\n\n<!-- pr-auto-approve:threshold=0 -->' },
  { id: 72, state: 'DISMISSED', submitted_at: '2026-04-15T09:00:00Z', user: { login: 'axeptio-bot' },
    body: 'Auto-approved: copilot-clean.' },
  { id: 73, state: 'APPROVED', submitted_at: '2026-04-15T10:00:00Z', user: { login: 'someone-else' } },
];

async function runProtected(env, opts = {}, contextOpts = {}) {
  return withEnv(env, async () => {
    const core = makeCore();
    const failures = [];
    core.setFailed = (m) => failures.push(m);
    const { github, calls } = makeApprovableGithub(opts);
    if (opts.patch) opts.patch(github);
    const result = await decide({ github, core, context: makeContext(contextOpts) });
    return { result, calls, core, failures, github };
  });
}

test('protected paths: unset, with the built-in off, makes no comparison', async () => {
  const { result, calls } = await runProtected(WORKFLOWS_OFF, { changedFiles: ['rules/APPROVE.json'] });
  assert.equal(result.decision, 'approved', result.reason);
  assert.equal(calls.compare.length, 0);
});

test('protected paths: approve makes no comparison', async () => {
  const { result, calls } = await runProtected(
    { ...PROTECTED, AUTO_APPROVE_PROTECTED_PATHS_MODE: 'approve' }, { changedFiles: ['rules/APPROVE.json'] });
  assert.equal(result.decision, 'approved', result.reason);
  assert.equal(calls.compare.length, 0);
});

test('protected paths: manual refuses a matching file', async () => {
  const { result, calls } = await runProtected(MANUAL, { changedFiles: ['rules/APPROVE.json'] });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, MANUAL_REFUSAL);
  assert.equal(calls.createReview.length, 0);
});

test('protected paths: an empty mode behaves as manual', async () => {
  const { result, core } = await runProtected(
    { ...PROTECTED, AUTO_APPROVE_PROTECTED_PATHS_MODE: '' }, { changedFiles: ['rules/APPROVE.json'] });
  assert.equal(result.reason, MANUAL_REFUSAL);
  assert.equal(core.warnings.length, 0);
});

test('protected paths: an unknown mode behaves as manual and warns', async () => {
  const { result, core } = await runProtected(
    { ...PROTECTED, AUTO_APPROVE_PROTECTED_PATHS_MODE: 'yolo' }, { changedFiles: ['rules/APPROVE.json'] });
  assert.equal(result.reason, MANUAL_REFUSAL);
  assert.equal(core.warnings.length, 1);
  assert.match(core.warnings[0], /yolo/);
});

test('protected paths: a file outside the globs gets normal rules', async () => {
  const { result } = await runProtected(MANUAL, { changedFiles: ['src/a.js'] });
  assert.equal(result.decision, 'approved', result.reason);
});

test('protected paths: an empty file list is not a match', async () => {
  const { result } = await runProtected(MANUAL, { changedFiles: [] });
  assert.equal(result.decision, 'approved', result.reason);
});

test('protected paths: a rename out of a protected path matches', async () => {
  const { result } = await runProtected(MANUAL, {
    compareImpl: compareSequence([{ filename: 'src/a.js', previous_filename: 'rules/old.json' }]),
  });
  assert.equal(result.reason, "protected path 'rules/old.json' changed; protected-paths-mode is manual");
});

test('protected paths: a rename into a protected path matches', async () => {
  const { result } = await runProtected(MANUAL, {
    compareImpl: compareSequence([{ filename: 'rules/new.json', previous_filename: 'src/a.js' }]),
  });
  assert.equal(result.reason, "protected path 'rules/new.json' changed; protected-paths-mode is manual");
});

test('protected paths: a 300-file list waits', async () => {
  const files = Array.from({ length: 300 }, (_, i) => `src/${i}.js`);
  const { result } = await runProtected(MANUAL, { changedFiles: files });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, CANNOT_LIST());
});

test('protected paths: a response with no files waits', async () => {
  const { result } = await runProtected(MANUAL, {
    compareImpl: () => ({ data: { merge_base_commit: { sha: 'mb000001' } } }),
  });
  assert.equal(result.reason, CANNOT_LIST());
});

test('protected paths: no merge base waits', async () => {
  const { result } = await runProtected(MANUAL, {
    compareImpl: () => ({ data: { files: [{ filename: 'src/a.js' }] } }),
  });
  assert.equal(result.reason, NO_MERGE_BASE());
});

test('protected paths: a refusal beats 3-rounds', async () => {
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { result, calls } = await runProtected(MANUAL, {
    changedFiles: ['rules/APPROVE.json'],
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-1${id}T10:00:00Z`, user: cp })),
    reviewComments: { 1: [{ id: 10 }], 2: [{ id: 11 }], 3: [{ id: 12 }] },
  });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, MANUAL_REFUSAL);
  assert.equal(calls.createReview.length, 0);
});

test('protected paths: a refusal beats rounds-by-type 0', async () => {
  const { result, calls } = await runProtected(
    { ...MANUAL, AUTO_APPROVE_ROUNDS_BY_TYPE: 'chore:0', AUTO_APPROVE_COPILOT_OPTIONAL_PATHS: 'rules/**' },
    { changedFiles: ['rules/APPROVE.json'], reviews: [], getPrImpl: getPrWithTitle('chore: x') },
    { prOverrides: { title: 'chore: x' } },
  );
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, MANUAL_REFUSAL);
  assert.equal(calls.createReview.length, 0);
});

test('protected paths: a base rewritten before approving does not approve a no-match', async () => {
  const { result, calls } = await runProtected(MANUAL, {
    compareImpl: compareSequence(['src/a.js'], ['mb000001', 'mb000002']),
  });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, REWRITTEN);
  assert.equal(calls.createReview.length, 0);
});

test('protected paths: a base rewritten while approving withdraws a no-match approval', async () => {
  const { result, calls } = await runProtected(MANUAL, {
    compareImpl: compareSequence(['src/a.js'], ['mb000001', 'mb000001', 'mb000002']),
  });
  assert.equal(calls.createReview.length, 1);
  assert.equal(calls.dismiss[0].review_id, 999);
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /while approving; approval withdrawn$/);
});

test('protected paths: a relaxed type reuses the comparison', async () => {
  const { result, calls } = await runProtected(
    { ...MANUAL, AUTO_APPROVE_ROUNDS_BY_TYPE: 'docs:0' },
    { changedFiles: ['README.md'], reviews: [], getPrImpl: getPrWithTitle('docs: x') },
    { prOverrides: { title: 'docs: x' } },
  );
  assert.equal(result.decision, 'approved', result.reason);
  // One shared listing, then the two re-verifications around the approval.
  assert.equal(calls.compare.length, 3);
});

// -- Built-in workflow protection (protected-paths-workflows)
//
// A check from a `pull_request` workflow runs the definition on the PR's own
// head, so a PR editing .github/workflows/** or .github/actions/** can rewrite
// the checks this action counts. Those globs are protected by default, under
// the same mode and allowlist as protected-paths; only 'off' removes them.

test('getProtectedPathsWorkflows: only off or false turns the built-in off', () => {
  for (const v of [undefined, '', 'on', 'true', ' On ']) {
    const warned = [];
    const env = v === undefined ? {} : { AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS: v };
    assert.equal(decide.getProtectedPathsWorkflows(env, (m) => warned.push(m)), true, String(v));
    assert.equal(warned.length, 0, String(v));
  }
  for (const v of ['off', ' OFF ', 'Off', 'false', 'FALSE']) {
    assert.equal(decide.getProtectedPathsWorkflows({ AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS: v }), false, v);
  }
});

test('getProtectedPathsWorkflows: an unknown value keeps it on and warns', () => {
  const warned = [];
  assert.equal(decide.getProtectedPathsWorkflows({ AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS: 'of' }, (m) => warned.push(m)), true);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /'of'/);
});

test('built-in: an edited workflow waits with protected-paths unset', async () => {
  const { result, calls } = await runProtected({}, { changedFiles: ['.github/workflows/ci.yml'] });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, BUILTIN_REFUSAL('.github/workflows/ci.yml'));
  assert.equal(calls.createReview.length, 0);
});

test('built-in: a deleted workflow waits', async () => {
  const { result } = await runProtected({}, {
    compareImpl: compareSequence([{ filename: '.github/workflows/ci.yml', status: 'removed' }]),
  });
  assert.equal(result.reason, BUILTIN_REFUSAL('.github/workflows/ci.yml'));
});

test('built-in: a workflow renamed out of .github/workflows waits', async () => {
  const { result } = await runProtected({}, {
    compareImpl: compareSequence([{ filename: 'old/ci.yml', previous_filename: '.github/workflows/ci.yml' }]),
  });
  assert.equal(result.reason, BUILTIN_REFUSAL('.github/workflows/ci.yml'));
});

test('built-in: a local action waits', async () => {
  const { result } = await runProtected({}, { changedFiles: ['src/a.js', '.github/actions/setup/action.yml'] });
  assert.equal(result.reason, BUILTIN_REFUSAL('.github/actions/setup/action.yml'));
});

test('built-in: other files get normal rules, after one comparison', async () => {
  const { result, calls } = await runProtected({}, { changedFiles: ['src/a.js', '.github/dependabot.yml'] });
  assert.equal(result.decision, 'approved', result.reason);
  assert.ok(calls.compare.length >= 1);
});

test('built-in: off makes no comparison and approves a workflow edit', async () => {
  const { result, calls } = await runProtected(WORKFLOWS_OFF, { changedFiles: ['.github/workflows/ci.yml'] });
  assert.equal(result.decision, 'approved', result.reason);
  assert.equal(calls.compare.length, 0);
});

test('built-in: an unknown value keeps it on and warns', async () => {
  const { result, core } = await runProtected(
    { AUTO_APPROVE_PROTECTED_PATHS_WORKFLOWS: 'no' }, { changedFiles: ['.github/workflows/ci.yml'] });
  assert.equal(result.reason, BUILTIN_REFUSAL('.github/workflows/ci.yml'));
  assert.equal(core.warnings.length, 1);
  assert.match(core.warnings[0], /protected-paths-workflows/);
});

test('built-in: off leaves the configured globs in force', async () => {
  const { result } = await runProtected({ ...MANUAL, ...WORKFLOWS_OFF }, { changedFiles: ['rules/APPROVE.json'] });
  assert.equal(result.reason, MANUAL_REFUSAL);
});

test('built-in: adds to configured globs, and a configured match reads as configured', async () => {
  const wf = await runProtected(MANUAL, { changedFiles: ['.github/workflows/ci.yml'] });
  assert.equal(wf.result.reason, BUILTIN_REFUSAL('.github/workflows/ci.yml'));
  const own = await runProtected(
    { ...MANUAL, AUTO_APPROVE_PROTECTED_PATHS: '.github/**' }, { changedFiles: ['.github/workflows/ci.yml'] });
  assert.equal(own.result.reason, "protected path '.github/workflows/ci.yml' changed; protected-paths-mode is manual");
});

test('built-in: mode approve applies the normal rules to it too', async () => {
  const { result, calls } = await runProtected(
    { AUTO_APPROVE_PROTECTED_PATHS_MODE: 'approve' }, { changedFiles: ['.github/workflows/ci.yml'] });
  assert.equal(result.decision, 'approved', result.reason);
  assert.equal(calls.compare.length, 0);
});

const partyCommit = (login) => ({ sha: 'a1', author: { login }, committer: { login } });

test('built-in: allowlist lets every allowed party through', async () => {
  const env = { AUTO_APPROVE_PROTECTED_PATHS_MODE: 'allowlist', AUTO_APPROVE_PROTECTED_PATHS_ALLOWED: 'someone,alice' };
  const ok = await runProtected(env, { changedFiles: ['.github/workflows/ci.yml'], commits: [partyCommit('alice')] });
  assert.equal(ok.result.decision, 'approved', ok.result.reason);
  const no = await runProtected(env, { changedFiles: ['.github/workflows/ci.yml'], commits: [partyCommit('bob')] });
  assert.equal(no.result.reason,
    `${BUILTIN_REFUSAL('.github/workflows/ci.yml', 'allowlist')} and party 'bob' is not on protected-paths-allowed`);
});

test('built-in: a PR whose files cannot be listed waits, and says why', async () => {
  const files = Array.from({ length: 300 }, (_, i) => `src/${i}.js`);
  const { result } = await runProtected({}, { changedFiles: files });
  assert.equal(result.reason, `changed files cannot be completely listed (${BUILTIN_NOTE}); protected-paths-mode is manual`);
});

test('built-in: no merge base waits, and says why', async () => {
  const { result } = await runProtected({}, {
    compareImpl: () => ({ data: { files: [{ filename: 'src/a.js' }] } }),
  });
  assert.equal(result.reason,
    `the comparison reported no merge base, so the changed files cannot be re-verified (${BUILTIN_NOTE}); protected-paths-mode is manual`);
});

test('built-in: a refusal withdraws bot approvals', async () => {
  const { result, calls } = await runProtected({}, {
    changedFiles: ['.github/workflows/ci.yml'], reviews: BOT_AND_HUMAN_APPROVALS,
  });
  assert.deepEqual(calls.dismiss.map((d) => d.review_id), [70, 71]);
  assert.equal(calls.dismiss[0].message, `Withdrawn: ${BUILTIN_REFUSAL('.github/workflows/ci.yml')}.`);
  assert.equal(result.decision, 'skip');
});

// -- Withdrawal

test('protected paths: a refusal withdraws stamped and unstamped bot approvals only', async () => {
  const { result, calls } = await runProtected(MANUAL, {
    changedFiles: ['rules/APPROVE.json'], reviews: BOT_AND_HUMAN_APPROVALS,
  });
  assert.deepEqual(calls.dismiss.map((d) => d.review_id), [70, 71]);
  assert.equal(calls.dismiss[0].message, `Withdrawn: ${MANUAL_REFUSAL}.`);
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, MANUAL_REFUSAL);
});

test('protected paths: normal rules leave a bot approval alone', async () => {
  const { calls } = await runProtected(MANUAL, {
    changedFiles: ['src/a.js'], reviews: [...BOT_AND_HUMAN_APPROVALS.slice(0, 1)],
  });
  assert.equal(calls.dismiss.length, 0);
});

test('protected paths: a failed comparison withdraws and then reports', async () => {
  const { result, calls } = await runProtected(MANUAL, {
    reviews: BOT_AND_HUMAN_APPROVALS,
    compareImpl: () => { throw forbidden(); },
  });
  assert.deepEqual(calls.dismiss.map((d) => d.review_id), [70, 71]);
  assert.equal(
    calls.dismiss[0].message,
    'Withdrawn: the changed files of deadbeef could not be checked against protected-paths (403 Resource not accessible by integration).',
  );
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^evaluation failed: 403 GET /);
  assert.equal(calls.createReview.length, 0);
});

test('protected paths: a failed review listing fails the job', async () => {
  const { result, calls, failures } = await runProtected(MANUAL, {
    changedFiles: ['rules/APPROVE.json'],
    patch: (github) => {
      github.rest.pulls.listReviews = async () => { throw Object.assign(new Error('boom'), { status: 500 }); };
    },
  });
  assert.equal(result.decision, 'error');
  assert.equal(
    result.reason,
    "could not list the PR's reviews, so a bot approval on a protected path cannot be found and withdrawn: 500 boom",
  );
  assert.equal(failures.length, 1);
  assert.equal(calls.createReview.length, 0);
});

test('protected paths: a failed dismissal fails the job', async () => {
  const { result, failures } = await runProtected(MANUAL, {
    changedFiles: ['rules/APPROVE.json'],
    reviews: BOT_AND_HUMAN_APPROVALS.slice(0, 1),
    patch: (github) => {
      github.rest.pulls.dismissReview = async () => { throw Object.assign(new Error('boom'), { status: 500 }); };
    },
  });
  assert.equal(result.decision, 'error');
  assert.match(result.reason, /^could not withdraw the stale approval \(review 70\): 500 boom$/);
  assert.equal(failures.length, 1);
});

test('protected paths: a failed dismissal still tries every other bot approval', async () => {
  const attempted = [];
  const { result, failures } = await runProtected(MANUAL, {
    changedFiles: ['rules/APPROVE.json'],
    reviews: BOT_AND_HUMAN_APPROVALS,
    patch: (github) => {
      github.rest.pulls.dismissReview = async (a) => {
        attempted.push(a.review_id);
        if (a.review_id === 70) throw Object.assign(new Error('boom'), { status: 500 });
        return { data: {} };
      };
    },
  });
  assert.deepEqual(attempted, [70, 71]);
  assert.equal(result.decision, 'error');
  assert.match(result.reason, /^could not withdraw the stale approval \(review 70\): 500 boom$/);
  assert.equal(failures.length, 1);
});

test('protected paths: a refused dismissal falls back to the workflow token', async () => {
  await withEnv(MANUAL, async () => {
    const { github, calls } = makeApprovableGithub({
      changedFiles: ['rules/APPROVE.json'], reviews: BOT_AND_HUMAN_APPROVALS.slice(0, 1),
    });
    const botGithub = { rest: { pulls: {
      ...github.rest.pulls,
      dismissReview: async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); },
    } } };
    const result = await decide({ github, botGithub, core: makeCore(), context: makeContext() });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, MANUAL_REFUSAL);
    assert.equal(calls.dismiss.length, 1);
  });
});

// -- allowlist

const ALLOWLIST = (allowed) => ({
  ...PROTECTED, AUTO_APPROVE_PROTECTED_PATHS_MODE: 'allowlist', AUTO_APPROVE_PROTECTED_PATHS_ALLOWED: allowed,
});
const commit = (sha, author, committer = author) => ({
  sha, author: author && { login: author }, committer: committer && { login: committer },
});
const ALLOWLIST_REFUSAL = "protected path 'rules/APPROVE.json' changed; protected-paths-mode is allowlist and ";
const commitPages = (calls) => calls.compare.filter((c) => c.per_page === 100);

async function runAllowlist(allowed, opts = {}, contextOpts = {}) {
  return runProtected(ALLOWLIST(allowed), { changedFiles: ['rules/APPROVE.json'], ...opts }, contextOpts);
}

test('allowlist: every party allowed gets normal rules', async () => {
  const { result } = await runAllowlist('someone,alice', { commits: [commit('a1', 'alice')] });
  assert.equal(result.decision, 'approved', result.reason);
});

test('allowlist: a PR author not allowed waits', async () => {
  const { result } = await runAllowlist('alice', { commits: [commit('a1', 'alice')] });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}party 'someone' is not on protected-paths-allowed`);
});

test('allowlist: a commit author not allowed waits', async () => {
  const { result } = await runAllowlist('someone', { commits: [commit('a1', 'bob', 'someone')] });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}party 'bob' is not on protected-paths-allowed`);
});

test('allowlist: a committer not allowed waits', async () => {
  const { result } = await runAllowlist('someone,alice', { commits: [commit('a1', 'alice', 'bob')] });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}party 'bob' is not on protected-paths-allowed`);
});

test('allowlist: a null author waits', async () => {
  const { result } = await runAllowlist('someone', { commits: [commit('abcdef012', null, 'someone')] });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}commit abcdef01 has an author or committer with no GitHub account`);
});

test('allowlist: a null committer waits', async () => {
  const { result } = await runAllowlist('someone', { commits: [commit('abcdef012', 'someone', null)] });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}commit abcdef01 has an author or committer with no GitHub account`);
});

test('allowlist: a web-flow committer is ignored', async () => {
  const { result } = await runAllowlist('someone,alice', { commits: [commit('a1', 'alice', 'web-flow')] });
  assert.equal(result.decision, 'approved', result.reason);
});

test('allowlist: a web-flow author is a party', async () => {
  const { result } = await runAllowlist('someone', { commits: [commit('a1', 'web-flow', 'someone')] });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}party 'web-flow' is not on protected-paths-allowed`);
});

test('allowlist: logins compare case-insensitively', async () => {
  const { result } = await runAllowlist('SOMEONE,ALICE', { commits: [commit('a1', 'Alice')] });
  assert.equal(result.decision, 'approved', result.reason);
});

test('allowlist: an @ in the list does not match', async () => {
  const { result } = await runAllowlist('@someone');
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}party 'someone' is not on protected-paths-allowed`);
});

test('allowlist: an empty list allows nobody', async () => {
  const { result } = await runAllowlist('');
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}party 'someone' is not on protected-paths-allowed`);
});

test('allowlist: a PR with no author account waits', async () => {
  const { result } = await runAllowlist('someone', {}, { prOverrides: { user: null } });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}the PR has no author account`);
});

test('allowlist: over 250 commits waits without paging', async () => {
  const { result, calls } = await runAllowlist('someone', { totalCommits: 251 });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}the PR has 251 commits, more than the 250 that can be checked`);
  assert.equal(commitPages(calls).length, 0);
});

test('allowlist: 250 commits are read across pages', async () => {
  const commits = Array.from({ length: 250 }, (_, i) => commit(`c${i}`, 'someone'));
  const { result, calls } = await runAllowlist('someone', { commits });
  assert.equal(result.decision, 'approved', result.reason);
  assert.deepEqual(commitPages(calls).map((c) => c.page), [1, 2, 3]);
});

test('allowlist: a short commit list waits', async () => {
  const commits = [1, 2, 3].map((i) => commit(`c${i}`, 'someone'));
  const { result } = await runAllowlist('someone', { commits, totalCommits: 5 });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}the comparison returned 3 of 5 commits`);
});

test('allowlist: repeated commits across pages do not stand in for unread ones', async () => {
  // A page that ignores `page` answers the same commit every time.
  const { result } = await runAllowlist('someone', {
    compareImpl: (args) => ({
      data: {
        merge_base_commit: { sha: 'mb000001' },
        files: [{ filename: 'rules/APPROVE.json' }],
        total_commits: 2,
        commits: args.per_page === 100 ? [commit('a1', 'someone')] : [],
      },
    }),
  });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}the comparison returned 1 of 2 commits`);
});

test('allowlist: a comparison with no commits waits', async () => {
  const { result } = await runAllowlist('someone', { totalCommits: 0 });
  assert.equal(result.reason, `${ALLOWLIST_REFUSAL}the comparison reported no commits`);
});

test('allowlist: a file outside the globs reads no commits', async () => {
  const { result, calls } = await runAllowlist('alice', { changedFiles: ['src/a.js'] });
  assert.equal(result.decision, 'approved', result.reason);
  assert.equal(commitPages(calls).length, 0);
});

test('allowlist: a 300-file list waits with every party allowed', async () => {
  const files = Array.from({ length: 300 }, (_, i) => `rules/${i}.json`);
  const { result } = await runAllowlist('someone', { changedFiles: files });
  assert.equal(result.reason, CANNOT_LIST('allowlist'));
});

test('allowlist: no merge base waits with every party allowed', async () => {
  const { result } = await runAllowlist('someone', {
    compareImpl: () => ({ data: { files: [{ filename: 'rules/APPROVE.json' }], total_commits: 0, commits: [] } }),
  });
  assert.equal(result.reason, NO_MERGE_BASE('allowlist'));
});

test('allowlist: a failed comparison reports with every party allowed', async () => {
  const { result, calls } = await runAllowlist('someone', { compareImpl: () => { throw forbidden(); } });
  assert.match(result.reason, /^evaluation failed: 403/);
  assert.equal(calls.createReview.length, 0);
});

test('allowlist: a failed commit page withdraws and then reports', async () => {
  const listing = compareSequence(['rules/APPROVE.json'], ['mb000001'], { total_commits: 1, commits: [] });
  const { result, calls } = await runAllowlist('someone', {
    reviews: BOT_AND_HUMAN_APPROVALS.slice(0, 1),
    compareImpl: (args, n) => { if (args.per_page === 100) throw forbidden(); return listing(args, n); },
  });
  assert.equal(calls.dismiss.length, 1);
  assert.match(result.reason, /^evaluation failed:/);
  assert.equal(calls.createReview.length, 0);
});

test('allowlist: a base rewritten before approving does not approve', async () => {
  const { result, calls } = await runAllowlist('someone', {
    compareImpl: (args, n) => ({
      data: {
        merge_base_commit: { sha: n === 1 ? 'mb000001' : 'mb000002' },
        files: [{ filename: 'rules/APPROVE.json' }],
        total_commits: 1,
        commits: args.per_page === 100 ? [commit('a1', 'someone')] : [],
      },
    }),
  });
  assert.equal(result.reason, REWRITTEN);
  assert.equal(calls.createReview.length, 0);
});

test('allowlist: a pass still needs the normal rules', async () => {
  const { result } = await runAllowlist('someone', {
    commits: [commit('a1', 'someone')],
    checkRuns: [{ ...DEFAULT_CHECK_RUNS[0], conclusion: 'failure' }],
  });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^failing check: /);
});

// -- Sweep ------------------------------------------------------------------
// A schedule or workflow_dispatch run carries no PR: it evaluates every open PR
// the caller's `if:` would admit, as if that PR's own event had arrived.

function openPr(number, overrides = {}) {
  return {
    number,
    draft: false,
    title: `fix: change ${number}`,
    user: { login: 'someone' },
    html_url: `https://github.com/axeptio/test-only-repo/pull/${number}`,
    head: { sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } },
    base: { ref: 'develop' },
    ...overrides,
  };
}

function makeSweepGithub(open, { getPrImpl, listImpl, ...opts } = {}) {
  const gets = [];
  const made = makeApprovableGithub({
    ...opts,
    getPrImpl: async (n) => {
      gets.push(n);
      if (getPrImpl) return getPrImpl(n);
      return { data: open.find((p) => p.number === n) };
    },
  });
  made.github.rest.pulls.list = listImpl || (async () => ({ data: open }));
  return { ...made, gets };
}

function makeSweepContext(eventName = 'schedule') {
  return { eventName, runId: 111, job: 'auto-approve', repo: { owner: 'axeptio', repo: 'test-only-repo' }, payload: {} };
}

function sweepCore() {
  const core = makeCore();
  core.lines = [];
  core.info = (m) => core.lines.push(m);
  core.error = (m) => core.lines.push(m);
  return core;
}

// The sweep gives each PR its own core (prototype: the step's), so the once-only
// warning must not be keyed on that per-PR object.
test('sweep: a refused run lookup warns once for the whole sweep', async () => {
  const core = sweepCore();
  const { github } = makeSweepGithub([openPr(42), openPr(43)], {
    checkRuns: [
      ...DEFAULT_CHECK_RUNS,
      { ...DEFAULT_CHECK_RUNS[0], name: 'strspc-pr-approval', status: 'in_progress', conclusion: null,
        app: { id: 15368, slug: 'github-actions' }, details_url: 'https://github.com/x/y/actions/runs/999/job/1' },
    ],
  });
  github.rest.actions = {
    getWorkflowRun: async () => { throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 }); },
  };
  await decide({ github, context: makeSweepContext(), core });
  assert.equal(core.warnings.filter((w) => /actions: read/.test(w)).length, 1, core.warnings.join('\n'));
});

for (const eventName of ['schedule', 'workflow_dispatch']) {
  test(`sweep (${eventName}): approves an open PR no event re-evaluated`, async () => {
    const core = sweepCore();
    const { github, calls } = makeSweepGithub([openPr(42)]);
    const result = await decide({ github, context: makeSweepContext(eventName), core });
    assert.equal(result.decision, 'approved');
    assert.match(result.reason, /^sweep approved #42 \(copilot-clean /);
    assert.equal(calls.createReview.length, 1);
    assert.equal(calls.createReview[0].pull_number, 42);
    assert.equal(core.outputs.decision, 'approved');
    assert.equal(core.outputs.pr_number, '42');
    assert.ok(core.lines.some((l) => /^pr-auto-approve pr=42 decision=approved /.test(l)), core.lines.join('\n'));
  });
}

test('sweep: a PR in the event payload is evaluated alone, not swept', async () => {
  const core = sweepCore();
  const { github, calls } = makeSweepGithub([openPr(42), openPr(43)]);
  const ctx = { ...makeSweepContext('workflow_dispatch'), payload: { pull_request: openPr(42) } };
  const result = await decide({ github, context: ctx, core });
  assert.equal(result.decision, 'approved');
  assert.doesNotMatch(result.reason, /^sweep/);
  assert.equal(calls.createReview.length, 1);
});

test('sweep: skips drafts, forks and other bases without evaluating them', async () => {
  const core = sweepCore();
  const { github, gets, calls } = makeSweepGithub([
    openPr(1, { draft: true }),
    openPr(2, { head: { sha: 'deadbeef', repo: { full_name: 'someone-else/fork' } } }),
    openPr(3, { base: { ref: 'main' } }),
    openPr(4, { head: { sha: 'deadbeef', repo: null } }),
    openPr(5),
  ]);
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.deepEqual(gets.filter((n) => n !== 5), []);
  assert.equal(result.decision, 'approved');
  assert.match(result.reason, /^sweep approved #5 /);
  assert.equal(calls.createReview.length, 1);
  assert.ok(core.lines.includes('pr-auto-approve: sweep: 1 of 5 open PR(s) to evaluate'), core.lines.join('\n'));
  assert.ok(!core.lines.some((l) => /^pr-auto-approve pr=[1-4] /.test(l)), core.lines.join('\n'));
});

test('sweep: never waits for Copilot, whatever wait-for-copilot-seconds says', async () => {
  process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS = '600';
  try {
    const core = sweepCore();
    let fetches = 0;
    const { github } = makeSweepGithub([openPr(42)], {
      checkRuns: [
        DEFAULT_CHECK_RUNS[0],
        { name: 'copilot-pull-request-reviewer', status: 'in_progress', app: { id: 1 }, started_at: '2026-04-15T10:01:00Z' },
      ],
    });
    const listForRef = github.rest.checks.listForRef;
    github.rest.checks.listForRef = async (a) => { fetches++; return listForRef(a); };
    const sleep = async () => { throw new Error('a sweep must not sleep'); };
    const result = await decide({ github, context: makeSweepContext(), core, sleep });
    assert.equal(result.decision, 'skip');
    assert.equal(fetches, 1);
    assert.ok(core.lines.includes('pr-auto-approve: not waiting: a sweep does not wait'), core.lines.join('\n'));
    assert.ok(core.lines.some((l) => /^pr-auto-approve pr=42 decision=skip reason=check still running/.test(l)),
      core.lines.join('\n'));
  } finally {
    delete process.env.AUTO_APPROVE_COPILOT_WAIT_SECONDS;
  }
});

test('sweep: a PR that cannot be read does not stop the others', async () => {
  const core = sweepCore();
  const open = [openPr(41), openPr(42)];
  const { github, calls } = makeSweepGithub(open, {
    getPrImpl: async (n) => {
      if (n === 41) throw Object.assign(new Error('Server Error'), { status: 502 });
      return { data: open[1] };
    },
  });
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.equal(result.decision, 'approved');
  assert.equal(result.reason.startsWith('sweep approved #42 '), true, result.reason);
  assert.match(result.reason, /; 1 other PR\(s\) not approved$/);
  assert.equal(calls.createReview.length, 1);
  assert.ok(core.lines.includes('pr-auto-approve pr=41 decision=skip reason=evaluation failed: 502 Server Error'),
    core.lines.join('\n'));
});

test('sweep: nothing approved is a skip with empty PR outputs', async () => {
  const core = sweepCore();
  const { github, calls } = makeSweepGithub([openPr(42), openPr(43)], { reviews: [] });
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'sweep: 2 PR(s) evaluated, none approved');
  assert.equal(calls.createReview.length, 0);
  assert.equal(core.outputs.pr_number, '');
  assert.equal(core.outputs.pr_url, '');
  assert.ok(core.lines.some((l) => /^pr-auto-approve pr=43 decision=skip /.test(l)), core.lines.join('\n'));
});

test('sweep: no open PR is a skip', async () => {
  const core = sweepCore();
  const { github } = makeSweepGithub([]);
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'sweep: 0 PR(s) evaluated, none approved');
});

test('sweep: the open PRs cannot be listed: skip, never approve', async () => {
  const core = sweepCore();
  const { github, calls } = makeSweepGithub([openPr(42)], {
    listImpl: async () => { throw Object.assign(new Error('Bad credentials'), { status: 401 }); },
  });
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'sweep failed: could not list the open PRs: 401 Bad credentials');
  assert.equal(calls.createReview.length, 0);
});

test('sweep: an empty bot-login fails the job before any PR is read', async () => {
  const saved = process.env.AUTO_APPROVE_BOT_LOGIN;
  process.env.AUTO_APPROVE_BOT_LOGIN = '';
  try {
    const core = sweepCore();
    const failures = [];
    core.setFailed = (m) => failures.push(m);
    const { github, gets } = makeSweepGithub([openPr(42)]);
    let listed = false;
    github.rest.pulls.list = async () => { listed = true; return { data: [] }; };
    const result = await decide({ github, context: makeSweepContext(), core });
    assert.equal(result.decision, 'error');
    assert.equal(failures.length, 1);
    assert.equal(listed, false);
    assert.deepEqual(gets, []);
  } finally {
    process.env.AUTO_APPROVE_BOT_LOGIN = saved;
  }
});

test('sweep: a PR whose evaluation fails the job still fails it, and the rest are evaluated', async () => {
  const core = sweepCore();
  const failures = [];
  core.setFailed = (m) => failures.push(m);
  const open = [openPr(41), openPr(42)];
  const { github, calls } = makeSweepGithub(open);
  // A stale relaxed-threshold approval on #41 that cannot be listed: APPROVE-014
  // fails the job. Simulated by a listReviews that throws for #41 only.
  const listReviews = github.rest.pulls.listReviews;
  github.rest.pulls.listReviews = async (a) => {
    if (a.pull_number === 41) throw Object.assign(new Error('Server Error'), { status: 500 });
    return listReviews(a);
  };
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.equal(calls.createReview.length, 1);
  assert.equal(calls.createReview[0].pull_number, 42);
  assert.equal(result.decision, 'approved');
  assert.equal(failures.length, 1);
  assert.ok(core.lines.some((l) => /^pr-auto-approve pr=41 decision=error /.test(l)), core.lines.join('\n'));
});

test('sweep: an error and no approval makes the sweep an error', async () => {
  const core = sweepCore();
  const failures = [];
  core.setFailed = (m) => failures.push(m);
  const { github, calls } = makeSweepGithub([openPr(41)]);
  github.rest.pulls.listReviews = async () => { throw Object.assign(new Error('Server Error'), { status: 500 }); };
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.equal(result.decision, 'error');
  assert.match(result.reason, /^sweep: #41 \(could not list the PR's reviews/);
  assert.equal(core.outputs.decision, 'error');
  assert.equal(core.outputs.pr_number, '41');
  assert.equal(failures.length, 1);
  assert.equal(calls.createReview.length, 0);
});

test('sweep: evaluates at most 30 PRs, and says so', async () => {
  const core = sweepCore();
  const open = Array.from({ length: 31 }, (_, i) => openPr(i + 1));
  const { github, gets } = makeSweepGithub(open, { reviews: [] });
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.equal(gets.length, 30);
  assert.equal(gets.includes(31), false);
  assert.equal(result.reason, 'sweep: 30 PR(s) evaluated, none approved');
  assert.ok(core.warnings.some((w) => /evaluating the 30 most recently opened PRs; any older ones are not evaluated$/.test(w)),
    core.warnings.join('\n'));
});

// The e2e sweep-approves scenario's shape: a lowered default, a code file, one
// Copilot review with a comment. A default is not a type relaxed below it, so
// copilot-optional-paths does not gate it.
test('sweep: a lowered default threshold approves a code PR after one commented round', async () => {
  await withRoundsByType('default:1', async () => {
    const core = sweepCore();
    const { github, calls } = makeSweepGithub([openPr(42, { title: 'e2e: sweep-approves' })], {
      changedFiles: ['e2e-marker.txt'],
      reviewComments: { 1: [{ id: 9, body: 'nit from e2e' }] },
    });
    const result = await decide({ github, context: makeSweepContext('workflow_dispatch'), core });
    assert.equal(result.decision, 'approved', result.reason);
    assert.match(result.reason, /^sweep approved #42 \(1-rounds \(/);
    assert.equal(calls.createReview.length, 1);
  });
});

function pagedList(open, pages) {
  return async ({ page = 1, per_page: perPage = 30 }) => {
    pages.push(page);
    return { data: open.slice((page - 1) * perPage, page * perPage) };
  };
}

test('sweep: stops listing once the cap is filled', async () => {
  const core = sweepCore();
  const open = Array.from({ length: 250 }, (_, i) => openPr(i + 1));
  const pages = [];
  const { github, gets } = makeSweepGithub(open, { reviews: [], listImpl: pagedList(open, pages) });
  await decide({ github, context: makeSweepContext(), core });
  assert.deepEqual(pages, [1]);
  assert.equal(gets.length, 30);
});

test('sweep: lists the next page when the first holds too few candidates', async () => {
  const core = sweepCore();
  const open = [
    ...Array.from({ length: 100 }, (_, i) => openPr(i + 1, { draft: true })),
    openPr(101),
  ];
  const pages = [];
  const { github, gets } = makeSweepGithub(open, { listImpl: pagedList(open, pages) });
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.deepEqual(pages, [1, 2]);
  assert.ok(gets.length > 0 && gets.every((n) => n === 101), String(gets));
  assert.match(result.reason, /^sweep approved #101 /);
  assert.ok(core.lines.includes('pr-auto-approve: sweep: 1 of 101 open PR(s) to evaluate'), core.lines.join('\n'));
});

test('sweep: exactly 30 candidates on one short page is no warning', async () => {
  const core = sweepCore();
  const open = Array.from({ length: 30 }, (_, i) => openPr(i + 1));
  const { github, gets } = makeSweepGithub(open, { reviews: [] });
  await decide({ github, context: makeSweepContext(), core });
  assert.equal(gets.length, 30);
  assert.deepEqual(core.warnings, []);
});

test('sweep: a full page that fills the cap is not followed by another', async () => {
  const core = sweepCore();
  const open = [
    ...Array.from({ length: 30 }, (_, i) => openPr(i + 1)),
    ...Array.from({ length: 70 }, (_, i) => openPr(i + 31, { draft: true })),
    openPr(101),
  ];
  const pages = [];
  const { github, gets } = makeSweepGithub(open, { reviews: [], listImpl: pagedList(open, pages) });
  await decide({ github, context: makeSweepContext(), core });
  assert.deepEqual(pages, [1]);
  assert.equal(gets.includes(101), false);
  assert.equal(core.warnings.length, 1);
});

// -- Status comment (comment-on-skip, APPROVE-037) ----------------------------

const STATUS_ON = { AUTO_APPROVE_COMMENT_ON_SKIP: 'blocking' };

// Adds the issue-comment endpoints to a fake, holding `existing` comments.
function withIssueComments(github, existing = [], { createImpl } = {}) {
  const comments = existing.map((c) => ({ ...c }));
  const calls = { list: 0, create: [], update: [], delete: [] };
  let nextId = 900;
  github.rest.issues = {
    listComments: async ({ issue_number }) => {
      calls.list++;
      return { data: comments.filter((c) => (c.issue ?? 42) === issue_number).map((c) => ({ ...c })) };
    },
    createComment: async (args) => {
      calls.create.push(args);
      if (createImpl) return createImpl(args);
      comments.push({ id: nextId++, issue: args.issue_number, body: args.body, user: { login: 'axeptio-bot' } });
      return { data: {} };
    },
    updateComment: async (args) => {
      calls.update.push(args);
      const c = comments.find((x) => x.id === args.comment_id);
      if (c) c.body = args.body;
      return { data: {} };
    },
    deleteComment: async (args) => {
      calls.delete.push(args);
      comments.splice(comments.findIndex((x) => x.id === args.comment_id), 1);
      return { data: {} };
    },
  };
  return { comments, calls };
}

async function runStatus(env, opts = {}, existing = [], issueOpts = {}) {
  return withEnv(env, async () => {
    const core = makeCore();
    const lines = [];
    core.info = (m) => lines.push(m);
    const { github, calls } = makeApprovableGithub(opts);
    const issues = withIssueComments(github, existing, issueOpts);
    const result = await decide({ github, core, context: makeContext(opts.contextOpts) });
    return { result, calls, core, issues, lines };
  });
}

const BLOCKING_PROTECTED = { ...STATUS_ON, ...MANUAL };

test('comment-on-skip: parsed case-insensitively, anything else means off with a warning', () => {
  const warned = [];
  const w = (m) => warned.push(m);
  assert.equal(decide.getCommentOnSkip({}, w), 'off');
  assert.equal(decide.getCommentOnSkip({ AUTO_APPROVE_COMMENT_ON_SKIP: ' ' }, w), 'off');
  assert.equal(decide.getCommentOnSkip({ AUTO_APPROVE_COMMENT_ON_SKIP: ' Blocking ' }, w), 'blocking');
  assert.equal(decide.getCommentOnSkip({ AUTO_APPROVE_COMMENT_ON_SKIP: 'off' }, w), 'off');
  assert.deepEqual(warned, []);
  assert.equal(decide.getCommentOnSkip({ AUTO_APPROVE_COMMENT_ON_SKIP: 'always' }, w), 'off');
  assert.equal(warned.length, 1);
  assert.match(warned[0], /comment-on-skip 'always' is not one of off, blocking/);
});

test('codeSpan: the fence outgrows any backtick run, so nothing escapes the span', () => {
  assert.equal(decide.codeSpan('plain'), '` plain `');
  assert.equal(decide.codeSpan('a `b` c'), '`` a `b` c ``');
  assert.equal(decide.codeSpan('x ``` y'), '```` x ``` y ````');
  assert.equal(decide.codeSpan('line one\n\nline two'), '` line one line two `');
  const long = decide.codeSpan('z'.repeat(800));
  assert.ok(long.length < 520 && long.includes('…'), long.length);
});

test('status comment: off (the default) makes no comment call', async () => {
  const { result, issues } = await runStatus(MANUAL, { changedFiles: ['rules/APPROVE.json'] });
  assert.equal(result.reason, MANUAL_REFUSAL);
  assert.equal(issues.calls.list, 0);
  assert.equal(issues.calls.create.length, 0);
});

test('status comment: a blocking skip creates one comment, the reason in a code span', async () => {
  const { result, issues, lines } = await runStatus(BLOCKING_PROTECTED, { changedFiles: ['rules/APPROVE.json'] });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, MANUAL_REFUSAL);
  assert.equal(issues.calls.create.length, 1);
  const { body, issue_number } = issues.calls.create[0];
  assert.equal(issue_number, 42);
  assert.ok(body.startsWith(decide.STATUS_MARKER), body);
  assert.ok(body.includes(`will not approve this PR:** \` ${MANUAL_REFUSAL} \``), body);
  assert.match(body, /needs a person/);
  assert.ok(lines.includes('pr-auto-approve: status comment created on #42'), lines.join('\n'));
});

test('status comment: the same reason again leaves the comment untouched', async () => {
  const body = decide.statusCommentBody('blocking', 'skip', MANUAL_REFUSAL);
  const { issues, lines } = await runStatus(BLOCKING_PROTECTED, { changedFiles: ['rules/APPROVE.json'] },
    [{ id: 5, body, user: { login: 'axeptio-bot' } }]);
  assert.equal(issues.calls.create.length, 0);
  assert.equal(issues.calls.update.length, 0);
  assert.ok(!lines.some((l) => /status comment/.test(l)), lines.join('\n'));
});

test('status comment: a skip that clears on its own updates an existing comment but creates none', async () => {
  const running = [{ name: 'ci', status: 'in_progress', conclusion: null }];
  const none = await runStatus(STATUS_ON, { checkRuns: running });
  assert.match(none.result.reason, /check still running: ci/);
  assert.equal(none.issues.calls.list, 1);
  assert.equal(none.issues.calls.create.length, 0);

  const old = decide.statusCommentBody('blocking', 'skip', MANUAL_REFUSAL);
  const { issues } = await runStatus(STATUS_ON, { checkRuns: running }, [{ id: 5, body: old, user: { login: 'axeptio-bot' } }]);
  assert.equal(issues.calls.update.length, 1);
  assert.equal(issues.calls.update[0].comment_id, 5);
  assert.match(issues.calls.update[0].body, /has not approved this PR yet:\*\* ` check still running: ci `/);
});

test('status comment: an approval rewrites an existing comment and creates none', async () => {
  const fresh = await runStatus(STATUS_ON);
  assert.equal(fresh.result.decision, 'approved', fresh.result.reason);
  assert.equal(fresh.issues.calls.create.length, 0);

  const old = decide.statusCommentBody('blocking', 'skip', 'failing check: ci (failure)');
  const { result, issues } = await runStatus(STATUS_ON, {}, [{ id: 5, body: old, user: { login: 'axeptio-bot' } }]);
  assert.equal(result.decision, 'approved');
  assert.equal(issues.calls.update.length, 1);
  assert.match(issues.calls.update[0].body, /\*\*pr-auto-approve approved this PR:\*\* ` copilot-clean/);
});

test('status comment: a failing check and a Copilot CHANGES_REQUESTED are blocking', async () => {
  const failing = await runStatus(STATUS_ON, { checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'failure' }] });
  assert.equal(failing.result.reason, 'failing check: ci (failure)');
  assert.equal(failing.issues.calls.create.length, 1);

  const changes = await runStatus(STATUS_ON, {
    reviews: [{ id: 1, state: 'CHANGES_REQUESTED', commit_id: 'deadbeef', submitted_at: '2026-04-16T10:00:00Z',
      user: { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' } }],
  });
  assert.equal(changes.result.reason, 'latest Copilot review requested changes');
  assert.equal(changes.issues.calls.create.length, 1);
});

test('status comment: Copilot inline comments are not blocking (its review already says so)', async () => {
  const { result, issues } = await runStatus(STATUS_ON, { reviewComments: { 1: [{ id: 1 }] } });
  assert.match(result.reason, /latest Copilot review has 1 comments/);
  assert.equal(issues.calls.create.length, 0);
});

test('status comment: only the bot\'s own comment with the marker counts', async () => {
  const forged = decide.statusCommentBody('blocking', 'skip', MANUAL_REFUSAL);
  const { issues } = await runStatus(BLOCKING_PROTECTED, { changedFiles: ['rules/APPROVE.json'] }, [
    { id: 3, body: forged, user: { login: 'someone-else' } },
    { id: 4, body: `quoting it: ${forged}`, user: { login: 'axeptio-bot' } },
  ]);
  assert.equal(issues.calls.update.length, 0);
  assert.equal(issues.calls.delete.length, 0);
  assert.equal(issues.calls.create.length, 1);
});

test('status comment: duplicates from overlapping runs collapse to the oldest', async () => {
  const body = decide.statusCommentBody('blocking', 'skip', MANUAL_REFUSAL);
  const { issues, lines } = await runStatus(BLOCKING_PROTECTED, { changedFiles: ['rules/APPROVE.json'] }, [
    { id: 8, body, user: { login: 'Axeptio-Bot' } },
    { id: 6, body: decide.statusCommentBody('waiting', 'skip', 'no Copilot review yet'), user: { login: 'axeptio-bot' } },
  ]);
  assert.deepEqual(issues.calls.delete.map((d) => d.comment_id), [8]);
  assert.deepEqual(issues.calls.update.map((u) => u.comment_id), [6]);
  assert.deepEqual(issues.comments.map((c) => c.id), [6]);
  assert.ok(lines.includes('pr-auto-approve: status comment updated on #42'), lines.join('\n'));
});

test('status comment: a failure only warns and never changes the decision', async () => {
  const { result, core } = await runStatus(BLOCKING_PROTECTED, { changedFiles: ['rules/APPROVE.json'] }, [], {
    createImpl: () => { throw Object.assign(new Error('Resource not accessible by personal access token'), { status: 403 }); },
  });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, MANUAL_REFUSAL);
  assert.ok(core.warnings.some((w) => /could not update the status comment on #42: 403 Resource not accessible/.test(w)),
    core.warnings.join('\n'));
});

test('status comment: a PR the action does not manage gets no comment call', async () => {
  for (const prOverrides of [
    { head: { sha: 'deadbeef', repo: { full_name: 'someone-else/fork' } } },
    { base: { ref: 'feature/x' } },
    { user: { login: 'axeptio-bot' } },
  ]) {
    const { issues, result } = await runStatus(STATUS_ON, { contextOpts: { prOverrides, repo: 'prod-repo' } });
    assert.equal(result.decision, 'skip', JSON.stringify(prOverrides));
    assert.equal(issues.calls.list, 0, result.reason);
  }
});

test('status comment: posted with the bot token, not the read token', async () => {
  await withEnv(BLOCKING_PROTECTED, async () => {
    const { github } = makeApprovableGithub({ changedFiles: ['rules/APPROVE.json'] });
    const { github: botGithub } = makeApprovableGithub();
    const read = withIssueComments(github);
    const bot = withIssueComments(botGithub);
    await decide({ github, botGithub, core: makeCore(), context: makeContext() });
    assert.equal(read.calls.list + read.calls.create.length, 0);
    assert.equal(bot.calls.create.length, 1);
  });
});

test('status comment: an already-approved PR rewrites an existing comment as approved', async () => {
  const old = decide.statusCommentBody('blocking', 'skip', 'failing check: ci (failure)');
  const { result, issues } = await runStatus(STATUS_ON, { reviewDecision: 'APPROVED' },
    [{ id: 5, body: old, user: { login: 'axeptio-bot' } }]);
  assert.match(result.reason, /PR already approved/);
  assert.equal(issues.calls.update.length, 1);
  assert.match(issues.calls.update[0].body, /\*\*This PR is approved:\*\* ` PR already approved/);
});

test('status comment: GitHub\'s line endings and trailing newline do not count as a change', async () => {
  const body = decide.statusCommentBody('blocking', 'skip', MANUAL_REFUSAL).replace(/\n/g, '\r\n').trim();
  const { issues } = await runStatus(BLOCKING_PROTECTED, { changedFiles: ['rules/APPROVE.json'] },
    [{ id: 5, body, user: { login: 'axeptio-bot' } }]);
  assert.equal(issues.calls.update.length, 0);
});

test('status comment: a sweep comments on each PR it evaluates', async () => {
  await withEnv(BLOCKING_PROTECTED, async () => {
    const { github } = makeSweepGithub([openPr(42), openPr(43)], { changedFiles: ['rules/APPROVE.json'] });
    const issues = withIssueComments(github);
    const result = await decide({ github, context: makeSweepContext(), core: sweepCore() });
    assert.equal(result.decision, 'skip');
    assert.deepEqual(issues.calls.create.map((c) => c.issue_number), [42, 43]);
  });
});

// APPROVE-039: another run can see a check fail and withdraw before this run's
// approval lands, so the checks are read again once the approval is posted.
// checksAfter: the check runs the API returns once the approval is posted, or a
// function that returns or throws them.
const approvingCase = ({ checksAfter }) => {
  const core = makeCore();
  const cp = { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' };
  const { github } = makeFakeGithub({
    reviews: [1, 2, 3].map((id) => ({ id, state: 'COMMENTED', submitted_at: `2026-04-15T0${id}:00:00Z`, user: cp })),
    getPrImpl: getPrWithTitle('docs: x'),
  });
  let approved = false;
  const createReview = github.rest.pulls.createReview;
  github.rest.pulls.createReview = async (a) => { approved = true; return createReview(a); };
  github.rest.checks.listForRef = async () => {
    const runs = !approved ? DEFAULT_CHECK_RUNS
      : typeof checksAfter === 'function' ? checksAfter() : checksAfter;
    return { data: { total_count: runs.length, check_runs: runs } };
  };
  const dismissed = [];
  github.rest.pulls.dismissReview = async (a) => { dismissed.push(a); return { data: {} }; };
  return { github, core, dismissed, context: makeContext({ prOverrides: { title: 'docs: x' } }) };
};

test('a check that fails while approving withdraws the approval', async () => {
  const failed = [{ ...DEFAULT_CHECK_RUNS[0], conclusion: 'failure' }];
  const { github, core, dismissed, context } = approvingCase({ checksAfter: failed });
  const result = await decide({ github, core, context });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'check ci failed (failure) while approving; approval withdrawn');
  assert.equal(dismissed[0].review_id, 999);
  assert.equal(dismissed[0].message, 'Withdrawn: check ci failed (failure) while approving.');
});

test('a refused run lookup on a check that fails while approving names actions: read', async () => {
  const failed = [...DEFAULT_CHECK_RUNS, { ...DEFAULT_CHECK_RUNS[0], name: 'strspc-pr-approval',
    conclusion: 'failure', app: { id: 15368, slug: 'github-actions' },
    details_url: 'https://github.com/x/y/actions/runs/999/job/1' }];
  const { github, core, dismissed, context } = approvingCase({ checksAfter: failed });
  github.rest.actions = {
    getWorkflowRun: async () => { throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 }); },
  };
  const result = await decide({ github, core, context });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^check strspc-pr-approval failed \(failure\) while approving — .*actions: read.*; approval withdrawn$/);
  assert.equal(dismissed.length, 1);
});

test('a check that starts while approving leaves the approval standing', async () => {
  const rerun = [{ ...DEFAULT_CHECK_RUNS[0], status: 'in_progress', conclusion: null }];
  const { github, core, dismissed, context } = approvingCase({ checksAfter: rerun });
  const result = await decide({ github, core, context });
  assert.equal(result.decision, 'approved');
  assert.equal(dismissed.length, 0);
});

test('checks that cannot be re-read after approving withdraw the approval', async () => {
  let reads = 0;
  const { github, core, dismissed, context } = approvingCase({
    checksAfter: () => { reads += 1; throw Object.assign(new Error('boom'), { status: 502 }); },
  });
  const result = await decide({ github, core, context });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'could not re-read the checks after approving (502 boom); approval withdrawn');
  assert.equal(reads, 1);
  assert.equal(dismissed[0].review_id, 999);
});

test('status comment: a check that fails while approving is blocking', async () => {
  const failed = [{ ...DEFAULT_CHECK_RUNS[0], conclusion: 'failure' }];
  await withEnv(STATUS_ON, async () => {
    const { github, core, context } = approvingCase({ checksAfter: failed });
    const issues = withIssueComments(github);
    const result = await decide({ github, core, context });
    assert.equal(result.reason, 'check ci failed (failure) while approving; approval withdrawn');
    assert.equal(issues.calls.create.length, 1);
  });
});

// -- exclude-heads / exclude-bases (APPROVE-041) --------------------------------
// The PRs strspc-pr-approval owns. An excluded PR is left alone: no approval,
// no withdrawal, no comment, and the sweep does not evaluate it.

test('excludedBy: head and base globs, * within a segment and ** across', () => {
  const env = {
    AUTO_APPROVE_EXCLUDE_HEADS: ' develop , release-please--** ,chore/core-*,, steerspec-sync/** ',
    AUTO_APPROVE_EXCLUDE_BASES: 'main',
  };
  const pr = (head, base = 'develop') => ({ head: { ref: head }, base: { ref: base } });
  assert.equal(decide.excludedBy(pr('develop'), env), "head 'develop' matches exclude-heads 'develop'");
  assert.equal(decide.excludedBy(pr('release-please--branches--main--components--x'), env),
    "head 'release-please--branches--main--components--x' matches exclude-heads 'release-please--**'");
  assert.equal(decide.excludedBy(pr('chore/core-v1.30.0'), env), "head 'chore/core-v1.30.0' matches exclude-heads 'chore/core-*'");
  assert.equal(decide.excludedBy(pr('chore/core-x/y'), env), null, '* stays within one segment');
  assert.equal(decide.excludedBy(pr('steerspec-sync/claude-md/1.2.0'), env),
    "head 'steerspec-sync/claude-md/1.2.0' matches exclude-heads 'steerspec-sync/**'");
  assert.equal(decide.excludedBy(pr('feat/x', 'main'), env), "base 'main' matches exclude-bases 'main'");
  assert.equal(decide.excludedBy(pr('feat/develop'), env), null, 'a glob matches the whole ref');
  assert.equal(decide.excludedBy(pr('develop'), {}), null, 'empty excludes nothing');
  assert.equal(decide.excludedBy({ base: { ref: 'develop' } }, env), null, 'no head ref, no head match');
  assert.deepEqual(decide.getExcludeHeads({}), []);
  assert.deepEqual(decide.getExcludeBases({ AUTO_APPROVE_EXCLUDE_BASES: ' main, ' }), ['main']);
});

test('exclude-heads: a payload PR whose head matches is skipped with no read or write', async () => {
  const core = makeCore();
  const made = makeApprovableGithub();
  let reads = 0;
  const { github, calls } = made;
  const paginate = github.paginate;
  github.paginate = async (...a) => { reads += 1; return paginate(...a); };
  const result = await withEnv({ AUTO_APPROVE_EXCLUDE_HEADS: 'chore/core-*' }, () => decide({
    github,
    context: makeContext({ prOverrides: { head: { ref: 'chore/core-v2', sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } } } }),
    core,
  }));
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, "excluded: head 'chore/core-v2' matches exclude-heads 'chore/core-*'");
  assert.equal(calls.createReview.length, 0);
  assert.equal(calls.dismiss.length, 0);
  assert.equal(calls.graphql.length, 0);
  assert.equal(reads, 0);
});

test('exclude-bases: a payload PR whose base matches is skipped', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub();
  const result = await withEnv({ AUTO_APPROVE_EXCLUDE_BASES: 'dev*' }, () => decide({ github, context: makeContext(), core }));
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, "excluded: base 'develop' matches exclude-bases 'dev*'");
  assert.equal(calls.createReview.length, 0);
});

test('exclude-heads: a head that does not match still reaches approval', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub();
  const result = await withEnv({ AUTO_APPROVE_EXCLUDE_HEADS: 'chore/core-*', AUTO_APPROVE_EXCLUDE_BASES: 'main' }, () => decide({
    github,
    context: makeContext({ prOverrides: { head: { ref: 'feat/x', sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } } } }),
    core,
  }));
  assert.equal(result.decision, 'approved');
  assert.equal(calls.createReview.length, 1);
});

test('sweep: an excluded PR is not evaluated, the others are', async () => {
  const core = sweepCore();
  const excluded = openPr(42, { head: { ref: 'develop', sha: 'deadbeef', repo: { full_name: 'axeptio/test-only-repo' } } });
  const { github, calls, gets } = makeSweepGithub([excluded, openPr(43)]);
  const result = await withEnv({ AUTO_APPROVE_EXCLUDE_HEADS: 'develop' }, () => decide({ github, context: makeSweepContext(), core }));
  assert.equal(result.decision, 'approved');
  assert.deepEqual(calls.createReview.map((c) => c.pull_number), [43]);
  assert.ok(!gets.includes(42), `#42 was read: ${gets}`);
  assert.ok(!core.lines.some((l) => /pr=42 /.test(l)), core.lines.join('\n'));
});

test('deprecated promotion/release inputs warn once per run, naming each one set', async () => {
  assert.deepEqual(decide.deprecatedInputsInUse({}), []);
  assert.deepEqual(decide.deprecatedInputsInUse({
    AUTO_APPROVE_PROMOTION_BRANCHES: 'develop:main', AUTO_APPROVE_RELEASE_BRANCHES: ' ', AUTO_APPROVE_RELEASE_AUTHOR: 'x[bot]',
  }), ['promotion-branches', 'release-author']);

  const core = makeCore();
  const { github } = makeApprovableGithub();
  await withEnv({ AUTO_APPROVE_PROMOTION_BRANCHES: 'develop:main' }, () => decide({ github, context: makeContext(), core }));
  const dep = core.warnings.filter((w) => /deprecated/.test(w));
  assert.equal(dep.length, 1, core.warnings.join('\n'));
  assert.match(dep[0], /^pr-auto-approve: promotion-branches is deprecated and will be removed in v2: strspc-pr-approval/);

  const quiet = makeCore();
  await decide({ github: makeApprovableGithub().github, context: makeContext(), core: quiet });
  assert.equal(quiet.warnings.filter((w) => /deprecated/.test(w)).length, 0);
});

test('sweep: the deprecation warning is logged once, not per PR', async () => {
  const core = sweepCore();
  core.warnings = [];
  core.warning = (m) => core.warnings.push(m);
  const { github } = makeSweepGithub([openPr(42), openPr(43)]);
  await withEnv({ AUTO_APPROVE_RELEASE_BRANCHES: 'develop:main' }, () => decide({ github, context: makeSweepContext(), core }));
  assert.equal(core.warnings.filter((w) => /deprecated/.test(w)).length, 1, core.warnings.join('\n'));
});

test('requestCopilotReview: an excluded PR gets no request and no file listing', async () => {
  const { github, core, context, requested } = requestSetup({ title: 'feat: x', changedFiles: ['src/a.js'] });
  context.payload.pull_request.head.ref = 'steerspec-sync/claude-md/1.2.0';
  let compared = 0;
  github.rest.repos.compareCommitsWithBasehead = async () => { compared += 1; return { data: { files: [] } }; };
  const out = await decide.requestCopilotReview({
    github, core, context, env: { ...COPILOT_ENV, AUTO_APPROVE_EXCLUDE_HEADS: 'steerspec-sync/**' },
  });
  assert.equal(out, 'skipped');
  assert.equal(requested.length, 0);
  assert.equal(compared, 0);
  const control = await decide.requestCopilotReview({ github, core, context, env: COPILOT_ENV });
  assert.equal(control, 'requested');
});

// -- Required status checks of the base (APPROVE-044) ----------------------
// GitHub Actions creates a workflow's check runs only once the run is queued,
// which can be a minute after the PR opens, while a third-party app such as
// Socket Security can report green within seconds. A required check that has
// not been reported yet is pending, not absent (strspc-pr-review-eaj).

const SOCKET_OK = {
  name: 'Socket Security: Project Report',
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-11-26T10:10:30Z',
  app: { id: 156372 },
};
const requiredRule = (...contexts) => ({
  type: 'required_status_checks',
  parameters: {
    strict_required_status_checks_policy: false,
    required_status_checks: contexts.map((c) => (typeof c === 'string' ? { context: c } : c)),
  },
});
const refused = (status) => async () => { throw Object.assign(new Error('Resource not accessible'), { status }); };

test('required checks: a required check not yet reported holds a type-0 PR whose only checks are green', async () => {
  await withRoundsByType('chore:0', async () => {
    const core = makeCore();
    const { github, calls } = makeFakeGithub({
      checkRuns: [SOCKET_OK],
      branchRules: [{ type: 'deletion' }, requiredRule({ context: 'e2e', integration_id: 15368 }, 'CI')],
      getPrImpl: getPrWithTitle('chore: release'),
    });
    const result = await decide({ github, core, context: makeContext({ prOverrides: { title: 'chore: release' } }) });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'required check not reported yet: e2e, CI');
    assert.equal(calls.createReview.length, 0);
    assert.deepEqual(calls.branchRules.map((a) => a.branch), ['develop']);
  });
});

test('required checks: a Copilot-reviewed PR is held the same way', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub({ checkRuns: [SOCKET_OK], branchRules: [requiredRule('CI')] });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'required check not reported yet: CI');
  assert.equal(calls.createReview.length, 0);
});

test('required checks: approves once every required check is reported and green', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub({
    checkRuns: [SOCKET_OK, { ...CI_OK, name: 'CI', app: { id: 15368 } }],
    branchRules: [requiredRule({ context: 'CI', integration_id: 15368 })],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'approved', result.reason);
  assert.equal(calls.createReview.length, 1);
  assert.equal(calls.status.length, 0, 'statuses are read only for a required check with no check run');
});

test('required checks: a check of that name from another app does not stand for one pinned to an app', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub({
    checkRuns: [{ ...CI_OK, name: 'CI', app: { id: 999 } }],
    branchRules: [requiredRule({ context: 'CI', integration_id: 15368 })],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'required check not reported yet: CI');
  assert.equal(calls.createReview.length, 0);
});

test('required checks: classic branch protection counts, unless its enforcement is off', async () => {
  for (const [level, expected] of [['everyone', 'skip'], ['non_admins', 'skip'], ['off', 'approved']]) {
    const core = makeCore();
    const { github } = makeApprovableGithub({
      classicRequired: { enforcement_level: level, contexts: ['build', 'lint'], checks: [{ context: 'build', app_id: 15368 }] },
    });
    const result = await decide({ github, core, context: makeContext() });
    assert.equal(result.decision, expected, `${level}: ${result.reason}`);
    if (expected === 'skip') assert.equal(result.reason, 'required check not reported yet: build, lint');
  }
});

test('required checks: a required context reported as a commit status is present', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub({
    branchRules: [requiredRule('license/cla')],
    statuses: [{ context: 'license/cla', state: 'success' }],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'approved', result.reason);
  assert.equal(calls.status[0].ref, 'deadbeef');
});

test('required checks: a required commit status stands for the check only once it has succeeded', async () => {
  for (const state of ['pending', 'failure', 'error']) {
    const core = makeCore();
    const { github, calls } = makeApprovableGithub({
      branchRules: [requiredRule('ci/jenkins', 'license/cla')],
      statuses: [{ context: 'ci/jenkins', state }, { context: 'license/cla', state: 'success' }],
    });
    const result = await decide({ github, core, context: makeContext() });
    assert.equal(result.decision, 'skip', state);
    assert.equal(result.reason, `required check not passed yet: ci/jenkins (${state})`);
    assert.equal(calls.createReview.length, 0);
  }
});

test('required checks: an unreported check is named before a status that has not passed', async () => {
  const core = makeCore();
  const { github } = makeApprovableGithub({
    branchRules: [requiredRule('ci/jenkins', 'CI')],
    statuses: [{ context: 'ci/jenkins', state: 'pending' }],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.reason, 'required check not reported yet: CI');
});

test('required checks: with no check run at all, a passed required status still meets the no-checks gate', async () => {
  const core = makeCore();
  const { github } = makeApprovableGithub({
    checkRuns: [], branchRules: [requiredRule('license/cla')], statuses: [{ context: 'license/cla', state: 'success' }],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.reason, 'no checks on head SHA yet');
});

// A commit status has no app identity, so it cannot prove that the app a
// required check is pinned to ever ran.
test('required checks: a green status does not stand for a check pinned to an app', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub({
    branchRules: [requiredRule({ context: 'CI', integration_id: 15368 })],
    statuses: [{ context: 'CI', state: 'success' }],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason, 'required check not reported yet: CI');
  assert.equal(calls.createReview.length, 0);
  assert.equal(calls.status.length, 0, 'statuses are not read for a pinned check');
});

test('required checks: the same context required pinned and unpinned needs the pinned app\'s check run', async () => {
  const core = makeCore();
  const { github } = makeApprovableGithub({
    branchRules: [requiredRule({ context: 'CI', integration_id: 15368 }, 'lint')],
    classicRequired: { enforcement_level: 'everyone', contexts: ['CI'], checks: [] },
    statuses: [{ context: 'CI', state: 'success' }, { context: 'lint', state: 'success' }],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.reason, 'required check not reported yet: CI');
});

test('required checks: statuses that cannot be read leave the check unreported, and say what to grant', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub({ branchRules: [requiredRule('license/cla')], statusImpl: refused(403) });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.equal(result.reason,
    'required check not reported yet: license/cla — reading commit statuses was refused (403); grant `statuses: read` to this job');
  assert.equal(calls.createReview.length, 0);
});

test('required checks: a refused rules read falls back to branch protection and says so', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub({
    branchRulesImpl: refused(403),
    classicRequired: { enforcement_level: 'everyone', contexts: ['ci'], checks: [] },
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'approved', result.reason);
  assert.match(result.reason,
    /; required checks: the rulesets of develop \(403\) could not be read, so a required check they name may not have been waited for$/);
  assert.equal(calls.createReview.length, 1);
  assert.ok(core.warnings.some((w) => /rulesets of develop \(403\) could not be read/.test(w)), core.warnings.join('\n'));
});

test('required checks: both reads refused: the checks on the head alone are gated, as before', async () => {
  const core = makeCore();
  const { github } = makeApprovableGithub({ branchRulesImpl: refused(404), getBranchImpl: refused(403) });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'approved', result.reason);
  assert.match(result.reason,
    /; required checks: the rulesets of develop \(404\) and the branch protection of develop \(403\) could not be read, /);
});

test('required checks: the note also explains a skip', async () => {
  const core = makeCore();
  const { github } = makeApprovableGithub({ checkRuns: [], branchRulesImpl: refused(403) });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^no checks on head SHA yet; required checks: the rulesets of develop \(403\) could not be read/);
});

test('required checks: any other read failure is an evaluation failure, never an approval', async () => {
  const core = makeCore();
  const { github, calls } = makeApprovableGithub({ branchRulesImpl: refused(500) });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^evaluation failed: 500/);
  assert.equal(calls.createReview.length, 0);
});

test('required checks: allow-no-checks does not pass a required check that has not been reported', async () => {
  await withEnv({ AUTO_APPROVE_ALLOW_NO_CHECKS: 'true' }, async () => {
    const core = makeCore();
    const { github, calls } = makeApprovableGithub({ checkRuns: [], branchRules: [requiredRule('CI')] });
    const result = await decide({ github, core, context: makeContext() });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'required check not reported yet: CI');
    assert.equal(calls.createReview.length, 0);
  });
});

test('required checks: a failing check comes first, so the withdrawal still happens', async () => {
  const core = makeCore();
  const { github, calls } = makeFakeGithub({
    checkRuns: [{ ...SOCKET_OK, conclusion: 'failure' }],
    branchRules: [requiredRule('CI')],
    reviews: [{ id: 7, state: 'APPROVED', submitted_at: '2026-04-16T10:00:00Z', user: { login: 'axeptio-bot' } }],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'skip');
  assert.match(result.reason, /^failing check: Socket Security/);
  assert.equal(calls.dismiss.length, 1);
});

test('required checks: a running check is named before an unreported one', async () => {
  const core = makeCore();
  const { github } = makeApprovableGithub({
    checkRuns: [{ ...SOCKET_OK, status: 'in_progress', conclusion: null }],
    branchRules: [requiredRule('CI')],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.reason, `check still running: ${SOCKET_OK.name}`);
});

// The run's own check and an unfinished companion check are dropped from the
// gate, but they are on the head, so a ruleset requiring them is satisfied.
test('required checks: this job\'s own check counts as reported', async () => {
  const core = makeCore();
  const { github } = makeApprovableGithub({
    checkRuns: [CI_OK, {
      name: 'auto-approve', status: 'in_progress', conclusion: null, started_at: '2026-04-15T10:02:00Z',
      app: { id: 15368 }, details_url: 'https://github.com/x/y/actions/runs/111/job/1',
    }],
    branchRules: [requiredRule('auto-approve')],
  });
  const result = await decide({ github, core, context: makeContext() });
  assert.equal(result.decision, 'approved', result.reason);
});

test('required checks: read once per run, even when the review wait gates the checks again', async () => {
  await withEnv({ AUTO_APPROVE_COPILOT_WAIT_SECONDS: '30', AUTO_APPROVE_COPILOT_POLL_MS: '5' }, async () => {
    const core = makeCore();
    const { github, calls, state } = makePollingGithub(
      [[CI_OK, { ...CI_OK, name: 'CI' }]],
      {
        reviewSequence: [[], [CLEAN_COPILOT_REVIEW]],
        reviewComments: { 1: [] },
        branchRules: [requiredRule('CI')],
      },
    );
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.decision, 'approved', result.reason);
    assert.ok(state.calls >= 2, 'the checks were gated again after the wait');
    assert.equal(calls.branchRules.length, 1);
    assert.equal(calls.getBranch.length, 1);
  });
});

// Decided: a missing required check ends the run like a running one does; the
// Copilot wait is not extended for it. CI's own completion re-enters.
test('required checks: with the Copilot wait on, an unreported required check still skips at once', async () => {
  await withEnv({ AUTO_APPROVE_COPILOT_WAIT_SECONDS: '30', AUTO_APPROVE_COPILOT_POLL_MS: '5' }, async () => {
    const core = makeCore();
    const { github, calls, state } = makePollingGithub([[SOCKET_OK]], {
      reviews: [CLEAN_COPILOT_REVIEW], reviewComments: { 1: [] }, branchRules: [requiredRule('CI')],
    });
    const result = await decide({ github, context: makeContext(), core, sleep: realSleep });
    assert.equal(result.reason, 'required check not reported yet: CI');
    assert.equal(state.calls, 1);
    assert.equal(calls.createReview.length, 0);
  });
});

test('required checks: a sweep reads each base once', async () => {
  const core = sweepCore();
  const { github, calls } = makeSweepGithub([openPr(42), openPr(43)], { branchRules: [requiredRule('ci')] });
  const result = await decide({ github, context: makeSweepContext(), core });
  assert.equal(result.decision, 'approved', result.reason);
  assert.equal(calls.branchRules.length, 1);
  assert.equal(calls.getBranch.length, 1);
});
