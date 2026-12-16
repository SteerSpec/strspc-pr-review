// SPDX-License-Identifier: Apache-2.0
//
// Tests lib.sh's gh wrapper against a fake gh: it retries GitHub's transient
// failures and nothing else. A retry must not change what a call returns, and
// must never turn a real refusal into a pass.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIB = path.join(__dirname, '..', '..', 'e2e', 'pr-auto-approve', 'lib.sh');

// lib.sh needs Bash 4+, which macOS doesn't ship.
const bash = spawnSync('bash', ['-c', 'echo ${BASH_VERSINFO[0]}'], { encoding: 'utf8' });
const skip = !(Number(bash.stdout) >= 4) && 'needs Bash 4+ as `bash` on PATH';

// Each element is one call's answer: [exit code, stdout, stderr]. The fake also
// records each call's arguments and stdin.
function run(answers, command, { stdin = '', retries = 3, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gh-'));
  fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answers));
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs'), dir = ${JSON.stringify(dir)};
const calls = fs.existsSync(dir + '/calls.json') ? JSON.parse(fs.readFileSync(dir + '/calls.json')) : [];
let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch {}
calls.push({ args: process.argv.slice(2), stdin: input, token: process.env.GH_TOKEN });
fs.writeFileSync(dir + '/calls.json', JSON.stringify(calls));
const answers = JSON.parse(fs.readFileSync(dir + '/answers.json'));
const [rc, out, err] = answers[Math.min(calls.length, answers.length) - 1];
process.stdout.write(out); process.stderr.write(err); process.exit(rc);
`,
    { mode: 0o755 },
  );
  const result = spawnSync('bash', ['-c', `set -euo pipefail; source "${LIB}"; ${command}`], {
    encoding: 'utf8',
    input: stdin,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, E2E_GH_RETRIES: String(retries), E2E_GH_RETRY_DELAY: '0', ...env },
  });
  const calls = JSON.parse(fs.readFileSync(path.join(dir, 'calls.json'), 'utf8'));
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...result, calls };
}

const BAD_GATEWAY = [1, '<html>502</html>', 'HTTP 502: 502 Bad Gateway (https://api.github.com/graphql)\n'];
const WENT_WRONG = [1, '', 'GraphQL: Something went wrong while executing your query on 2026-11-02T16:09:46Z.\n'];

test('a 502 is retried, and only the successful attempt reaches stdout', { skip }, () => {
  const r = run([BAD_GATEWAY, BAD_GATEWAY, [0, 'ok-output\n', '']], 'gh api repos/o/r');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'ok-output\n');
  assert.equal(r.calls.length, 3);
});

test("GraphQL's catch-all error is retried with the same stdin", { skip }, () => {
  const r = run([WENT_WRONG, [0, '{}', '']], 'echo "{\\"query\\":1}" | gh api graphql --input - >/dev/null');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls.map((c) => c.stdin), ['{"query":1}\n', '{"query":1}\n']);
});

test('a connection that never reached GitHub is retried', { skip }, () => {
  const dropped = [
    [1, '', 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n'],
    [1, '', 'Get "https://api.github.com/repos/o/r": dial tcp 20.250.119.72:443: i/o timeout\n'],
    [1, '', 'Post "https://api.github.com/graphql": read tcp 10.0.0.2:5000->20.250.119.72:443: read: connection reset by peer\n'],
  ];
  const r = run([...dropped, [0, 'ok-output\n', '']], 'gh api repos/o/r');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'ok-output\n');
  assert.equal(r.calls.length, 4);
});

test('a 4xx is not retried and keeps its exit code and message', { skip }, () => {
  const r = run([[1, '{"message":"Not Found"}', 'gh: Not Found (HTTP 404)\n'], [0, 'never', '']], 'gh api repos/o/r');
  assert.equal(r.status, 1);
  assert.equal(r.calls.length, 1);
  assert.match(r.stderr, /HTTP 404/);
  assert.equal(r.stdout, '{"message":"Not Found"}');
});

test('a refusal that is not transient fails at once', { skip }, () => {
  const refused = [1, '', 'GraphQL: Pull request is not mergeable (mergePullRequest)\n'];
  const r = run([refused, [0, '', '']], 'gh pr merge 1 --merge');
  assert.equal(r.status, 1);
  assert.equal(r.calls.length, 1);
});

test('it gives up after E2E_GH_RETRIES retries and returns the failure', { skip }, () => {
  const r = run([BAD_GATEWAY], 'gh api repos/o/r', { retries: 2 });
  assert.equal(r.status, 1);
  assert.equal(r.calls.length, 3);
  assert.match(r.stderr, /HTTP 502/);
});

// wait_for_ci when GitHub starts no CI: one reopen, then a failure that names GitHub.
const NO_CHECKS = [0, '{"check_runs":[{"name":"auto-approve","status":"completed"}]}', ''];
const ONE_DONE = [0, '{"check_runs":[{"name":"check","status":"completed"}]}', ''];
const HEAD = [0, 'abc123\n', ''];
const WAIT = { E2E_NUDGE_AFTER: '0', E2E_POLL_INTERVAL: '0', E2E_REPO: 'o/r' };

test('wait_for_ci reopens a PR once when no CI starts, and then sees it', { skip }, () => {
  const r = run([HEAD, NO_CHECKS, [0, '', ''], [0, '', ''], HEAD, ONE_DONE], 'wait_for_ci 7', {
    env: { ...WAIT, E2E_TIMEOUT: '30' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    r.calls.filter((c) => c.args[0] === 'pr').map((c) => c.args.slice(0, 2)),
    [['pr', 'close'], ['pr', 'reopen']],
  );
});

test('wait_for_ci blames GitHub when no CI ever starts', { skip }, () => {
  const r = run([HEAD, NO_CHECKS, [0, '', ''], [0, '', ''], HEAD, NO_CHECKS], 'wait_for_ci 7', {
    env: { ...WAIT, E2E_TIMEOUT: '1' },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /GitHub never started CI on PR #7/);
  assert.equal(r.calls.filter((c) => c.args[1] === 'reopen').length, 1);
});

test('a failed reopen stops the wait instead of polling a closed PR', { skip }, () => {
  const r = run([HEAD, NO_CHECKS, [0, '', ''], [1, '', 'gh: Forbidden (HTTP 403)\n']], 'wait_for_ci 7', {
    env: { ...WAIT, E2E_TIMEOUT: '30' },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /closed PR #7 to trigger CI again, and could not reopen it/);
});

test('wait_for_ci does not blame GitHub CI when it never read the check runs', { skip }, () => {
  const r = run([HEAD, [1, '', 'gh: Not Found (HTTP 404)\n']], 'wait_for_ci 7', {
    env: { ...WAIT, E2E_TIMEOUT: '1' },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not read the check runs on PR #7/);
  assert.equal(r.calls.filter((c) => c.args[0] === 'pr').length, 0);
});

test('a CI timeout says which head it watched and what was still pending', { skip }, () => {
  const running = [0, '{"check_runs":[{"name":"check","status":"in_progress"}]}', ''];
  const polls = Array.from({ length: 500 }, () => [HEAD, running]).flat();
  const r = run(polls, 'wait_for_ci 7', { env: { ...WAIT, E2E_TIMEOUT: '1' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /timed out waiting for CI on PR #7: at head abc123, 1 of 1 check\(s\) still pending/);
});

test('a retry note stays out of output captured with 2>&1', { skip }, () => {
  const r = run([BAD_GATEWAY, [0, 'abc123', '']], 'x=$(gh api repos/o/r 2>&1); printf "<%s>" "$x"');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '<abc123>');
  assert.match(r.stderr, /transient GitHub error/);
});

test('a command run as the bot passes its token to every attempt', { skip }, () => {
  const r = run([BAD_GATEWAY, [0, 'ok', '']], 'E2E_BOT_TOKEN=bot-token as_bot gh api user');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls.map((c) => c.token), ['bot-token', 'bot-token']);
});

// Reading a branch that was created moments earlier can 404 for a while: the
// release scenarios create one with the admin token and commit to it as the bot.
const REF_404 = [1, '{"message":"Not Found"}', 'gh: Not Found (HTTP 404)\n'];
const REF = [0, 'abc123\n', ''];
const REF_ENV = { E2E_REPO: 'o/r', E2E_REF_RETRY_DELAY: '0' };
const refReads = (r) => r.calls.filter((c) => c.args[1] === 'repos/o/r/git/ref/heads/rel').length;

test('commit_file retries a 404 on a just-created branch, then commits on its head', { skip }, () => {
  const r = run([REF_404, REF_404, REF, [0, '{}', '']], 'commit_file rel a.txt hi msg', { env: REF_ENV });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(refReads(r), 3);
  assert.equal(JSON.parse(r.calls[3].stdin).variables.i.expectedHeadOid, 'abc123');
});

test('commit_dir and delete_file retry a 404 on the branch the same way', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-dir-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hi');
  const d = run([REF_404, REF, [0, 'def456\n', '']], `commit_dir rel "${dir}" msg`, { env: REF_ENV });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(d.status, 0, d.stderr);
  assert.equal(refReads(d), 2);
  const x = run([REF_404, REF, [0, '{}', '']], 'delete_file rel a.txt msg', { env: REF_ENV });
  assert.equal(x.status, 0, x.stderr);
  assert.equal(refReads(x), 2);
});

test('a branch that stays 404 fails after E2E_REF_TRIES reads, naming the branch', { skip }, () => {
  const r = run([REF_404], 'commit_file rel a.txt hi msg', { env: { ...REF_ENV, E2E_REF_TRIES: '4' } });
  assert.equal(r.status, 1);
  assert.equal(refReads(r), 4);
  assert.match(r.stderr, /could not read branch rel in o\/r, gave up after 4 of 4 reads/);
  assert.equal(r.calls.length, 4, 'no commit is attempted');
});

test('a ref read that fails with anything but a 404 is not retried', { skip }, () => {
  const r = run([[1, '', 'gh: Forbidden (HTTP 403)\n'], REF], 'commit_file rel a.txt hi msg', { env: REF_ENV });
  assert.equal(r.status, 1);
  assert.equal(refReads(r), 1);
  assert.match(r.stderr, /HTTP 403/);
  assert.match(r.stderr, /could not read branch rel in o\/r, gave up after 1 of 5 reads/);
});
