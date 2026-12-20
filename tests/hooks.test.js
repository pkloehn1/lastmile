'use strict';
// Recorded hook payloads in, decisions out, against scratch repositories and a fake gh.
// Every probe input from the review of the first build is a case here, with the corrected expectation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const pathTools = require('node:path');
const childProcess = require('node:child_process');

const PLUGIN_ROOT = pathTools.join(__dirname, '..');
const scratch = fileSystem.mkdtempSync(pathTools.join(operatingSystem.tmpdir(), 'lastmile-test-'));
// Fake forge CLIs: each answers from <script>.json and logs its arguments to <script>.calls.
// The answer is an array (printed as JSON), {sleep: ms}, null (exit 1), or {error: text} (that text, exit 1),
// or {byDirectory: {<repository folder name>: answer}} for an answer that depends on where it runs.
const FAKE_FORGE = [
  "const fileSystem = require('fs');",
  "fileSystem.appendFileSync(__filename + '.calls', JSON.stringify(process.argv.slice(2)) + '\\n');",
  "let answer = JSON.parse(fileSystem.readFileSync(__filename + '.json', 'utf8'));",
  "if (answer && answer.byDirectory) answer = answer.byDirectory[require('path').basename(process.cwd())] || [];",
  'if (answer && answer.sleep) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, answer.sleep); process.stdout.write("[]"); }',
  'else if (answer && answer.error) { process.stderr.write(answer.error); process.exit(1); }',
  'else if (answer && answer.text) process.stdout.write(answer.text);',
  'else if (answer === null) process.exit(1);',
  'else process.stdout.write(JSON.stringify(answer));',
].join('\n');
const fakeGh = pathTools.join(scratch, 'fake-gh.js');
const fakeGlab = pathTools.join(scratch, 'fake-glab.js');
fileSystem.writeFileSync(fakeGh, FAKE_FORGE);
fileSystem.writeFileSync(fakeGlab, FAKE_FORGE);
fileSystem.writeFileSync(`${fakeGlab}.json`, '[]');
Object.assign(process.env, { CLAUDE_PLUGIN_DATA: pathTools.join(scratch, 'state'), LASTMILE_GH: fakeGh, LASTMILE_GLAB: fakeGlab, BUSY: '' });
for (const variable of ['LASTMILE_GATE', 'LASTMILE_DISABLE', 'LASTMILE_SUBAGENT_CREATE', 'LASTMILE_DEADLINE_MS']) delete process.env[variable];
const lastmile = require('../hooks/lastmile.js');

const GIT_IDENTITY = ['-c', 'commit.gpgsign=false', '-c', 'user.name=lastmile-test', '-c', 'user.email=test@example.invalid', '-c', 'init.defaultBranch=main'];
const OPEN_PULL_REQUEST = [{ number: 7, headRefName: 'feat/open', title: 'Open thing' }];

function setGh(answer) {
  fileSystem.writeFileSync(`${fakeGh}.json`, JSON.stringify(answer));
}

function setGlab(answer) {
  fileSystem.writeFileSync(`${fakeGlab}.json`, JSON.stringify(answer));
}

// The calls each fake received since the last look.
function takeCalls(fakeScript) {
  const logFile = `${fakeScript}.calls`;
  const calls = fileSystem.existsSync(logFile) ? fileSystem.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  fileSystem.rmSync(logFile, { force: true });
  return calls;
}

function gitIn(repo, ...gitArguments) {
  return childProcess.execFileSync('git', [...GIT_IDENTITY, '-C', repo, ...gitArguments], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
}

function makeRepo(name) {
  const remote = pathTools.join(scratch, `${name}.git`);
  const work = pathTools.join(scratch, name);
  childProcess.execFileSync('git', [...GIT_IDENTITY, 'init', '--bare', remote], { stdio: 'ignore' });
  childProcess.execFileSync('git', [...GIT_IDENTITY, 'init', work], { stdio: 'ignore' });
  fileSystem.writeFileSync(pathTools.join(work, 'README.md'), 'scratch\n');
  fileSystem.writeFileSync(pathTools.join(work, '.gitignore'), 'build/\n');
  for (const gitArguments of [['add', '-A'], ['commit', '-m', 'initial'], ['remote', 'add', 'origin', remote],
    ['push', '-u', 'origin', 'main'], ['remote', 'set-head', 'origin', 'main']]) gitIn(work, ...gitArguments);
  // A GitHub origin after the push, so the gate asks the fake gh; a local-path origin makes no forge call.
  gitIn(work, 'remote', 'set-url', 'origin', githubOrigin(name));
  return work;
}

function githubOrigin(name) {
  return `https://github.com/lastmile-test/${name.replace(/\s/g, '-')}.git`;
}

function addBranch(repo, branchName, stayOnIt = false) {
  gitIn(repo, 'switch', '-c', branchName);
  fileSystem.writeFileSync(pathTools.join(repo, `${branchName.replace(/\//g, '-')}.txt`), branchName);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-m', `work on ${branchName}`);
  if (!stayOnIt) gitIn(repo, 'switch', 'main');
}

// The spelling the hook keys and prints a directory by: git's, not os.tmpdir()'s (an 8.3 short name on some Windows hosts).
function canonical(directory) {
  return fileSystem.realpathSync.native(directory);
}

function outcome(response) {
  if (!response) return 'silent';
  const specific = response.hookSpecificOutput || {};
  return specific.permissionDecision || response.decision || (specific.additionalContext ? 'context' : 'message');
}

function gateOn(commandText, cwd, toolName = 'Bash', extra = {}) {
  return outcome(lastmile.gate({ session_id: 'gate', tool_name: toolName, tool_input: { command: commandText }, cwd, permission_mode: 'default', ...extra }));
}

const LAUNCHER = JSON.parse(fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
const GATE_COMMAND = LAUNCHER.PreToolUse[0].hooks[0].command;

// Run a role as Claude Code would: the hooks.json command line through a shell, payload on stdin.
function runHook(roleName, payload, environment = {}, shell = 'sh') {
  const commandLine = GATE_COMMAND.replace("main('gate')", `main('${roleName}')`);
  const shellArguments = isPowerShell(shell) ? ['-NoProfile', '-Command', commandLine] : ['-c', commandLine];
  const result = childProcess.spawnSync(shell, shellArguments, {
    input: typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload),
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, ...environment }, encoding: 'utf8', timeout: 120000,
  });
  return { stdout: result.stdout || '', status: result.status };
}

function isPowerShell(shell) {
  return shell === 'pwsh' || shell === 'powershell';
}

const hasShell = (name) => childProcess.spawnSync(name, isPowerShell(name) ? ['-NoProfile', '-Command', 'exit 0'] : ['-c', 'exit 0']).status === 0;

const busy = makeRepo('busy repo');
addBranch(busy, 'feat/open');
const quiet = makeRepo('quiet');
process.env.BUSY = busy;

test.after(() => fileSystem.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

test('the gate reads structure, never text: mentions of a creation are not creations', () => {
  setGh(OPEN_PULL_REQUEST);
  const mentions = [
    ['Bash', 'grep -rn "git switch -c" hooks/'], ['Bash', "echo 'gh issue create'"],
    ['Bash', 'git commit -m "git switch -c foo; gh pr create"'], ['Bash', 'cat <<EOF > notes.md\ngit switch -c x\nEOF'],
    ['Bash', "echo 'git branch new'"], ['PowerShell', "git commit -m @'\nRename the branch name, it's wrong\n'@"],
    ['PowerShell', "git commit -m @'\ndocs: gh api isn't needed\n'@"], ['Bash', "printf $'it\\'s the branch list\\n'"],
    ['PowerShell', 'Write-Host "the `"branch`" name"'], ['Bash', 'ls -la'], ['Bash', 'gh issue list'],
    ['Bash', 'gh pr view 3 --json title'], ['Bash', 'gh api -X PATCH repos/o/r/issues/3 -f state=closed'],
    ['Bash', 'gh api repos/o/r/issues/3/comments -f body=x'], ['Bash', 'git worktree add ../w feat/open'],
    ['Bash', 'git branch --no-color'], ['Bash', "git branch --list 'feat/*'"], ['Bash', 'git branch -vva'],
    ['Bash', 'git branch -v --abbrev=7'], ['Bash', 'git branch --color=never'],
    ['Bash', 'git commit -F - <<\'EOF\'\ngit checkout -b inside-a-message\nEOF'],
  ];
  for (const [toolName, commandText] of mentions) assert.equal(gateOn(commandText, busy, toolName), 'silent', commandText);
});

test('commands that create nothing pass: read-only flag clusters and resets of existing branches', () => {
  setGh(OPEN_PULL_REQUEST);
  for (const commandText of ['git branch -dr origin/old', 'git branch -rd origin/old', 'git branch -Dq old',
    'git branch -f feat/open HEAD', 'git checkout -B main origin/main', 'git switch -C main origin/main']) {
    assert.equal(gateOn(commandText, busy), 'silent', commandText);
  }
});

test('every recognised creation is denied beside open work', () => {
  setGh(OPEN_PULL_REQUEST);
  const creations = [
    ['Bash', 'git switch -c fix/x', busy], ['Bash', 'git checkout -b x', busy], ['Bash', 'git branch topic', busy],
    ['Bash', 'git worktree add ../w2 -b y', busy], ['Bash', 'git worktree add ../newname', busy],
    ['Bash', 'git stash branch stashed', busy], ['Bash', 'gh pr create --fill', busy],
    ['Bash', 'gh issue develop 3', busy], ['Bash', 'gh api /repos/o/r/pulls -f title=x', busy],
    ['Bash', 'gh api -X POST repos/o/r/git/refs -f ref=refs/heads/x', busy],
    ['Bash', "gh api graphql -f query='mutation{createPullRequest(input:{}){pullRequest{id}}}'", busy],
    ['Bash', "gh api graphql -f query='mutation{createRef(input:{}){ref{id}}}'", busy],
    ['Bash', 'glab mr create --fill', busy],
    ['Bash', 'echo $(git switch -c x)', busy], ['Bash', 'echo `git switch -c x`', busy],
    ['Bash', "bash -lc 'git switch -c x'", busy], ['Bash', "sh -ec 'git switch -c x'", busy],
    ['Bash', 'cd "$BUSY" && git switch -c x', quiet], ['Bash', 'git -C "$BUSY" switch -c x', quiet],
    ['PowerShell', 'git -C $env:BUSY switch -c x', quiet], ['Bash', 'cd nope && git switch -c x', busy],
    ['Bash', 'sudo -u me git switch -c x', busy], ['Bash', 'echo x | xargs git switch -c', busy],
    ['Bash', 'git -c core.pager=cat switch -c x', busy], ['Bash', 'git status; git switch -c x', busy],
    ['Bash', 'git log | head -1 | git switch -c x', busy], ['Bash', 'git switch -c feat/café', busy],
    ['Bash', 'cat <<EOF\nhi\nEOF\ngit switch -c x', busy], ['Bash', 'git status\ngit checkout -b x', busy],
    ['Bash', '"C:/Program Files/Git/bin/git.exe" switch -c x', busy],
    ['PowerShell', '& "C:\\Program Files\\Git\\cmd\\git.exe" checkout -b x', busy],
    ['PowerShell', 'gh pr create --fill', busy], ['PowerShell', 'git worktree add ../w3 -b z', busy],
    ['PowerShell', "gh pr create -t x --body @'\nIt's broken\n'@", busy],
    ['PowerShell', `Set-Location '${busy}'; git switch -c x`, quiet], ['Bash', `git -C "${busy}" switch -c x`, quiet],
    ['Bash', `(cd "${busy}" && git branch y)`, quiet],
  ];
  for (const [toolName, commandText, cwd] of creations) assert.equal(gateOn(commandText, cwd, toolName), 'deny', `${toolName}: ${commandText}`);
});

test('a creation is judged in the repository its command runs in, not the session’s', () => {
  const repoA = makeRepo('repo-a');
  const repoB = makeRepo('repo-b');
  setGh({ byDirectory: { 'repo-a': OPEN_PULL_REQUEST } });
  // Git Bash spells C:\x as /c/x; on other systems the path is already POSIX.
  const bashPath = (directory) => (process.platform === 'win32'
    ? directory.replace(/^([A-Za-z]):/, (whole, drive) => `/${drive.toLowerCase()}`).replace(/\\/g, '/') : directory);
  const intoB = [
    ['Bash', `cd "${repoB}" && git worktree add -b chore/new-branch .claude/worktrees/x origin/main`],
    ['Bash', `cd "${bashPath(repoB)}" && git worktree add -b chore/new-branch .claude/worktrees/x origin/main`],
    ['Bash', `pushd "${bashPath(repoB)}"; git switch -c x`], ['Bash', 'cd .. && cd repo-b && git switch -c x'],
    ['Bash', `git -C "${repoB}" switch -c x`], ['Bash', `git -C "${bashPath(repoB)}" switch -c x`],
    ['PowerShell', `Set-Location '${repoB}'; git switch -c x`], ['PowerShell', `cd '${repoB}'; git switch -c x`],
  ];
  for (const [toolName, commandText] of intoB) assert.equal(gateOn(commandText, repoA, toolName), 'silent', `${toolName}: ${commandText}`);
  for (const commandText of [`cd "${repoA}" && git switch -c x`, `cd "${bashPath(repoA)}" && git switch -c x`, `git -C "${bashPath(repoA)}" branch y`]) {
    const reason = lastmile.gate({ session_id: 'gate', tool_name: 'Bash', tool_input: { command: commandText }, cwd: repoB, permission_mode: 'default' })
      ?.hookSpecificOutput?.permissionDecisionReason || '';
    assert.ok(reason.includes(`Checkout: ${canonical(repoA)}`), `${commandText} is refused, naming repo-a:\n${reason}`);
  }
  // A directory that cannot be resolved (a variable, a substitution) is refused wherever the session is.
  for (const commandText of ['cd "$LASTMILE_UNSET_DIRECTORY" && git switch -c x', 'cd "$(git rev-parse --show-toplevel)/sub" && git switch -c x']) {
    assert.equal(gateOn(commandText, repoA), 'deny', `${commandText} from repo-a`);
    assert.equal(gateOn(commandText, repoB), 'deny', `${commandText} from repo-b`);
  }
});

function decisionLog(sessionId) {
  const logFile = pathTools.join(process.env.CLAUDE_PLUGIN_DATA, 'sessions', `${sessionId}.log.jsonl`);
  return fileSystem.existsSync(logFile) ? fileSystem.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
}

const reasonOf = (response) => response.hookSpecificOutput.permissionDecisionReason;

test('a split typed with nothing refused first is refused and grants nothing (R1)', () => {
  setGh(OPEN_PULL_REQUEST);
  const typed = lastmile.prompt({ session_id: 'r1', prompt: 'lastmile split ok', cwd: busy }).reason;
  assert.match(typed, /: Nothing approved: nothing has been refused this session/);
  assert.match(contextOf(lastmile.expand(expandPayload('split', 'r1'))), /Nothing approved: nothing has been refused this session/);
  const control = lastmile.gate(toolPayload(controlForm('split'), 'r1'));
  assert.equal(outcome(control), 'deny', 'the control form does not ask the user to approve nothing');
  assert.match(reasonOf(control), /nothing has been refused this session/);
  assert.equal(lastmile.loadState('r1').split_ok, undefined);
  assert.equal(gateOn('git switch -c after-r1', busy, 'Bash', { session_id: 'r1' }), 'deny', 'the next creation is still denied');
  assert.ok(decisionLog('r1').some((entry) => entry.decision === 'user-split' && entry.target === ''), 'the refused approval is logged with no target');
});

test('one refusal and a bare split grants it, naming it in full', () => {
  setGh(OPEN_PULL_REQUEST);
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'one-entry' }), 'deny');
  const answer = lastmile.prompt({ session_id: 'one-entry', prompt: 'lastmile split ok', cwd: busy }).reason;
  assert.ok(answer.includes('Approved: ') && answer.includes('Repository: lastmile-test/busy-repo (GitHub, github.com)')
    && answer.includes(`Checkout: ${canonical(busy)}`) && /Branch: main \(tip [0-9a-f]{7}\)/.test(answer), answer);
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'one-entry' }), 'silent');
  assert.deepEqual(lastmile.loadState('one-entry').refused, [], 'the granted entry leaves the list once its creation is let through');
});

test('the control-form split grants the refusal it showed when it asked, not one made after', () => {
  const pinX = makeRepo('pin-x');
  const pinY = makeRepo('pin-y');
  setGh(OPEN_PULL_REQUEST);
  assert.equal(gateOn('git switch -c a', pinX, 'Bash', { session_id: 'pin' }), 'deny');
  const split = toolPayload(controlForm('split'), 'pin');
  const asked = reasonOf(lastmile.gate(split));
  assert.ok(asked.includes('Repository: lastmile-test/pin-x (GitHub, github.com)') && asked.includes(`Checkout: ${canonical(pinX)}`), asked);
  assert.equal(gateOn('git switch -c b', pinY, 'Bash', { session_id: 'pin' }), 'deny', 'a denial between the ask and the confirm');
  const answer = contextOf(lastmile.record(ranPayload(split)));
  assert.match(answer, /Approved: [\s\S]*Repository: lastmile-test\/pin-x \(GitHub, github\.com\)/);
  assert.equal(gateOn('git switch -c b', pinY, 'Bash', { session_id: 'pin' }), 'deny', 'Y was not asked about');
  assert.equal(gateOn('git switch -c a', pinX, 'Bash', { session_id: 'pin' }), 'silent', 'X was');
  assert.ok(decisionLog('pin').some((entry) => entry.decision === 'ask-control' && entry.target === 'github:github.com/lastmile-test/pin-x'));
});

test('several refusals: a bare split lists them and grants nothing; a number grants that one only, and numbers stay put', () => {
  const repoA = makeRepo('two-a');
  const repoB = makeRepo('two-b');
  setGh(OPEN_PULL_REQUEST);
  assert.equal(gateOn('git switch -c x', repoA, 'Bash', { session_id: 'two' }), 'deny');
  assert.equal(gateOn('git switch -c x', repoB, 'Bash', { session_id: 'two' }), 'deny');
  assert.equal(gateOn('git switch -c y', repoA, 'Bash', { session_id: 'two' }), 'deny', 'refused again: its entry is updated where it is');
  const bare = lastmile.prompt({ session_id: 'two', prompt: 'lastmile split ok', cwd: repoA }).reason;
  assert.match(bare, /Nothing approved/);
  assert.match(bare, /^1\. Repository: lastmile-test\/two-a \(GitHub, github\.com\)$/m, 'in the order first refused');
  assert.match(bare, /^2\. Repository: lastmile-test\/two-b \(GitHub, github\.com\)$/m);
  assert.match(bare, /lastmile split ok <n>/);
  assert.equal(lastmile.loadState('two').split_ok, undefined);
  const control = lastmile.gate(toolPayload(controlForm('split'), 'two'));
  assert.equal(outcome(control), 'deny', 'no confirm prompt for a choice not yet made');
  assert.match(reasonOf(control), /^1\. Repository: lastmile-test\/two-a/m);
  assert.match(reasonOf(control), /control split <n>/);
  assert.match(lastmile.prompt({ session_id: 'two', prompt: 'lastmile split ok 3', cwd: repoA }).reason, /Nothing approved: there is no number 3[\s\S]*^2\. Repository/m);
  assert.equal(lastmile.loadState('two').split_ok, undefined, 'an out-of-range number grants nothing');
  const status = lastmile.prompt({ session_id: 'two', prompt: 'lastmile status', cwd: repoA }).reason;
  assert.match(status, /^1\. Repository: lastmile-test\/two-a[\s\S]*^2\. Repository: lastmile-test\/two-b/m);
  const chosen = lastmile.prompt({ session_id: 'two', prompt: 'lastmile split ok 1', cwd: repoA }).reason;
  assert.ok(chosen.includes('Approved: ') && chosen.includes('Repository: lastmile-test/two-a (GitHub, github.com)')
    && chosen.includes(`Checkout: ${canonical(repoA)}`) && !chosen.includes('two-b'), chosen);
  assert.equal(gateOn('git switch -c x', repoB, 'Bash', { session_id: 'two' }), 'deny', 'the other is not covered');
  assert.equal(gateOn('git switch -c x', repoA, 'Bash', { session_id: 'two' }), 'silent', 'the chosen one is');
  const keyA = 'github:github.com/lastmile-test/two-a';
  assert.ok(decisionLog('two').some((entry) => entry.decision === 'user-split' && entry.target === keyA));
  assert.ok(decisionLog('two').some((entry) => entry.decision === 'allow-split-ok' && entry.target === keyA));
  assert.deepEqual(lastmile.loadState('two').refused.map((entry) => entry.key), ['github:github.com/lastmile-test/two-b']);
  assert.match(lastmile.prompt({ session_id: 'two', prompt: 'lastmile status', cwd: repoA }).reason, /^2\. Repository: lastmile-test\/two-b/m,
    'a number shown once stays its entry after another is used');
  const numbered = toolPayload(controlForm('split 2'), 'two-control');
  assert.equal(gateOn('git switch -c x', repoA, 'Bash', { session_id: 'two-control' }), 'deny');
  assert.equal(gateOn('git switch -c x', repoB, 'Bash', { session_id: 'two-control' }), 'deny');
  assert.match(reasonOf(lastmile.gate(numbered)), /^lastmile: let one new branch or pull request through beside open work\?\nRepository: lastmile-test\/two-b/);
  lastmile.record(ranPayload(numbered));
  assert.equal(gateOn('git switch -c x', repoB, 'Bash', { session_id: 'two-control' }), 'silent');
  assert.match(contextOf(lastmile.expand({ ...expandPayload('split', 'two-slash'), command_args: '1' })), /Nothing approved: nothing has been refused/);
  assert.equal(gateOn('git switch -c x', repoA, 'Bash', { session_id: 'two-slash' }), 'deny');
  assert.equal(gateOn('git switch -c x', repoB, 'Bash', { session_id: 'two-slash' }), 'deny');
  for (const notANumber of ['x', '1e0', ' 0x1', '+1', '1.0']) {
    assert.match(contextOf(lastmile.expand({ ...expandPayload('split', 'two-slash'), command_args: notANumber })),
      /Nothing approved[\s\S]*^2\. Repository/m, `/lastmile:split ${notANumber}`);
    assert.equal(lastmile.loadState('two-slash').split_ok, undefined, `/lastmile:split ${notANumber} grants nothing`);
  }
  assert.match(contextOf(lastmile.expand({ ...expandPayload('split', 'two-slash'), command_args: '2' })), /Approved: [\s\S]*two-b/);
  assert.equal(gateOn('git switch -c x', repoA, 'Bash', { session_id: 'two-slash' }), 'deny', '/lastmile:split 2 grants entry 2 only');
  assert.equal(gateOn('git switch -c x', repoB, 'Bash', { session_id: 'two-slash' }), 'silent');
});

test('a shell creation in a checkout and an MCP creation naming the same repository share one key', () => {
  const same = makeRepo('same-key');
  setGh(OPEN_PULL_REQUEST);
  const mcp = (sessionId) => outcome(lastmile.gate({ session_id: sessionId, tool_name: 'mcp__github__create_branch',
    tool_input: { owner: 'LastMile-Test', repo: 'same-key', branch: 'x' }, cwd: quiet, permission_mode: 'default' }));
  assert.equal(gateOn('git switch -c x', same, 'Bash', { session_id: 'same-shell' }), 'deny');
  lastmile.prompt({ session_id: 'same-shell', prompt: 'lastmile split ok', cwd: same });
  assert.equal(mcp('same-shell'), 'silent', 'an approval given after the shell denial covers the MCP creation');
  assert.equal(mcp('same-mcp'), 'deny');
  lastmile.prompt({ session_id: 'same-mcp', prompt: 'lastmile split ok', cwd: quiet });
  assert.equal(gateOn('git switch -c x', same, 'Bash', { session_id: 'same-mcp' }), 'silent', 'and the other way round');
  const targets = [...decisionLog('same-shell'), ...decisionLog('same-mcp')].filter((entry) => entry.decision === 'deny').map((entry) => entry.target);
  assert.deepEqual([...new Set(targets)], ['github:github.com/lastmile-test/same-key']);
});

test('the same path on GitHub and on GitLab is two repositories: approvals and local commits do not cross', () => {
  const cross = makeRepo('cross-forge');
  addBranch(cross, 'work/cross', true);
  setGh([]);
  setGlab([]);
  const mcp = (toolName, toolInput, sessionId = 'cross') => outcome(lastmile.gate({ session_id: sessionId, tool_name: toolName,
    tool_input: { branch: 'x', ...toolInput }, cwd: cross, permission_mode: 'default' }));
  const onGitLab = ['mcp__gitlab-local__create_branch', { project_id: 'lastmile-test%2Fcross-forge' }];
  const onGitHub = ['mcp__github__create_branch', { owner: 'lastmile-test', repo: 'cross-forge' }];
  assert.equal(mcp(...onGitLab), 'silent', "the GitHub checkout's unpushed commits are not the GitLab project's work");
  assert.equal(mcp(...onGitHub), 'deny', "they are the GitHub repository's");
  setGlab([{ iid: 2, source_branch: 'feat/gl', title: 'Open on GitLab' }]);
  assert.equal(mcp(...onGitLab, 'cross-split'), 'deny');
  lastmile.prompt({ session_id: 'cross-split', prompt: 'lastmile split ok', cwd: cross });
  assert.equal(mcp(...onGitHub, 'cross-split'), 'deny', 'an approval for GitLab o/r does not pass GitHub o/r');
  assert.equal(mcp(...onGitLab, 'cross-split'), 'silent');
  assert.ok(decisionLog('cross-split').some((entry) => entry.target === 'gitlab:?/lastmile-test/cross-forge'), 'a GitLab project with no checkout here has host ?');
  setGlab([]);
  gitIn(cross, 'switch', 'main');
});

test('gh pr create --head and glab mr create -s name the source branch for the own-request exemption', () => {
  const heads = makeRepo('heads');
  setGh([{ number: 5, headRefName: 'feat/x', title: 'X' }]);
  for (const commandText of ['gh pr create --head feat/x --fill', 'gh pr create -H feat/x', 'gh pr create --head=o:feat/x']) {
    assert.equal(gateOn(commandText, heads, 'Bash', { session_id: 'heads' }), 'silent', commandText);
  }
  assert.equal(gateOn('gh pr create --fill', heads, 'Bash', { session_id: 'heads' }), 'deny', 'from main, the open feat/x is other work');
  const gitlab = makeRepo('heads-gitlab');
  gitIn(gitlab, 'remote', 'set-url', 'origin', 'git@gitlab.example.invalid:group/heads-gitlab.git');
  setGlab([{ iid: 4, source_branch: 'feat/x', title: 'X' }]);
  for (const commandText of ['glab mr create -s feat/x --fill', 'glab mr create --source-branch=feat/x']) {
    assert.equal(gateOn(commandText, gitlab, 'Bash', { session_id: 'heads' }), 'silent', commandText);
  }
  assert.equal(gateOn('glab mr create --fill', gitlab, 'Bash', { session_id: 'heads' }), 'deny');
  assert.equal(gateOn('glab mr create -s feat/y', gitlab, 'Bash', { session_id: 'heads' }), 'deny');
  assert.ok(decisionLog('heads').some((entry) => entry.decision === 'deny' && entry.branch === 'feat/y'
    && entry.target === 'gitlab:gitlab.example.invalid/group/heads-gitlab'));
  setGlab([]);
});

test('-R as OWNER/REPO, HOST/OWNER/REPO and a URL names one repository', () => {
  setGh(OPEN_PULL_REQUEST);
  for (const name of ['lastmile-test/other', 'github.com/lastmile-test/other', 'https://github.com/lastmile-test/other.git', 'git@github.com:Lastmile-Test/Other.git']) {
    assert.equal(gateOn(`gh pr create -R ${name} --fill`, quiet, 'Bash', { session_id: 'named-forms' }), 'deny', name);
  }
  const targets = decisionLog('named-forms').map((entry) => entry.target);
  assert.deepEqual([...new Set(targets)], ['github:github.com/lastmile-test/other']);
  const gitlab = makeRepo('named-gitlab');
  gitIn(gitlab, 'remote', 'set-url', 'origin', 'ssh://git@gitlab.example.invalid:2222/group/named-gitlab.git');
  setGlab([{ iid: 9, source_branch: 'feat/there', title: 'Open there' }]);
  takeCalls(fakeGlab);
  for (const name of ['group/named-gitlab', 'https://gitlab.example.invalid/group/named-gitlab', 'other.example.invalid/group/x']) {
    gateOn(`glab mr create -R ${name} --fill`, gitlab, 'Bash', { session_id: 'named-gitlab' });
  }
  assert.deepEqual(decisionLog('named-gitlab').map((entry) => entry.target), ['gitlab:gitlab.example.invalid/group/named-gitlab',
    'gitlab:gitlab.example.invalid/group/named-gitlab', 'gitlab:gitlab.example.invalid/other.example.invalid/group/x'],
  'a plain path is a GitLab path, never a host, on the host of the GitLab checkout glab reads from');
  const calls = takeCalls(fakeGlab).map((call) => call.join(' '));
  assert.ok(calls[1].includes('projects/group%2Fnamed-gitlab/merge_requests') && !calls[1].includes('--hostname'), calls[1]);
  gateOn('glab mr create -R https://gitlab.other.invalid/team/app --fill', gitlab, 'Bash', { session_id: 'named-gitlab' });
  assert.ok(takeCalls(fakeGlab)[0].join(' ').endsWith('--hostname gitlab.other.invalid'), 'a host the name carries is passed to glab');
  setGlab([]);
});

test('a directory change the gate cannot resolve is refused, never judged in the session directory (R4)', () => {
  setGh([]);
  assert.equal(gateOn('git switch -c probe', quiet), 'silent', 'the session directory has no open work');
  const literally = /Name the directory literally/;
  for (const commandText of ['cd "$LASTMILE_UNSET_DIRECTORY" && git switch -c x', 'cd "$(git rev-parse --show-toplevel)/sub" && git switch -c x',
    'cd "$LASTMILE_UNSET_DIRECTORY" && cd .. && git switch -c x', 'git -C "$LASTMILE_UNSET_DIRECTORY" switch -c x', 'cd nope && git switch -c x',
    'cd - && git switch -c x', `pushd "${busy}" && popd && git switch -c x`, 'cd "$LASTMILE_UNSET_DIRECTORY" && gh pr create --fill',
    'LASTMILE_SPLIT=1 cd "$LASTMILE_UNSET_DIRECTORY" && LASTMILE_SPLIT=1 git switch -c x']) {
    const response = lastmile.gate({ session_id: 'unresolved', tool_name: 'Bash', tool_input: { command: commandText }, cwd: quiet, permission_mode: 'default' });
    assert.equal(outcome(response), 'deny', commandText);
    assert.match(reasonOf(response), literally, commandText);
  }
  assert.equal(gateOn('Set-Location $env:LASTMILE_UNSET_DIRECTORY; git switch -c x', quiet, 'PowerShell'), 'deny');
  assert.equal(gateOn(`cd "$LASTMILE_UNSET_DIRECTORY" && git -C "${quiet}" switch -c x`, quiet), 'silent', 'an absolute path after it is resolved');
  assert.equal(gateOn(`cd "$LASTMILE_UNSET_DIRECTORY" && cd "${quiet}" && git switch -c x`, quiet), 'silent');
  assert.ok(decisionLog('unresolved').every((entry) => entry.decision === 'deny-unresolved' && 'target' in entry));
  assert.equal(lastmile.loadState('unresolved').refused, undefined, 'nothing a split could approve');
});

let judgedCount = 0;

// The decision-log entry a command alone gets: { decision, target, branch, ... }.
function judged(commandText, cwd = quiet, toolName = 'Bash') {
  const sessionId = `judged-${judgedCount += 1}`;
  const response = lastmile.gate({ session_id: sessionId, tool_name: toolName, tool_input: { command: commandText }, cwd, permission_mode: 'default' });
  return { ...decisionLog(sessionId).at(-1), reason: response ? reasonOf(response) : '' };
}

test('a repository or source branch is read in every form gh and glab read; named two ways, it is refused', () => {
  setGh(OPEN_PULL_REQUEST);
  const other = 'github:github.com/homelab/other';
  for (const commandText of ['gh issue develop 5 -Rhomelab/other', 'GH_REPO=homelab/other gh issue develop 5',
    'GH_REPO=homelab/other gh issue develop 5 -R homelab/other', 'gh api -X POST repos/homelab/other/pulls -f title=x',
    'gh api /repos/homelab/other/git/refs -f ref=refs/heads/x', 'GH_REPO=elsewhere/repo gh api repos/homelab/other/pulls -f title=x']) {
    assert.equal(judged(commandText).target, other, commandText);
  }
  assert.equal(judged("$env:GH_REPO='homelab/other'; gh issue develop 5", quiet, 'PowerShell').target, other, 'PowerShell $env:GH_REPO=');
  assert.equal(judged('gh api repos/{owner}/{repo}/pulls -f title=x').target, 'github:github.com/lastmile-test/quiet', "gh's placeholders are the working directory's");
  for (const commandText of ['gh issue develop 5 -R a/first --repo b/second', 'gh issue develop 5 -Ra/first -R b/second',
    'GH_REPO=a/first gh issue develop 5 -R b/second', 'gh pr create -H feat/a --head feat/b', 'glab mr create -s feat/a --source-branch=feat/b']) {
    const entry = judged(commandText);
    assert.equal(entry.decision, 'deny-ambiguous', commandText);
    assert.match(entry.reason, /named more than once[\s\S]*name it one way/, commandText);
  }
  const graphql = judged("gh api graphql -f query='mutation{createPullRequest(input:{}){pullRequest{id}}}'");
  assert.equal(graphql.decision, 'deny-unreadable');
  assert.match(graphql.reason, /GraphQL[\s\S]*gh pr create[\s\S]*repos\/<owner>\/<repo>\/pulls/);
  assert.equal(judged("gh api graphql -f query='mutation{createRef(input:{}){ref{id}}}'").decision, 'deny-unreadable');
  for (const [commandText, option] of [['git --git-dir=../x/.git branch y', '--git-dir'], ['git --git-dir ../x/.git branch y', '--git-dir'],
    ['git --work-tree=. switch -c y', '--work-tree'], ['git --work-tree . switch -c y', '--work-tree'],
    ['GIT_DIR=../x/.git git branch y', 'GIT_DIR'], ['GIT_WORK_TREE=. git switch -c y', 'GIT_WORK_TREE'],
    ['GIT_DIR=../x/.git gh pr create --fill', 'GIT_DIR']]) {
    const entry = judged(commandText);
    assert.equal(entry.decision, 'deny-unresolved', commandText);
    assert.ok(entry.reason.includes(option), `${commandText} names ${option}:\n${entry.reason}`);
  }
  assert.equal(judged("$env:GIT_DIR='../x/.git'; git branch y", quiet, 'PowerShell').decision, 'deny-unresolved');
  setGh([{ number: 5, headRefName: 'feat/x', title: 'X' }]);
  assert.equal(gateOn('gh pr create -Hfeat/x --fill', quiet), 'silent', 'a joined -H names the source branch');
  const gitlab = makeRepo('joined-gitlab');
  gitIn(gitlab, 'remote', 'set-url', 'origin', 'git@gitlab.example.invalid:group/joined-gitlab.git');
  setGlab([{ iid: 4, source_branch: 'feat/x', title: 'X' }]);
  assert.equal(gateOn('glab mr create -sfeat/x --fill', gitlab), 'silent', 'a joined -s names the source branch');
  assert.equal(judged('glab mr create -Rgroup/other --fill', gitlab).target, 'gitlab:gitlab.example.invalid/group/other');
  setGlab([]);
});

test('a directory change counts after its list only in the same shell and unconditionally; && still carries it', () => {
  setGh({ byDirectory: { 'busy repo': OPEN_PULL_REQUEST } });
  for (const [toolName, commandText] of [['Bash', `(cd "${quiet}"); git switch -c x`], ['Bash', `cd "${quiet}" | true; git switch -c x`],
    ['Bash', `false && cd "${quiet}"; git switch -c x`], ['Bash', `cd "${quiet}" || git switch -c x`], ['Bash', `cd "${quiet}" & git switch -c x`],
    ['Bash', `cd "${quiet}" && true & git switch -c x`], ['Bash', `if false; then cd "${quiet}"; fi; git switch -c x`],
    ['Bash', `git fetch && cd "${quiet}" && git status; git switch -c x`], ['Bash', `echo \`cd "${quiet}"\`; git switch -c x`],
    ['PowerShell', `if ($false) { Set-Location '${quiet}' }; git switch -c x`], ['PowerShell', `$false -and (Set-Location '${quiet}'); git switch -c x`],
    ['Bash', 'cd; git switch -c x'], ['PowerShell', 'Set-Location; git switch -c x']]) {
    const entry = judged(commandText, busy, toolName);
    assert.equal(entry.decision, 'deny-unresolved', `${toolName}: ${commandText}`);
  }
  for (const [toolName, commandText] of [['Bash', `cd "${quiet}" && git switch -c x`], ['Bash', `git fetch && cd "${quiet}" && git switch -c x`],
    ['Bash', `cd "${quiet}" && git status; git switch -c x`], ['Bash', `cd "${quiet}"; git switch -c x`], ['Bash', `(cd "${quiet}" && git switch -c x)`],
    ['Bash', `cd "${quiet}" && git fetch && gh pr create --fill`], ['PowerShell', `Set-Location '${quiet}'; git switch -c x`],
    ['PowerShell', `cd '${quiet}' && git switch -c x`]]) {
    assert.equal(gateOn(commandText, busy, toolName), 'silent', `${toolName}: ${commandText}`);
  }
});

test('a repository or source branch that may be another flag’s value is refused, never read as the target', () => {
  setGh(OPEN_PULL_REQUEST);
  for (const commandText of ['gh issue develop 5 --name -Rother/r', 'gh issue develop 5 --name "-R other/r"', 'gh issue develop 5 --base -Rx',
    'gh issue develop 5 --name -R other/r', 'gh pr create -t -Hfeat/open', 'gh pr create --title -H feat/open']) {
    assert.equal(judged(commandText).decision, 'deny-ambiguous', commandText);
  }
  const gitlab = makeRepo('value-gitlab');
  gitIn(gitlab, 'remote', 'set-url', 'origin', 'git@gitlab.example.invalid:group/value-gitlab.git');
  setGlab([{ iid: 4, source_branch: 'feat/open', title: 'X' }]);
  for (const commandText of ['glab mr create -t -sfeat/open', 'glab mr create --title -s feat/open']) {
    assert.equal(judged(commandText, gitlab).decision, 'deny-ambiguous', commandText);
  }
  setGlab([]);
  for (const commandText of ['gh pr create --draft -R homelab/other', 'gh pr create --fill -R homelab/other', 'gh pr create -Rhomelab/other --fill']) {
    assert.equal(judged(commandText).target, 'github:github.com/homelab/other', commandText);
  }
});

test('command and builtin cd move a command; env -C, env --chdir, sudo -D and sudo --chdir are unresolved', () => {
  setGh({ byDirectory: { 'busy repo': OPEN_PULL_REQUEST } });
  for (const commandText of [`command cd "${busy}"; git switch -c x`, `builtin cd "${busy}"; git switch -c x`, `command pushd "${busy}" && git switch -c x`]) {
    assert.equal(judged(commandText).target, 'github:github.com/lastmile-test/busy-repo', commandText);
  }
  for (const commandText of [`env -C "${busy}" git switch -c x`, `env --chdir="${busy}" git switch -c x`, `env --chdir "${busy}" gh pr create --fill`,
    `sudo -D "${busy}" git switch -c x`, `sudo --chdir="${busy}" git switch -c x`]) {
    assert.equal(judged(commandText).decision, 'deny-unresolved', commandText);
  }
});

test('GH_REPO, GH_HOST, GIT_DIR or GIT_WORK_TREE set by a command refuses every later creation in it, naming the variable', () => {
  setGh([]);
  for (const [toolName, commandText, variable] of [['Bash', 'export GH_REPO=lastmile-test/busy-repo; gh issue develop 5', 'GH_REPO'],
    ['Bash', `export GIT_DIR="${busy}/.git"; git switch -c x`, 'GIT_DIR'], ['Bash', 'declare -x GH_REPO=o/r; gh issue develop 5', 'GH_REPO'],
    ['Bash', 'export GH_HOST=other.example.invalid && gh pr create --fill', 'GH_HOST'], ['Bash', 'GIT_WORK_TREE=/tmp/w; git switch -c x', 'GIT_WORK_TREE'],
    ['Bash', 'cmd /c "set GH_REPO=o/r&& gh issue develop 5"', 'GH_REPO'], ['PowerShell', `$env:GIT_DIR = "${busy}/.git"; git switch -c x`, 'GIT_DIR'],
    ['PowerShell', '$env:GH_REPO = "o/r"; gh issue develop 5', 'GH_REPO'], ['PowerShell', '$env:GH_REPO= "o/r"; gh issue develop 5', 'GH_REPO']]) {
    const entry = judged(commandText, quiet, toolName);
    assert.equal(entry.decision, 'deny-unresolved', `${toolName}: ${commandText}`);
    assert.ok(entry.reason.includes(variable), `${commandText} names ${variable}:\n${entry.reason}`);
  }
  assert.equal(gateOn('export PAGER=cat; git switch -c x', quiet), 'silent', 'another variable changes nothing');
});

test('a substitution is not judged in a directory the command changes to after it; a cd to a file is unresolved', () => {
  setGh({ byDirectory: { 'busy repo': OPEN_PULL_REQUEST } });
  assert.equal(judged(`echo "$(git switch -c x)"; cd "${quiet}"`, busy).decision, 'deny-unresolved');
  assert.equal(judged('echo "$(git switch -c x)"', busy).target, 'github:github.com/lastmile-test/busy-repo');
  assert.equal(judged(`cd "${quiet}/README.md"; git switch -c x`, busy).decision, 'deny-unresolved');
  assert.equal(judged(`git -C "${quiet}/README.md" switch -c x`, busy).decision, 'deny-unresolved');
});

test('&> and &>> are redirections, not a background &', () => {
  setGh({ byDirectory: { 'busy repo': OPEN_PULL_REQUEST } });
  for (const commandText of [`cd "${quiet}" &>/dev/null && git switch -c x`, `cd "${quiet}" &> /dev/null; git switch -c x`,
    `cd "${quiet}" &>>/dev/null; git switch -c x`]) {
    assert.equal(gateOn(commandText, busy), 'silent', commandText);
  }
});

test('env NAME=VALUE words count as the stage’s prefix; wrapper options do not hide a cd or a directory option', () => {
  setGh({ byDirectory: { 'busy repo': OPEN_PULL_REQUEST, quiet: OPEN_PULL_REQUEST } });
  assert.equal(judged('env GH_REPO=homelab/other gh issue develop 5').target, 'github:github.com/homelab/other');
  for (const commandText of [`env GIT_DIR="${busy}/.git" git switch -c x`, 'env GH_HOST=other.example.invalid gh pr create --fill',
    `env -iC "${busy}" git switch -c x`, `sudo -nD "${busy}" git switch -c x`]) {
    assert.equal(judged(commandText).decision, 'deny-unresolved', commandText);
  }
  setGh({ byDirectory: { 'busy repo': OPEN_PULL_REQUEST } });
  for (const commandText of [`command -p cd "${busy}"; git switch -c x`, `command -- cd "${busy}"; git switch -c x`,
    `builtin -- cd "${busy}"; git switch -c x`, `time cd "${busy}"; git switch -c x`]) {
    assert.equal(judged(commandText).target, 'github:github.com/lastmile-test/busy-repo', commandText);
  }
});

test('a repository or source flag inside a short cluster, or as --long= after a value-taking flag, is refused; each tool has its own value flags', () => {
  setGh(OPEN_PULL_REQUEST);
  for (const commandText of ['gh issue develop 5 -cR other/r', 'gh issue develop 5 -cRother/r', 'gh pr create -dR o/r', 'gh pr create -fR o/r',
    'gh pr create -dH x', 'gh issue develop 5 --name --repo=other/r', 'gh issue develop 5 -n --repo=other/r', 'gh pr create --title --head=x',
    'glab mr create --title --source-branch=x', 'glab mr create -d -R g/p']) {
    assert.equal(judged(commandText).decision, 'deny-ambiguous', commandText);
  }
  assert.equal(judged('gh pr create -d -R homelab/other').target, 'github:github.com/homelab/other', "gh's -d is --draft, which takes no value");
});

test('a refused_count that is not an integer does not hide later refusals', () => {
  setGh(OPEN_PULL_REQUEST);
  lastmile.updateState('count-bad', (state) => { state.refused_count = 'x'; });
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'count-bad' }), 'deny');
  assert.match(lastmile.prompt({ session_id: 'count-bad', prompt: 'lastmile status', cwd: busy }).reason, /^1\. Repository: lastmile-test\/busy-repo/m);
});

test('a refusal number is never given twice in a session, until reset', () => {
  const [first, second, third] = ['count-a', 'count-b', 'count-c'].map(makeRepo);
  setGh(OPEN_PULL_REQUEST);
  const status = () => lastmile.prompt({ session_id: 'count', prompt: 'lastmile status', cwd: first }).reason;
  gateOn('git switch -c x', first, 'Bash', { session_id: 'count' });
  gateOn('git switch -c x', second, 'Bash', { session_id: 'count' });
  lastmile.prompt({ session_id: 'count', prompt: 'lastmile split ok 2', cwd: first });
  assert.equal(gateOn('git switch -c x', second, 'Bash', { session_id: 'count' }), 'silent');
  gateOn('git switch -c x', third, 'Bash', { session_id: 'count' });
  assert.match(status(), /^3\. Repository: lastmile-test\/count-c/m, 'number 2 was used and is not given again');
  lastmile.prompt({ session_id: 'count', prompt: 'lastmile reset', cwd: first });
  gateOn('git switch -c x', third, 'Bash', { session_id: 'count' });
  assert.match(status(), /^1\. Repository: lastmile-test\/count-c/m, 'reset starts the count again');
});

test('a GitLab name with no host takes the host of the GitLab checkout it runs in; a ? key never matches a known host', () => {
  setGh([]);
  setGlab([{ iid: 9, source_branch: 'feat/there', title: 'Open there' }]);
  const gitlab = makeRepo('host-gitlab');
  gitIn(gitlab, 'remote', 'set-url', 'origin', 'git@gitlab.example.invalid:group/host-gitlab.git');
  const fromGitHub = lastmile.gate({ session_id: 'host-key', tool_name: 'mcp__gitlab-local__create_branch',
    tool_input: { project_id: 'group%2Fshared', branch: 'x' }, cwd: quiet, permission_mode: 'default' });
  assert.equal(outcome(fromGitHub), 'deny');
  assert.equal(decisionLog('host-key').at(-1).target, 'gitlab:?/group/shared', 'no GitLab checkout supplies a host');
  lastmile.prompt({ session_id: 'host-key', prompt: 'lastmile split ok', cwd: quiet });
  assert.equal(gateOn('glab mr create -R group/shared --fill', gitlab, 'Bash', { session_id: 'host-key' }), 'deny',
    'an approval for host ? does not pass the same path on a known host');
  assert.equal(decisionLog('host-key').at(-1).target, 'gitlab:gitlab.example.invalid/group/shared');
  setGlab([]);
});

test('control: a number goes with split only, and the answer says so', () => {
  const answer = lastmile.gate(toolPayload(controlForm('off 2'), 'number-off'));
  assert.equal(outcome(answer), 'deny');
  assert.match(reasonOf(answer), /only split takes a number/);
  assert.doesNotMatch(reasonOf(answer), /no action/);
});

test('the copied region runs alone, given only fileSystem, pathTools and require, and resolves a target', () => {
  const source = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'hooks', 'lastmile.js'), 'utf8');
  const start = source.indexOf('// ------------------------------------------------------------------ shell parsing');
  const end = source.indexOf('// ------------------------------------------------------------------ the gate');
  assert.ok(start > 0 && end > start, 'both markers are present, in order');
  const region = new Function('fileSystem', 'pathTools', 'require',
    `'use strict';\n${source.slice(start, end)}\nreturn { splitStages, creationsIn, creationTarget, repositoryKey, targetLines };`);
  const copy = region(fileSystem, pathTools, require);
  const [creation] = copy.splitStages(`cd "${busy}" && git switch -c x`, quiet, false).flatMap(copy.creationsIn);
  const found = copy.creationTarget(creation, quiet, 'Bash');
  assert.equal(copy.repositoryKey(found.target), 'github:github.com/lastmile-test/busy-repo');
  assert.match(copy.targetLines(found.target), /^Repository: lastmile-test\/busy-repo \(GitHub, github\.com\)\nCheckout: /);
});

test('every decision-log entry about a creation or an approval carries its target', () => {
  setGh(OPEN_PULL_REQUEST);
  const sessionId = 'logged';
  gateOn('git switch -c x', busy, 'Bash', { session_id: sessionId });
  gateOn('LASTMILE_SPLIT=1 git switch -c x', busy, 'Bash', { session_id: sessionId });
  gateOn('LASTMILE_SPLIT=1 git switch -c x', busy, 'Bash', { session_id: sessionId, permission_mode: 'dontAsk' });
  gateOn('git switch -c x', busy, 'Bash', { session_id: sessionId, agent_id: 'worker' });
  lastmile.gate(toolPayload(controlForm('split'), sessionId, { permission_mode: 'dontAsk' }));
  const split = toolPayload(controlForm('split'), sessionId);
  lastmile.gate(split);
  lastmile.record(ranPayload(split));
  gateOn('git switch -c x', busy, 'Bash', { session_id: sessionId });
  const entries = decisionLog(sessionId);
  const decisions = ['deny', 'ask', 'deny-no-prompt', 'deny-subagent', 'ask-control', 'user-split', 'allow-split-ok'];
  assert.deepEqual([...new Set(entries.map((entry) => entry.decision))].sort(), [...decisions].sort());
  for (const entry of entries) {
    assert.equal(entry.target, 'github:github.com/lastmile-test/busy-repo', JSON.stringify(entry));
    assert.equal(entry.directory, canonical(busy), JSON.stringify(entry));
    assert.equal(entry.branch, 'main', JSON.stringify(entry));
  }
});

test('ways round the gate that the README lists stay silent', () => {
  setGh(OPEN_PULL_REQUEST);
  for (const commandText of ['git push origin HEAD:refs/heads/newb', "python -c \"import subprocess; subprocess.run(['gh','issue','create'])\""]) {
    assert.equal(gateOn(commandText, busy), 'silent', commandText);
  }
});

test('an unquoted backslash path is no path to bash either (the review probe that is not a miss)', { skip: process.platform !== 'win32' || !hasShell('bash') }, () => {
  const backslashed = busy.replace(/ /g, '\\ ');
  assert.notEqual(childProcess.spawnSync('bash', ['-c', `git -C ${backslashed} status`]).status, 0);
});

test('MCP create tools for a branch or pull request are checked; read tools are not', () => {
  setGh(OPEN_PULL_REQUEST);
  for (const [toolName, toolInput] of [['mcp__github__create_branch', { owner: 'lastmile-test', repo: 'busy-repo', branch: 'x' }],
    ['mcp__github__create_pull_request', { owner: 'o', repo: 'r' }]]) {
    assert.equal(outcome(lastmile.gate({ session_id: 'mcp', tool_name: toolName, tool_input: toolInput, cwd: busy })), 'deny', toolName);
  }
  assert.equal(outcome(lastmile.gate({ session_id: 'mcp', tool_name: 'mcp__github__get_issue', tool_input: {}, cwd: busy })), 'silent');
  // A project_id beside owner and repo must not move the check to a project with no open work.
  setGlab([]);
  const mixed = lastmile.gate({ session_id: 'mcp-mixed', tool_name: 'mcp__github__create_pull_request',
    tool_input: { owner: 'lastmile-test', repo: 'busy-repo', head: 'feat/y', project_id: 'other%2Fproject' }, cwd: busy });
  assert.equal(outcome(mixed), 'deny');
  assert.match(mixed.hookSpecificOutput.permissionDecisionReason, /GitLab project_id and a GitHub owner and repo[\s\S]*name it one way/);
  // owner and repo on a GitLab tool name nothing: the working directory's repository is judged.
  setGh(OPEN_PULL_REQUEST);
  assert.equal(outcome(lastmile.gate({ session_id: 'mcp-mr', tool_name: 'mcp__gitlab-local__create_merge_request',
    tool_input: { owner: 'any', repo: 'empty', source_branch: 'feat/z' }, cwd: busy })), 'deny');
});

test('an issue is never denied, by any route, beside any open work; gh issue develop makes a branch and is', () => {
  setGh(OPEN_PULL_REQUEST);
  setGlab([{ iid: 3, source_branch: 'feat/mr', title: 'Open MR' }]);
  const unpushed = makeRepo('issues-pass');
  addBranch(unpushed, 'work/unpushed', true);
  for (const cwd of [busy, unpushed]) {
    for (const commandText of ['gh issue create -t x', 'glab issue create -t x', 'gh api /repos/o/r/issues -f title=x',
      "gh api graphql -f query='mutation{createIssue(input:{}){issue{id}}}'", 'LASTMILE_SPLIT=1 gh issue create -t x']) {
      assert.equal(gateOn(commandText, cwd), 'silent', `${commandText} in ${pathTools.basename(cwd)}`);
      assert.equal(gateOn(commandText, cwd, 'Bash', { agent_id: 'worker' }), 'silent', `subagent: ${commandText}`);
    }
    for (const [toolName, toolInput] of [['mcp__gitlab-local__create_issue', { project_id: 'homelab%2Fhomelab-plan', title: 'x' }],
      ['mcp__github__create_issue', { owner: 'lastmile-test', repo: 'issues-pass', title: 'x' }],
      ['mcp__github__issue_write', { method: 'create', owner: 'o', repo: 'r', title: 'x' }]]) {
      assert.equal(outcome(lastmile.gate({ session_id: 'issues', tool_name: toolName, tool_input: toolInput, cwd, permission_mode: 'default' })), 'silent', toolName);
    }
    assert.equal(gateOn('gh issue develop 3', cwd), 'deny', 'gh issue develop creates a branch');
    assert.equal(gateOn('gh issue create -t x && git switch -c beside-issue', cwd), 'deny', 'a branch made after an issue');
  }
  setGlab([]);
});

test('a GitLab creation is judged against the project it names, not the session’s repository', () => {
  setGh([]);
  const here = makeRepo('gitlab-here');
  gitIn(here, 'remote', 'set-url', 'origin', 'git@gitlab.example.invalid:homelab/gitlab-here.git');
  addBranch(here, 'work/local', true);
  const mcp = (toolName, toolInput, sessionId = 'target') => lastmile.gate({ session_id: sessionId, tool_name: toolName, tool_input: toolInput,
    cwd: here, permission_mode: 'default' });
  const reasonOf = (response) => response.hookSpecificOutput.permissionDecisionReason;
  const listing = (project) => [['api', '-X', 'GET', `projects/${project}/merge_requests`, '-f', 'state=opened', '-f', 'scope=created_by_me', '-f', 'per_page=100']];
  takeCalls(fakeGlab);

  // Another project: its open merge requests count, and this repository's unpushed commits do not.
  setGlab([{ iid: 9, source_branch: 'feat/there', title: 'Open there' }]);
  const there = mcp('mcp__gitlab-local__create_merge_request', { project_id: 'homelab%2Fhomelab-plan', source_branch: 'feat/x' });
  assert.equal(outcome(there), 'deny');
  assert.match(reasonOf(there), /^Not created: pull request\nRepository: homelab\/homelab-plan \(GitLab, gitlab\.example\.invalid\)$/m);
  assert.match(reasonOf(there), /feat\/there \(MR !9: Open there\)/);
  assert.doesNotMatch(reasonOf(there), /work\/local/);
  assert.deepEqual(takeCalls(fakeGlab), listing('homelab%2Fhomelab-plan'));
  setGlab([]);
  assert.equal(outcome(mcp('mcp__gitlab-local__create_branch', { project_id: 'homelab%2Fhomelab-plan', branch: 'x', ref: 'main' })), 'silent',
    'nothing open there, and the unpushed commits here are not its work');
  assert.deepEqual(takeCalls(fakeGlab), listing('homelab%2Fhomelab-plan'));
  assert.equal(outcome(mcp('mcp__gitlab-local__create_branch', { project_id: 'homelab/sub/plan', branch: 'x' })), 'silent');
  assert.deepEqual(takeCalls(fakeGlab), listing('homelab%2Fsub%2Fplan'), 'a plain subgroup path is encoded');

  // Its own project, in either spelling: the unpushed commits here count.
  for (const projectId of ['homelab%2Fgitlab-here', 'homelab/gitlab-here']) {
    const own = mcp('mcp__gitlab-local__create_branch', { project_id: projectId, branch: 'x' });
    assert.equal(outcome(own), 'deny', projectId);
    assert.match(reasonOf(own), /^Repository: homelab\/gitlab-here \(GitLab, gitlab\.example\.invalid\)$/m);
    assert.match(reasonOf(own), /work\/local \(current branch, 1 unpushed commit\)/);
  }
  takeCalls(fakeGlab);
  // A numeric ID cannot be matched to this repository without another call, so the unpushed commits here count.
  assert.equal(outcome(mcp('mcp__gitlab-local__create_branch', { project_id: 4021, branch: 'x' })), 'deny');
  assert.deepEqual(takeCalls(fakeGlab), listing('4021'));

  // glab mr create -R names the target too.
  for (const commandText of ['glab mr create -R other/project --fill', 'glab mr create --repo=other/project --fill']) {
    assert.equal(gateOn(commandText, here), 'silent', commandText);
    assert.deepEqual(takeCalls(fakeGlab), listing('other%2Fproject'), commandText);
  }
  setGlab([{ iid: 9, source_branch: 'feat/there', title: 'Open there' }]);
  const named = lastmile.gate({ session_id: 'target', tool_name: 'Bash', tool_input: { command: 'glab mr create -R other/project --fill' }, cwd: here });
  assert.match(reasonOf(named), /^Repository: other\/project \(GitLab, gitlab\.example\.invalid\)$/m);

  // A split approval holds for the repository it was given for, and nowhere else.
  const homelabPlan = { project_id: 'homelab%2Fhomelab-plan', source_branch: 'feat/x' };
  assert.equal(outcome(mcp('mcp__gitlab-local__create_merge_request', homelabPlan, 'target-split')), 'deny');
  lastmile.prompt({ session_id: 'target-split', prompt: 'lastmile split ok', cwd: here });
  assert.equal(gateOn('git switch -c y', here, 'Bash', { session_id: 'target-split' }), 'deny', 'not this repository');
  assert.equal(outcome(mcp('mcp__gitlab-local__create_merge_request', homelabPlan, 'target-split')), 'silent', 'the project it was given for');
  assert.equal(gateOn('git switch -c y', here, 'Bash', { session_id: 'target-split-back' }), 'deny');
  lastmile.prompt({ session_id: 'target-split-back', prompt: 'lastmile split ok', cwd: here });
  assert.equal(outcome(mcp('mcp__gitlab-local__create_merge_request', homelabPlan, 'target-split-back')), 'deny', 'not the other project');
  assert.equal(gateOn('git switch -c y', here, 'Bash', { session_id: 'target-split-back' }), 'silent', 'the repository it was given for');
  setGlab([]);
});

test('open work is your open pull requests plus the current branch’s unpushed commits, nothing older', () => {
  setGh([]);
  assert.equal(gateOn('git switch -c probe', quiet), 'silent', 'nothing open');
  for (let index = 0; index < 3; index += 1) addBranch(quiet, `old/stale-${index}`);
  addBranch(quiet, 'keep/281-after-data-version');
  assert.equal(gateOn('git switch -c unrelated-bug', quiet), 'silent', 'stale and backup branches are not open work');
  gitIn(quiet, 'fetch', pathTools.join(scratch, 'quiet.git'), 'main:review-copy');
  assert.equal(gateOn('git switch -c probe', quiet), 'silent', 'a fetched copy locks nothing');
  const ahead = makeRepo('ahead');
  addBranch(ahead, 'work/current', true);
  const denial = lastmile.gate({ session_id: 'ahead', tool_name: 'Bash', tool_input: { command: 'git switch -c probe' }, cwd: ahead });
  assert.match(denial.hookSpecificOutput.permissionDecisionReason, /work\/current \(current branch, 1 unpushed commit\)/);
  assert.equal(gateOn('gh pr create --fill', ahead), 'silent', 'a pull request for the current branch is the point');
});

test('unpushed commits count without origin/HEAD and without any remote (N4)', () => {
  setGh([]);
  const noHead = makeRepo('no-origin-head');
  gitIn(noHead, 'remote', 'set-head', 'origin', '--delete');
  addBranch(noHead, 'feat/unpushed', true);
  assert.equal(gateOn('git switch -c probe', noHead), 'deny');
  const noRemote = pathTools.join(scratch, 'no-remote');
  childProcess.execFileSync('git', [...GIT_IDENTITY, 'init', noRemote], { stdio: 'ignore' });
  fileSystem.writeFileSync(pathTools.join(noRemote, 'README.md'), 'x\n');
  gitIn(noRemote, 'add', '-A');
  gitIn(noRemote, 'commit', '-m', 'initial');
  addBranch(noRemote, 'feat/local', true);
  assert.equal(gateOn('git switch -c probe', noRemote), 'deny');
  gitIn(noRemote, 'switch', 'main');
  assert.equal(gateOn('git switch -c probe', noRemote), 'silent', 'the default branch is not open work');
});

test('the current branch’s unpushed commits still count when the branch listing fails', () => {
  setGh([]);
  const failing = makeRepo('listing-fails');
  addBranch(failing, 'work/listing', true);
  const realSpawn = childProcess.spawnSync;
  childProcess.spawnSync = (program, spawnArguments, ...rest) => (spawnArguments.includes('for-each-ref')
    ? { status: 1, stdout: '', stderr: 'stubbed failure' } : realSpawn(program, spawnArguments, ...rest));
  try {
    const denial = lastmile.gate({ session_id: 'listing', tool_name: 'Bash', tool_input: { command: 'git switch -c probe' }, cwd: failing });
    assert.match(denial.hookSpecificOutput.permissionDecisionReason, /work\/listing \(current branch, 1 unpushed commit\)/);
  } finally {
    childProcess.spawnSync = realSpawn;
  }
});

test('a pull or merge request for the current branch passes through glab and MCP as through gh (N5)', () => {
  setGh([]);
  const ahead = pathTools.join(scratch, 'ahead');
  gitIn(ahead, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');
  const mcp = (toolName, toolInput) => outcome(lastmile.gate({ session_id: 'n5', tool_name: toolName, tool_input: toolInput, cwd: ahead }));
  assert.equal(gateOn('glab mr create --fill', ahead), 'silent');
  assert.equal(mcp('mcp__github__create_pull_request', { owner: 'o', repo: 'r', head: 'work/current' }), 'silent');
  assert.equal(mcp('mcp__gitlab-local__create_merge_request', { project_id: 'o%2Fr' }), 'silent');
  assert.equal(gateOn('gh pr create --fill', ahead), 'silent');
  assert.equal(gateOn('git switch -c probe', ahead), 'deny', 'a branch beside the unpushed branch is still denied');
});

test('branches made during the session are open work while unpushed, however they were made', () => {
  setGh([]);
  const riders = makeRepo('riders');
  addBranch(riders, 'old/before-session');
  const ranIn = (cwd, sessionId = 'riders') => lastmile.record({ session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd,
    tool_input: { command: './scripts/new-branch.sh' }, tool_response: { stdout: '', stderr: '' } });
  const gateIn = (cwd, toolInput, extra = {}) => lastmile.gate({ session_id: 'riders', tool_name: 'Bash', tool_input: toolInput, cwd, permission_mode: 'default', ...extra });
  const reasonOf = (response) => response.hookSpecificOutput.permissionDecisionReason;
  const newBranch = { command: 'git switch -c fix/next' };
  const pushToBare = (...branches) => {
    gitIn(riders, 'remote', 'set-url', 'origin', pathTools.join(scratch, 'riders.git'));
    gitIn(riders, 'push', 'origin', ...branches);
    gitIn(riders, 'remote', 'set-url', 'origin', githubOrigin('riders'));
  };

  assert.equal(ranIn(riders), null, 'the first call seen in a repository takes the baseline');
  // A helper script the gate cannot parse: the branch appears between two recorded calls, and HEAD ends detached.
  addBranch(riders, 'chore/by-script');
  gitIn(riders, 'checkout', '--detach');
  assert.equal(ranIn(riders), null);
  const denial = gateIn(riders, newBranch);
  assert.equal(outcome(denial), 'deny');
  assert.match(reasonOf(denial), /^ {2}- chore\/by-script \(created this session, 1 unpushed commit\)$/m);
  assert.doesNotMatch(reasonOf(denial), /old\/before-session/, 'a branch that existed at the baseline is never listed');
  assert.ok(reasonOf(denial).includes(['Ride-along test:',
    '  Found doing this work, same deploy unit as an open branch, no riskier,',
    '  switches nothing on, reverts alone, verified?',
    '  Commit it there as its own commit. If not, the user can let one creation through.', '', 'Choices:'].join('\n')),
  'the denial states the ride-along test after the list');
  assert.match(reasonOf(gateIn(riders, newBranch, { agent_id: 'worker' })), /created this session[\s\S]*Ride-along test:[\s\S]*For the subagent:/);

  // A merge or pull request whose source is that branch is its own request, not a second piece of work.
  const requestFor = (toolName, toolInput) => outcome(gateIn(riders, toolInput, { tool_name: toolName }));
  assert.equal(requestFor('mcp__gitlab-local__create_merge_request', { project_id: 'lastmile-test%2Friders', source_branch: 'chore/by-script' }), 'silent');
  assert.equal(requestFor('mcp__github__create_pull_request', { owner: 'lastmile-test', repo: 'riders', head: 'lastmile-test:chore/by-script' }), 'silent');
  assert.equal(requestFor('mcp__github__create_pull_request', { owner: 'lastmile-test', repo: 'riders', head: 'fix/another' }), 'deny');

  // Linked worktrees share refs: a branch made in one is seen from the main worktree, and does not become a baseline of its own.
  const linked = pathTools.join(scratch, 'riders-linked');
  gitIn(riders, 'worktree', 'add', '-b', 'wt/linked', linked);
  fileSystem.writeFileSync(pathTools.join(linked, 'linked.txt'), 'linked\n');
  gitIn(linked, 'add', '-A');
  gitIn(linked, 'commit', '-m', 'work in a linked worktree');
  assert.equal(ranIn(linked), null);
  assert.match(reasonOf(gateIn(riders, newBranch)), /^ {2}- wt\/linked \(created this session, 1 unpushed commit\)$/m);
  const fromLinked = reasonOf(gateIn(linked, newBranch));
  assert.match(fromLinked, /wt\/linked \(current branch, 1 unpushed commit\)/);
  assert.match(fromLinked, /chore\/by-script \(created this session/);
  assert.doesNotMatch(fromLinked, /wt\/linked \(created this session/, 'the current branch is listed once');

  pushToBare('chore/by-script', 'wt/linked');
  assert.equal(outcome(gateIn(riders, newBranch)), 'silent', 'pushed: no unpushed commits, so not open work');

  // Session start takes the baseline too, so a branch made by the very first call is seen.
  lastmile.session({ session_id: 'riders-start', cwd: riders, source: 'startup' });
  addBranch(riders, 'chore/first-call');
  gitIn(riders, 'checkout', '--detach');
  assert.match(reasonOf(gateIn(riders, newBranch, { session_id: 'riders-start' })), /chore\/first-call \(created this session, 1 unpushed commit\)/);
  assert.equal(outcome(gateIn(riders, newBranch, { session_id: 'riders-unseen' })), 'silent', 'a session that never saw the repository has no baseline, so lists nothing');

  // The bookkeeping never fails the tool call: no repository, no directory, or a .git that git cannot read.
  const outsideGit = fileSystem.mkdtempSync(pathTools.join(scratch, 'nogit-'));
  fileSystem.mkdirSync(pathTools.join(outsideGit, 'broken'));
  fileSystem.writeFileSync(pathTools.join(outsideGit, 'broken', '.git'), 'not a git directory\n');
  for (const cwd of [outsideGit, pathTools.join(outsideGit, 'broken'), pathTools.join(outsideGit, 'gone')]) {
    assert.equal(ranIn(cwd, 'riders-nogit'), null, cwd);
  }
  assert.equal(lastmile.loadState('riders-nogit').branch_baselines, undefined, 'nothing is stored where there is no repository');
  fileSystem.rmSync(outsideGit, { recursive: true, force: true });
});

// A shell call the gate cannot parse, as record sees it after the call ran.
function ranScript(sessionId, cwd) {
  return lastmile.record({ session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd,
    tool_input: { command: './scripts/new-branch.sh' }, tool_response: { stdout: '', stderr: '' } });
}

test('a session branch counts only commits of its own: placeholders, gone upstreams, path-like names, requests', () => {
  setGh([]);
  const own = makeRepo('own-commits');
  const sessionId = 'own-commits';
  const gateWith = (toolName, toolInput) => lastmile.gate({ session_id: sessionId, tool_name: toolName, tool_input: toolInput, cwd: own, permission_mode: 'default' });
  const reasonOf = (response) => response.hookSpecificOutput.permissionDecisionReason;
  const viaBare = (...gitArguments) => {
    gitIn(own, 'remote', 'set-url', 'origin', pathTools.join(scratch, 'own-commits.git'));
    gitIn(own, ...gitArguments);
    gitIn(own, 'remote', 'set-url', 'origin', githubOrigin('own-commits'));
  };
  const newBranch = { command: 'git switch -c probe' };
  ranScript(sessionId, own);

  gitIn(own, 'branch', 'base-placeholder', 'origin/main');
  assert.equal(outcome(gateWith('Bash', newBranch)), 'silent', 'a placeholder at a remote base holds nothing unpushed');

  // Pushed with an upstream, squash-merged and pruned: the upstream is configured but gone.
  addBranch(own, 'feat/merged');
  viaBare('push', '-u', 'origin', 'feat/merged');
  viaBare('push', 'origin', '--delete', 'feat/merged');
  assert.equal(gitIn(own, 'for-each-ref', '--format=%(upstream:track)', 'refs/heads/feat/merged').trim(), '[gone]');
  assert.equal(outcome(gateWith('Bash', newBranch)), 'silent', 'a branch whose upstream is gone was pushed once');

  // A branch named like a directory in the working tree is still read as a branch.
  addBranch(own, 'docs');
  fileSystem.mkdirSync(pathTools.join(own, 'docs'));
  fileSystem.writeFileSync(pathTools.join(own, 'docs', 'page.md'), 'page\n');
  assert.match(reasonOf(gateWith('Bash', newBranch)), /^ {2}- docs \(created this session, 1 unpushed commit\)$/m);
  gitIn(own, 'branch', '-D', 'docs');
  fileSystem.rmSync(pathTools.join(own, 'docs'), { recursive: true, force: true });

  // A placeholder at the current branch's unpushed HEAD, as harness tooling makes for a worktree.
  addBranch(own, 'work/current', true);
  gitIn(own, 'branch', 'worktree-placeholder');
  assert.equal(outcome(gateWith('Bash', { command: 'gh pr create --fill' })), 'silent', "the placeholder does not block the current branch's own request");
  const placeholder = reasonOf(gateWith('Bash', { command: 'git switch -c fix/next' }));
  assert.match(placeholder, /work\/current \(current branch, 1 unpushed commit\)/);
  assert.doesNotMatch(placeholder, /worktree-placeholder/, 'a branch with no commit of its own is not listed');

  // A branch stacked on the current one, with a commit of its own: counted once, and it blocks the current branch's request.
  gitIn(own, 'switch', '-c', 'work/stacked');
  fileSystem.writeFileSync(pathTools.join(own, 'stacked.txt'), 'stacked\n');
  gitIn(own, 'add', '-A');
  gitIn(own, 'commit', '-m', 'stacked work');
  gitIn(own, 'switch', 'work/current');
  const stacked = gateWith('Bash', { command: 'gh pr create --fill' });
  assert.equal(outcome(stacked), 'deny', "a pull request for the current branch is denied beside another branch's own unpushed commit");
  assert.match(reasonOf(stacked), /^ {2}- work\/stacked \(created this session, 1 unpushed commit\)$/m, 'only the commit the current branch lacks');

  // A request that names its source exempts that branch only, never the current one.
  gitIn(own, 'switch', '-c', 'other/side', 'main');
  fileSystem.writeFileSync(pathTools.join(own, 'side.txt'), 'side\n');
  gitIn(own, 'add', '-A');
  gitIn(own, 'commit', '-m', 'side work');
  gitIn(own, 'switch', 'work/current');
  const named = gateWith('mcp__github__create_pull_request', { owner: 'lastmile-test', repo: 'own-commits', head: 'other/side' });
  assert.equal(outcome(named), 'deny');
  assert.match(reasonOf(named), /work\/current \(current branch, 1 unpushed commit\)/);
  assert.doesNotMatch(reasonOf(named), /^ {2}- other\/side/m);
  assert.equal(lastmile.loadState(sessionId).common_dirs?.[canonical(own)], canonical(pathTools.join(own, '.git')), 'the repository root is mapped to its common git directory');
});

test('a denial whose first open branch is checked out in another worktree names that worktree, not git switch', () => {
  setGh([]);
  const main = makeRepo('held-elsewhere');
  ranScript('held-elsewhere', main);
  const linked = pathTools.join(scratch, 'held-elsewhere-linked');
  gitIn(main, 'worktree', 'add', '-b', 'wt/held', linked);
  fileSystem.writeFileSync(pathTools.join(linked, 'held.txt'), 'held\n');
  gitIn(linked, 'add', '-A');
  gitIn(linked, 'commit', '-m', 'work in the linked worktree');
  const reason = lastmile.gate({ session_id: 'held-elsewhere', tool_name: 'Bash', tool_input: { command: 'git switch -c next' }, cwd: main,
    permission_mode: 'default' }).hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes(['Choices:', '  1. Put this work on the open branch as its own commit,',
    '     in the worktree that has it checked out:', `     ${canonical(linked)}`].join('\n')), reason);
  assert.doesNotMatch(reason, /git switch wt\/held/);
});

// The scratch directory under a second spelling git never prints: its 8.3 short name on Windows, a symbolic link
// elsewhere; '' when the volume keeps no short names.
function otherSpelling() {
  if (process.platform !== 'win32') {
    const link = `${scratch}-link`;
    fileSystem.symlinkSync(scratch, link, 'dir');
    return link;
  }
  const short = childProcess.execFileSync('cmd', ['/d', '/s', '/c', `"for %I in ("${scratch}") do @echo %~sI"`],
    { windowsVerbatimArguments: true }).toString().trim();
  return short.toLowerCase() === canonical(scratch).toLowerCase() ? '' : short;
}

test('a cwd spelled differently from git (8.3 short name, symbolic link) is the same repository and worktree', (context) => {
  setGh([]);
  const alias = otherSpelling();
  if (!alias) return context.skip('this volume keeps no 8.3 short names, so there is no second spelling to test');
  const main = makeRepo('spelled');
  const linked = pathTools.join(scratch, 'spelled-linked');
  ranScript('spelled', pathTools.join(alias, 'spelled'));
  addBranch(main, 'chore/spelled');
  gitIn(main, 'worktree', 'add', '-b', 'wt/spelled', linked);
  fileSystem.writeFileSync(pathTools.join(linked, 'spelled.txt'), 'spelled\n');
  gitIn(linked, 'add', '-A');
  gitIn(linked, 'commit', '-m', 'work in the linked worktree');
  const reason = lastmile.gate({ session_id: 'spelled', tool_name: 'Bash', tool_input: { command: 'git switch -c next' },
    cwd: pathTools.join(alias, 'spelled-linked'), permission_mode: 'default' }).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /^ {2}- chore\/spelled \(created this session, 1 unpushed commit\)$/m, 'the baseline taken under the other spelling is found');
  assert.doesNotMatch(reason, /checked out:/, 'the current worktree is not named as another one');
  if (process.platform !== 'win32') fileSystem.unlinkSync(alias);
});

test('the default branch is never a session branch, and with no remote a branch counts past the default branch', () => {
  setGh([]);
  const fresh = makeRepo('default-later');
  gitIn(fresh, 'switch', '--detach');
  gitIn(fresh, 'branch', '-D', 'main');
  ranScript('default-later', fresh);
  gitIn(fresh, 'switch', '-c', 'main');
  fileSystem.writeFileSync(pathTools.join(fresh, 'local.txt'), 'local\n');
  gitIn(fresh, 'add', '-A');
  gitIn(fresh, 'commit', '-m', 'unpushed on main');
  gitIn(fresh, 'switch', '--detach');
  assert.equal(gateOn('git switch -c probe', fresh, 'Bash', { session_id: 'default-later' }), 'silent', 'main was made this session, and is still not listed');

  const local = pathTools.join(scratch, 'no-remote-session');
  childProcess.execFileSync('git', [...GIT_IDENTITY, 'init', local], { stdio: 'ignore' });
  fileSystem.writeFileSync(pathTools.join(local, 'README.md'), 'x\n');
  gitIn(local, 'add', '-A');
  gitIn(local, 'commit', '-m', 'initial');
  ranScript('no-remote-session', local);
  addBranch(local, 'feat/side');
  const denial = lastmile.gate({ session_id: 'no-remote-session', tool_name: 'Bash', tool_input: { command: 'git switch -c next' }, cwd: local });
  assert.match(denial.hookSpecificOutput.permissionDecisionReason, /^ {2}- feat\/side \(created this session, 1 unpushed commit\)$/m);
});

test('the baseline key: plain --git-common-dir resolved against the root, old-git output refused, corrupt or cached state', () => {
  const root = pathTools.join(scratch, 'key-root');
  assert.equal(lastmile.commonDirFrom(root, '.git\n'), pathTools.join(root, '.git'), 'relative, as git before 2.31 and a main worktree print it');
  const absolute = pathTools.join(scratch, 'elsewhere', '.git');
  assert.equal(lastmile.commonDirFrom(root, `${absolute.replace(/\\/g, '/')}\n`), absolute);
  for (const unusable of ['--path-format=absolute\n.git\n', '', '\n', '-q\n', '.git\nmore\n']) {
    assert.equal(lastmile.commonDirFrom(root, unusable), '', JSON.stringify(unusable));
  }

  setGh([]);
  ranScript('corrupt', quiet);
  lastmile.updateState('corrupt', (latest) => {
    for (const key of Object.keys(latest.branch_baselines)) latest.branch_baselines[key] = 42;
  });
  assert.equal(gateOn('git switch -c probe', quiet, 'Bash', { session_id: 'corrupt' }), 'silent', 'a baseline that is not a list is absent');
  assert.equal(ranScript('corrupt', quiet), null);

  // Once a baseline exists for the repository's common directory, record takes it from the cache and asks git nothing.
  lastmile.updateState('cached', (latest) => {
    latest.common_dirs = { [canonical(quiet)]: 'cached-key' };
    latest.branch_baselines = { 'cached-key': ['main'] };
  });
  ranScript('cached', quiet);
  assert.deepEqual(Object.keys(lastmile.loadState('cached').branch_baselines), ['cached-key']);
});

test('GitLab: your open merge requests are open work, read with one glab call; GitHub remotes never call glab', () => {
  const gitlab = makeRepo('gitlab-remote');
  gitIn(gitlab, 'remote', 'set-url', 'origin', 'ssh://git@gitlab.example.invalid:2222/group/repo.git');
  setGh(OPEN_PULL_REQUEST);
  takeCalls(fakeGh);
  takeCalls(fakeGlab);
  setGlab([{ iid: 3, source_branch: 'feat/mr', title: 'Open MR' }]);
  const denial = lastmile.gate({ session_id: 'gitlab', tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: gitlab });
  assert.equal(outcome(denial), 'deny');
  assert.match(denial.hookSpecificOutput.permissionDecisionReason, /feat\/mr \(MR !3: Open MR\)/);
  assert.deepEqual(takeCalls(fakeGlab), [['api', '-X', 'GET', 'projects/:fullpath/merge_requests', '-f', 'state=opened', '-f', 'scope=created_by_me', '-f', 'per_page=100']]);
  assert.deepEqual(takeCalls(fakeGh), [], 'a GitLab remote never calls gh');
  setGlab([]);
  assert.equal(gateOn('git switch -c x', gitlab), 'silent', 'no open merge request lets it pass');
  gitIn(gitlab, 'switch', '-c', 'feat/mine');
  setGlab([{ iid: 4, source_branch: 'feat/mine', title: 'This branch' }]);
  assert.equal(gateOn('glab mr create --fill', gitlab), 'silent', "the current branch's own merge request is not a second piece of work");
  gitIn(gitlab, 'switch', 'main');
  takeCalls(fakeGlab);
  setGlab([{ iid: 3, source_branch: 'feat/mr', title: 'Open MR' }]);
  gitIn(busy, 'remote', 'set-url', 'origin', pathTools.join(scratch, 'busy repo.git'));
  assert.equal(gateOn('git switch -c x', busy), 'silent', 'a local-path origin makes no forge call');
  assert.deepEqual([takeCalls(fakeGh), takeCalls(fakeGlab)], [[], []]);
  gitIn(busy, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');
  assert.equal(gateOn('git switch -c x', busy), 'deny');
  assert.deepEqual(takeCalls(fakeGlab), [], 'a GitHub remote never calls glab');
  takeCalls(fakeGh);
  gitIn(busy, 'remote', 'set-url', 'origin', 'ssh://git@ssh.github.com:443/o/r.git');
  gateOn('git switch -c probe', busy);
  assert.equal(takeCalls(fakeGh).length, 1, "GitHub's SSH-over-443 host is GitHub (review 3)");
  assert.deepEqual(takeCalls(fakeGlab), []);
  gitIn(busy, 'remote', 'set-url', 'origin', githubOrigin('busy repo'));
  setGlab([]);
});

test('an unreadable forge denies the creation, naming the real cause and its fix, and both overrides pass', () => {
  const gitlab = pathTools.join(scratch, 'gitlab-remote');
  const github = makeRepo('github-unread');
  const missingTool = pathTools.join(scratch, 'no-such-forge-cli');
  const reasonFor = (repo, session) => {
    const denial = lastmile.gate({ session_id: session, tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: repo });
    assert.equal(outcome(denial), 'deny', session);
    return denial.hookSpecificOutput.permissionDecisionReason;
  };
  for (const [forge, repo, setAnswer, signIn, variable, fakeScript] of [
    ['glab', gitlab, setGlab, 'glab auth login --hostname gitlab.example.invalid', 'LASTMILE_GLAB', fakeGlab],
    ['gh', github, setGh, 'gh auth login', 'LASTMILE_GH', fakeGh]]) {
    setAnswer({ error: `none of the git remotes configured for this repository point to a known host. Please use \`${forge} auth login\`\n` });
    const unsigned = reasonFor(repo, `unsigned-${forge}`);
    assert.ok(unsigned.startsWith('Not created:'), 'the outcome comes first');
    assert.ok(unsigned.includes(`  ${forge} is not signed in. It said:\n    "none of the git remotes`)
      && unsigned.includes(`  Fix: sign in with \`${signIn}\`, then try again.`), `${forge}: not signed in`);
    setAnswer({ error: 'HTTP 500: Internal Server Error\nmore detail\n' });
    const failed = reasonFor(repo, `http-${forge}`);
    assert.ok(failed.includes(`${forge} failed. It said:\n    "HTTP 500: Internal Server Error"\n`) && !failed.includes('more detail'), `${forge}: HTTP error, first line only`);
    setAnswer({ error: 'HTTP 401: token glpat-abcdefghijklmnopqrst was rejected\n' });
    const tokenReason = reasonFor(repo, `token-${forge}`);
    assert.ok(!tokenReason.includes('glpat-abcdefghijklmnopqrst') && tokenReason.includes('[hidden]'), `${forge}: a token in the error is never shown`);
    setAnswer({ text: 'not json' });
    assert.ok(reasonFor(repo, `text-${forge}`).includes(`${forge} answered with something lastmile could not read`), `${forge}: non-JSON`);
    process.env[variable] = missingTool;
    const missing = reasonFor(repo, `missing-${forge}`);
    assert.ok(missing.includes(`${forge} was not found`) && missing.includes('opened before the install') && !missing.includes('Sign in'), `${forge}: missing binary`);
    process.env[variable] = fakeScript;
    setAnswer({ sleep: 30000 });
    const started = Date.now();
    const slow = runHook('gate', { session_id: `slow-${forge}`, tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: repo }, { LASTMILE_DEADLINE_MS: '3000' });
    assert.ok(Date.now() - started < 9000 && slow.stdout.includes(`${forge} did not answer in time`), `${forge}: a hanging read is cut at the deadline and denies`);
    setAnswer(null);
    assert.equal(gateOn('LASTMILE_SPLIT=1 git switch -c x', repo), 'ask', `${forge}: the re-sent command asks the user`);
    lastmile.gate({ session_id: `over-${forge}`, tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: repo });
    lastmile.prompt({ session_id: `over-${forge}`, prompt: 'lastmile split ok', cwd: repo });
    assert.equal(gateOn('git switch -c x', repo, 'Bash', { session_id: `over-${forge}` }), 'silent', `${forge}: lastmile split ok passes`);
    assert.equal(gateOn('git switch -c x', repo, 'Bash', { agent_id: 'worker' }), 'deny', `${forge}: subagents have no override`);
    process.env.LASTMILE_GATE = 'remind';
    assert.equal(gateOn('git switch -c x', repo), 'context', `${forge}: remind mode gives context`);
    delete process.env.LASTMILE_GATE;
    setAnswer([]);
  }
  const noRemote = pathTools.join(scratch, 'no-remote');
  setGh(null);
  setGlab(null);
  gitIn(noRemote, 'switch', 'main');
  assert.equal(gateOn('git switch -c y', noRemote), 'silent', 'no remote: no forge call, nothing denied');
  setGh([]);
  setGlab([]);
});

test('creations after shell keywords, in quoted substitutions, after rejected forms and in PowerShell blocks (N6, N7)', () => {
  setGh(OPEN_PULL_REQUEST);
  for (const commandText of ['if true; then git switch -c x; fi', 'for b in a; do git switch -c "$b"; done', '{ git switch -c x; }',
    '! git switch -c x', 'x="$(git switch -c y)"', 'echo "$(git switch -c x)"', 'echo "`git switch -c x`"',
    'cat <<< "$x"; git switch -c y', 'echo $((1<<2)); git switch -c y']) {
    assert.equal(gateOn(commandText, busy), 'deny', commandText);
  }
  for (const commandText of ['if ($true) { git switch -c x }', '& { git switch -c x }', 'foreach ($b in @("a")) { git switch -c $b }']) {
    assert.equal(gateOn(commandText, busy, 'PowerShell'), 'deny', commandText);
  }
  assert.equal(gateOn('<# git switch -c x #>\nWrite-Host hi', busy, 'PowerShell'), 'silent', 'a PowerShell block comment is not a command (N7)');
  // A commit message whose body closes the substitution early must not hide a chained creation (review 3).
  const heredocCommit = "git commit -m \"$(cat <<'EOF'\nfix: two steps\n1) list\nEOF\n)\"";
  assert.equal(gateOn(`${heredocCommit} && git switch -c next`, busy), 'deny', 'the chained creation is seen');
  assert.equal(gateOn(heredocCommit, busy), 'silent', 'the commit alone creates nothing');
  assert.equal(gateOn('git commit -m "keep $( literal" && git switch -c next', busy), 'deny', 'an unclosed $( is plain text');
  assert.equal(gateOn('echo "the $(date) is not a creation"', busy), 'silent');
});

test('both override paths, the subagent rule and its switch', () => {
  setGh(OPEN_PULL_REQUEST);
  const denial = lastmile.gate({ session_id: 'over', tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: busy });
  const reason = denial.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /PR #7: Open thing/);
  assert.ok(reason.includes('types /lastmile:split') && /^ {6}LASTMILE_SPLIT=1 +\(Bash\)$/m.test(reason)
    && /^ {6}\$env:LASTMILE_SPLIT=1; +\(PowerShell\)$/m.test(reason), 'both overrides, each prefix on its own line');
  assert.equal(gateOn('LASTMILE_SPLIT=1 git switch -c x', busy), 'ask');
  assert.equal(gateOn('$env:LASTMILE_SPLIT=1; gh pr create --fill', busy, 'PowerShell'), 'ask');
  lastmile.prompt({ session_id: 'over', prompt: 'lastmile split ok', cwd: busy });
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'over' }), 'silent', 'split ok unlocks the next creation');
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'over' }), 'deny', 'split ok is used up');
  // Its own session: in 'over' the one-minute resend rule would refuse this approval, and the test would pass for that reason alone.
  const expiring = (promptText) => (lastmile.prompt({ session_id: 'expire', prompt: promptText, cwd: busy }) || {}).reason;
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'expire' }), 'deny');
  assert.match(expiring('lastmile split ok'), /: Approved: .* once\.\n[\s\S]*\nUnused, the approval expires within your next two messages to Claude\./);
  assert.match(expiring('lastmile status'), /Approved by you at [\s\S]*\nIt expires after your next message to Claude\./, 'shown while it waits');
  expiring('carry on');
  assert.match(expiring('lastmile status'), /It expires when you send your next message to Claude\./, 'status says when it is in its last turn');
  expiring('and on');
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'expire' }), 'deny', 'split ok expires after the next turn');
  assert.doesNotMatch(expiring('lastmile status'), /Approved by you/, 'an expired approval is not shown as waiting');
  assert.match(expiring('lastmile split ok'), /: Approved: /, 'an expired approval does not block a new one');
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'expire' }), 'silent', 'the new approval unlocks the next creation');
  expiring('lastmile reset');
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'expire' }), 'deny', 'after a reset, a refusal comes before an approval (R1)');
  expiring('lastmile split ok');
  expiring('carry on');
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'expire' }), 'silent', 'an approval is still good one message later');
  assert.equal(gateOn('LASTMILE_SPLIT=1 git switch -c x', busy, 'Bash', { agent_id: 'worker' }), 'deny', 'subagents have no override');
  process.env.LASTMILE_SUBAGENT_CREATE = 'allow';
  assert.equal(gateOn('git worktree add ../w4 -b worker-1', busy, 'Bash', { agent_id: 'worker' }), 'silent', 'the user-set switch for worktree workers');
  delete process.env.LASTMILE_SUBAGENT_CREATE;
  process.env.LASTMILE_GATE = 'remind';
  assert.equal(gateOn('git switch -c x', busy), 'context');
  delete process.env.LASTMILE_GATE;
  lastmile.prompt({ session_id: 'quiet-off', prompt: 'lastmile off' });
  assert.equal(gateOn('git switch -c x', busy, 'Bash', { session_id: 'quiet-off' }), 'silent');
  assert.equal(lastmile.session({ session_id: 'quiet-off', cwd: busy, source: 'startup' }), null, 'lastmile off silences session start too (N9)');
  assert.equal(lastmile.subagent({ session_id: 'quiet-off' }), null);
});

test('failure modes: through before a creation is recognised, closed after', () => {
  setGh(OPEN_PULL_REQUEST);
  const broken = runHook('gate', '{oops');
  assert.match(broken.stdout, /systemMessage/);
  assert.doesNotMatch(broken.stdout, /deny/);
  assert.equal(broken.status, 0);
  assert.match(runHook('gate', Buffer.alloc(8 * 1024 * 1024 + 2, 32)).stdout, /larger than 8 MB/);
  assert.equal(gateOn("git checkout -b 'unbalanced", busy), 'silent', 'an unparseable command creates nothing the gate can see');
  // A payload whose agent_id cannot be read fails inside the decision, after the creation was recognised.
  const failingPayload = { session_id: 'fail', tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: busy,
    get agent_id() { throw new Error('payload unreadable'); } };
  assert.equal(outcome(lastmile.gate(failingPayload)), 'deny', 'a failure after recognition denies');
  const started = Date.now();
  assert.equal(gateOn(`echo ${'a'.repeat(500000)} && ls`, quiet), 'silent');
  assert.ok(Date.now() - started < 2000, 'a long command is cheap');
});

test('a hanging gh is cut at the deadline, and four creations share one gh call', () => {
  setGh({ sleep: 30000 });
  const ahead = pathTools.join(scratch, 'ahead');
  let started = Date.now();
  const slow = runHook('gate', { session_id: 'slow', tool_name: 'Bash', tool_input: { command: 'git switch -c probe' }, cwd: ahead }, { LASTMILE_DEADLINE_MS: '3000' });
  assert.ok(Date.now() - started < 9000, 'answered inside the deadline');
  assert.match(slow.stdout, /deny/);
  assert.match(slow.stdout, /could not be checked:\\n {2}gh did not answer in time/);
  const fresh = makeRepo('fresh');
  started = Date.now();
  takeCalls(fakeGh);
  const many = runHook('gate', { session_id: 'slow', tool_name: 'Bash', tool_input: { command: 'git switch -c a && git switch -c b && git switch -c c && git switch -c d' }, cwd: fresh }, { LASTMILE_DEADLINE_MS: '3000' });
  assert.ok(Date.now() - started < 9000, 'four creations answered inside one deadline');
  assert.match(many.stdout, /could not be checked:\\n {2}gh did not answer in time/, 'an unread forge denies');
  assert.equal(takeCalls(fakeGh).length, 1, 'one gh call for four creations');
  setGh([]);
});

test('evidence check: blocks only a changed tree, once a turn, whatever the message says', () => {
  const work = makeRepo('configured');
  fileSystem.writeFileSync(pathTools.join(work, '.lastmile.json'), JSON.stringify({ test: ['make test'], artifact: ['make publish'] }));
  gitIn(work, 'add', '-A');
  gitIn(work, 'commit', '-m', 'configure');
  const sessionId = 'evidence';
  const userPrompt = () => lastmile.prompt({ session_id: sessionId, prompt: 'next', cwd: work });
  const ran = (commandText, extra = {}) => lastmile.record({ session_id: sessionId, hook_event_name: extra.event || 'PostToolUse',
    tool_name: 'Bash', cwd: work, tool_input: { command: commandText, ...(extra.input || {}) }, tool_response: { stdout: '', stderr: '' } });
  const edited = (agentId) => {
    const target = pathTools.join(work, 'src.txt');
    fileSystem.appendFileSync(target, 'more\n');
    lastmile.record({ session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: work, tool_input: { file_path: target }, ...(agentId ? { agent_id: agentId } : {}) });
  };
  const stopped = (extra = {}) => lastmile.stop({ session_id: sessionId, hook_event_name: 'Stop', cwd: work, last_assistant_message: 'Done.', ...extra });

  userPrompt();
  assert.equal(outcome(stopped()), 'silent', 'a turn that changed nothing passes');
  edited();
  const first = stopped();
  assert.equal(outcome(first), 'block');
  assert.match(first.reason, /^ {6}make test$/m);
  assert.match(first.reason, /^ {6}make publish$/m);
  assert.equal(stopped(), null, 'after the block, nothing more that turn (review 2, N1)');
  assert.equal(stopped(), null);
  userPrompt();
  assert.equal(outcome(stopped()), 'silent', 'a later turn that changes nothing passes');
  userPrompt();
  edited();
  assert.equal(stopped({ stop_hook_active: true }), null, 'another Stop hook already continued the turn: nothing (N1)');
  userPrompt();
  fileSystem.appendFileSync(pathTools.join(work, 'user-edit.txt'), 'by the user between turns\n');
  userPrompt();
  assert.equal(stopped(), null, "the user's own edits between turns never count against the model (N3)");
  edited();
  for (const masked of ['make test || true', 'make test | tee log', 'make test; echo done', "bash -c 'make test'", 'make test --help', 'make test --version']) ran(masked);
  ran('make test', { input: { run_in_background: true } });
  ran('make publish');
  const masked = stopped();
  assert.equal(outcome(masked), 'block', 'masked, background, help and version runs do not count');
  assert.match(masked.reason, /^ {6}make test$/m);
  assert.doesNotMatch(masked.reason, /^ {6}make publish$/m);
  userPrompt();
  edited();
  ran('make test 2>&1');
  ran('make publish');
  fileSystem.mkdirSync(pathTools.join(work, '.claude', 'plans'), { recursive: true });
  fileSystem.writeFileSync(pathTools.join(work, '.claude', 'plans', 'plan.md'), 'an ECC plan\n');
  fileSystem.mkdirSync(pathTools.join(work, 'build'), { recursive: true });
  fileSystem.writeFileSync(pathTools.join(work, 'build', 'out.bin'), 'ignored output\n');
  assert.equal(outcome(stopped()), 'silent', 'runs at the current tree pass; .claude/ and ignored files do not stale them');
  userPrompt();
  fileSystem.writeFileSync(pathTools.join(work, 'untracked.txt'), 'new\n');
  assert.equal(outcome(stopped()), 'block', 'an untracked, unignored file is a change');
  userPrompt();
  edited();
  ran('make test');
  ran('make publish');
  const later = new Date(Date.now() + 5000);
  fileSystem.utimesSync(pathTools.join(work, 'untracked.txt'), later, later);
  assert.equal(outcome(stopped()), 'silent', 'touching an untracked file without changing it is no change (N8)');
  userPrompt();
  edited('worker');
  assert.equal(outcome(stopped()), 'block', "a subagent's edit is seen by the main turn's Stop");
  fileSystem.writeFileSync(pathTools.join(work, '.lastmile.json'), '{not json');
  userPrompt();
  edited();
  assert.match(stopped().reason, /not valid/);
  assert.equal(lastmile.turnKey({ prompt_id: 'abc' }, { turn: 4 }), 'abc');
  assert.equal(lastmile.turnKey({}, { turn: 4 }), 'turn-4');
  assert.equal(lastmile.runCommand(process.execPath, ['-e', 'process.stdout.write(process.env.GIT_OPTIONAL_LOCKS)']).output, '0');
});

test('no .lastmile.json: Stop says nothing at all (N1)', () => {
  const plain = makeRepo('plain');
  lastmile.prompt({ session_id: 'plain', prompt: 'go', cwd: plain });
  fileSystem.writeFileSync(pathTools.join(plain, 'a.txt'), 'x');
  lastmile.record({ session_id: 'plain', hook_event_name: 'PostToolUse', tool_name: 'Write', cwd: plain, tool_input: { file_path: pathTools.join(plain, 'a.txt') } });
  assert.equal(lastmile.stop({ session_id: 'plain', hook_event_name: 'Stop', cwd: plain }), null);
  assert.deepEqual(lastmile.loadState('plain').repos, {}, 'an unconfigured repository is not even tracked');
});

test('a configured repository missing from state is picked up again by the next edit', () => {
  const work = makeRepo('dropped');
  fileSystem.writeFileSync(pathTools.join(work, '.lastmile.json'), JSON.stringify({ test: ['make test'] }));
  gitIn(work, 'add', '-A');
  gitIn(work, 'commit', '-m', 'configure');
  lastmile.prompt({ session_id: 'dropped', prompt: 'go', cwd: scratch }); // the prompt never saw this repository
  assert.equal(lastmile.loadState('dropped').repos[canonical(work)], undefined);
  fileSystem.writeFileSync(pathTools.join(work, 'src.txt'), 'edit\n');
  lastmile.record({ session_id: 'dropped', hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: scratch, tool_input: { file_path: pathTools.join(work, 'src.txt') } });
  assert.equal(outcome(lastmile.stop({ session_id: 'dropped', hook_event_name: 'Stop', cwd: scratch })), 'block');
  // A run of its test command after a drop is not a change: the run's tree becomes the starting point (review 3).
  const both = makeRepo('dropped-run');
  fileSystem.writeFileSync(pathTools.join(both, '.lastmile.json'), JSON.stringify({ test: ['make test'], artifact: ['make publish'] }));
  gitIn(both, 'add', '-A');
  gitIn(both, 'commit', '-m', 'configure');
  lastmile.prompt({ session_id: 'dropped-run', prompt: 'go', cwd: both });
  lastmile.updateState('dropped-run', (latest) => { delete latest.repos[canonical(both)]; });
  lastmile.record({ session_id: 'dropped-run', hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: both, tool_input: { command: 'make test' }, tool_response: {} });
  assert.equal(lastmile.stop({ session_id: 'dropped-run', hook_event_name: 'Stop', cwd: both }), null, 'a test run alone blocks nothing');
  fileSystem.appendFileSync(pathTools.join(both, 'src.txt'), 'after the run\n');
  assert.equal(outcome(lastmile.stop({ session_id: 'dropped-run', hook_event_name: 'Stop', cwd: both })), 'block', 'an edit after it is still caught');
});

test('installer: proposes at session start, previews on lastmile init, writes only on lastmile init confirm', () => {
  const dotnet = makeRepo('dotnet');
  fileSystem.writeFileSync(pathTools.join(dotnet, 'Tool.sln'), '');
  const configFile = pathTools.join(dotnet, '.lastmile.json');
  const started = lastmile.session({ cwd: dotnet, source: 'startup' });
  assert.match(started.systemMessage, /Type \/lastmile:init /, 'the slash command is named first');
  assert.ok(!fileSystem.existsSync(configFile), 'session start writes nothing');
  assert.match(lastmile.prompt({ session_id: 'init', prompt: 'lastmile init confirm', cwd: dotnet }).reason, /Type \/lastmile:init first/);
  const preview = lastmile.prompt({ session_id: 'init', prompt: 'lastmile init', cwd: dotnet });
  assert.equal(outcome(preview), 'block');
  assert.ok(preview.reason.includes(pathTools.join(canonical(dotnet), '.lastmile.json')) && preview.reason.includes('Tool.sln') && preview.reason.includes('"artifact": []'), 'the preview shows the path, the evidence and the content');
  assert.match(preview.reason, /type \/lastmile:init-confirm\./);
  assert.ok(!fileSystem.existsSync(configFile), 'the preview writes nothing');
  const written = lastmile.prompt({ session_id: 'init', prompt: 'Lastmile init confirm.', cwd: dotnet });
  assert.match(written.reason, /^lastmile init confirm \(\d\d:\d\d:\d\d\): Written: /);
  assert.deepEqual(JSON.parse(fileSystem.readFileSync(configFile, 'utf8')), { test: ['dotnet test'], artifact: [] });
  assert.match(gitIn(dotnet, 'status', '--porcelain'), /\?\? \.lastmile\.json/, 'left untracked for the user to commit');
  assert.match(lastmile.prompt({ session_id: 'init', prompt: 'lastmile init confirm', cwd: dotnet }).reason, /Already written at \d\d:\d\d:\d\d.*Nothing changed/, 'one preview, one write; a repeat says so');
  fileSystem.writeFileSync(configFile, '{"test":["mine"]}');
  assert.match(lastmile.prompt({ session_id: 'init', prompt: 'lastmile init', cwd: dotnet }).reason, /never overwritten/);
  const other = makeRepo('confirm-race');
  fileSystem.writeFileSync(pathTools.join(other, 'go.mod'), 'module x');
  lastmile.prompt({ session_id: 'race', prompt: 'lastmile init', cwd: other });
  fileSystem.writeFileSync(pathTools.join(other, '.lastmile.json'), '{"test":["theirs"]}');
  assert.match(lastmile.prompt({ session_id: 'race', prompt: 'lastmile init confirm', cwd: other }).reason, /never overwritten/, 'a file made after the preview is kept');
  assert.equal(fileSystem.readFileSync(configFile, 'utf8'), '{"test":["mine"]}');
  assert.equal(lastmile.session({ cwd: dotnet }).systemMessage, undefined, 'no proposal once the file exists');
  const ignored = makeRepo('ignored');
  fileSystem.writeFileSync(pathTools.join(ignored, 'Makefile'), 'test:\n\techo ok\n');
  fileSystem.appendFileSync(pathTools.join(ignored, '.gitignore'), '.lastmile.json\n');
  assert.match(lastmile.initRefusal(ignored), /ignored/);
  assert.match(lastmile.prompt({ session_id: 'init', prompt: 'lastmile init', cwd: operatingSystem.tmpdir() }).reason, /not inside a git repository/);
  process.env.LASTMILE_DISABLE = 'init';
  assert.match(lastmile.initRefusal(pathTools.join(scratch, 'configured')), /LASTMILE_DISABLE/);
  assert.equal(lastmile.session({ cwd: ignored }).systemMessage, undefined);
  delete process.env.LASTMILE_DISABLE;
});

test('installer detection table', () => {
  const table = [
    [{ 'App.csproj': '' }, ['dotnet test']], [{ 'package.json': '{"scripts":{"test":"node --test"}}' }, ['npm test']],
    [{ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' }, []],
    [{ Makefile: 'build:\n\ttrue\ntest:\n\ttrue\n' }, ['make test']], [{ 'go.mod': 'module x' }, ['go test ./...']],
    [{ 'Cargo.toml': '[package]' }, ['cargo test']], [{ 'pyproject.toml': '[tool.pytest.ini_options]' }, ['python -m pytest']],
    [{ 'notes.txt': 'nothing' }, []],
    [{ 'A.sln': '', 'B.sln': '' }, []], [{ 'A.csproj': '', 'B.csproj': '' }, []], // dotnet test refuses either (N10)
    [{ Makefile: 'test := ./run\nbuild:\n\ttrue\n' }, []], // a variable, not a rule (N10)
  ];
  table.forEach(([files, expected], index) => {
    const folder = pathTools.join(scratch, `detect-${index}`);
    fileSystem.mkdirSync(folder, { recursive: true });
    for (const [name, content] of Object.entries(files)) fileSystem.writeFileSync(pathTools.join(folder, name), content);
    assert.deepEqual(lastmile.detectTestCommands(folder), expected, JSON.stringify(files));
  });
});

test('the core: under the hook-output cap, with a visible cut when too long, and the same text for subagents', () => {
  const core = lastmile.skillCore();
  assert.ok(core.startsWith('## Core') && core.length < lastmile.CORE_CHARACTER_CAP);
  for (const needle of ['Did I run the thing', 'Did I claim a rule', 'adjacent finished work', 'ticket opened this session',
    'Two lines never earn an issue', 'have not opened', 'large work to avoid small work', 'beside open work', 'tracked in #N']) {
    assert.ok(core.includes(needle), needle);
  }
  const longSkill = pathTools.join(scratch, 'long.md');
  fileSystem.writeFileSync(longSkill, `## Core\n${'word '.repeat(4000)}\n## Next\n`);
  const cut = lastmile.skillCore(longSkill);
  assert.ok(cut.length < 10000 && /core cut at 9000 characters/.test(cut));
  assert.equal(lastmile.subagent({ session_id: 'sub' }).hookSpecificOutput.additionalContext, core);
  assert.equal(lastmile.session({ cwd: scratch }).hookSpecificOutput.hookEventName, 'SessionStart');
});

test('the core carries the report rule and every banned sentence, and session start injects the same text as a subagent', () => {
  const flat = lastmile.skillCore().replace(/\s+/g, ' ');
  for (const reportRule of ['state what you verified (the commands you ran and what they printed) and what you did not, each with its reason',
    'If nothing is unverified, say so in one line.', "A subagent's report is not its caller's verification."]) {
    assert.ok(flat.includes(reportRule), reportRule);
  }
  for (const banned of ['tracked in #N', 'filed as a follow-up', 'deliberately outside this PR', 'I did not widen this PR to do it',
    'worth its own sweep', 'correctly deferred to #N', 'open items I am not touching']) {
    assert.ok(flat.includes(`"${banned}"`), `banned: ${banned}`);
  }
  const outsideGit = fileSystem.mkdtempSync(pathTools.join(scratch, 'nogit-'));
  const started = lastmile.session({ session_id: 'inject', cwd: outsideGit, source: 'startup' });
  fileSystem.rmSync(outsideGit, { recursive: true, force: true });
  assert.equal(started.hookSpecificOutput.additionalContext, lastmile.subagent({ session_id: 'inject' }).hookSpecificOutput.additionalContext,
    'SessionStart and SubagentStart inject the same core');
  assert.ok(started.hookSpecificOutput.additionalContext.startsWith('## Core'));
});

test('state lives under the plugin data directory, and session files older than 14 days are pruned', () => {
  const sessions = pathTools.join(process.env.CLAUDE_PLUGIN_DATA, 'sessions');
  lastmile.prompt({ session_id: 'where-state', prompt: 'go', cwd: scratch });
  assert.ok(fileSystem.existsSync(pathTools.join(sessions, 'where-state.json')), 'the state file is under CLAUDE_PLUGIN_DATA/sessions');
  const old = pathTools.join(sessions, 'old-session.json');
  const recent = pathTools.join(sessions, 'recent-session.json');
  fileSystem.writeFileSync(old, '{}');
  fileSystem.writeFileSync(recent, '{}');
  const fifteenDaysAgo = new Date(Date.now() - 15 * 86400000);
  const thirteenDaysAgo = new Date(Date.now() - 13 * 86400000);
  fileSystem.utimesSync(old, fifteenDaysAgo, fifteenDaysAgo);
  fileSystem.utimesSync(recent, thirteenDaysAgo, thirteenDaysAgo);
  lastmile.prompt({ session_id: 'where-state', prompt: 'go on', cwd: scratch });
  assert.ok(!fileSystem.existsSync(old), 'older than 14 days: pruned at the next prompt');
  assert.ok(fileSystem.existsSync(recent), 'younger than 14 days: kept');
});

test('remind mode turns the end-of-turn block into a message to the user', () => {
  const work = makeRepo('remind-stop');
  fileSystem.writeFileSync(pathTools.join(work, '.lastmile.json'), JSON.stringify({ test: ['make test'] }));
  gitIn(work, 'add', '-A');
  gitIn(work, 'commit', '-m', 'configure');
  process.env.LASTMILE_GATE = 'remind';
  try {
    lastmile.prompt({ session_id: 'remind-stop', prompt: 'go', cwd: work });
    fileSystem.writeFileSync(pathTools.join(work, 'src.txt'), 'edit\n');
    lastmile.record({ session_id: 'remind-stop', hook_event_name: 'PostToolUse', tool_name: 'Write', cwd: work, tool_input: { file_path: pathTools.join(work, 'src.txt') } });
    const reminded = lastmile.stop({ session_id: 'remind-stop', hook_event_name: 'Stop', cwd: work });
    assert.equal(reminded.decision, undefined, 'nothing is blocked');
    assert.match(reminded.systemMessage, /^Not finished: files changed[\s\S]*^ {6}make test$/m);
  } finally {
    delete process.env.LASTMILE_GATE;
  }
});

test('user commands are matched as the whole prompt only', () => {
  const status = lastmile.prompt({ session_id: 'cmd', prompt: '  Lastmile Status.  ' });
  assert.equal(outcome(status), 'block');
  assert.equal(status.hookSpecificOutput.suppressOriginalPrompt, true);
  assert.equal(lastmile.prompt({ session_id: 'cmd', prompt: 'then type lastmile split ok' }), null);
  lastmile.prompt({ session_id: 'cmd', prompt: 'lastmile reset' });
  assert.deepEqual(lastmile.loadState('cmd'), {});
});

test('each typed-command answer echoes the command and the time, leads with the outcome, and a repeat is harmless', () => {
  const answer = (promptText) => lastmile.prompt({ session_id: 'echo', prompt: promptText, cwd: busy }).reason;
  const handled = 'Handled by lastmile; nothing was sent to Claude.';
  const off = answer('lastmile off');
  assert.match(off, /^lastmile off \(\d\d:\d\d:\d\d\): lastmile is OFF for this session\.\n/);
  assert.ok(off.endsWith(handled));
  assert.match(answer('lastmile off'), /^lastmile off \(\d\d:\d\d:\d\d\): lastmile was already OFF, since \d\d:\d\d:\d\d\. Nothing changed\./);
  assert.match(answer('lastmile status'), /^lastmile status \(\d\d:\d\d:\d\d\): lastmile is OFF for this session\./);
  assert.match(answer('lastmile reset'), /^lastmile reset \(\d\d:\d\d:\d\d\): lastmile is ON again\./);
  assert.match(answer('lastmile status'), /^lastmile status \(\d\d:\d\d:\d\d\): lastmile is ON for this session\./);
  setGh(OPEN_PULL_REQUEST);
  gateOn('git switch -c first', busy, 'Bash', { session_id: 'echo' });
  assert.match(answer('lastmile split ok'), /: Approved: the next new branch or pull request in .* will be let through, once\./);
  assert.match(answer('lastmile split ok'), /: Already approved at \d\d:\d\d:\d\d, and not used yet\. Nothing changed/, 'a resend while unused grants nothing more');
  assert.equal(gateOn('git switch -c first', busy, 'Bash', { session_id: 'echo' }), 'silent', 'the one approval is used');
  assert.match(answer('lastmile split ok'), /Already approved at \d\d:\d\d:\d\d and used\. Nothing changed/, 'a resend after use within a minute grants nothing');
  assert.equal(gateOn('git switch -c second', busy, 'Bash', { session_id: 'echo' }), 'deny', 'so a second creation is still denied');
  assert.match(answer('lastmile init'), /^lastmile init \(\d\d:\d\d:\d\d\): Nothing (?:written yet|to write)/);
});

// Payloads in the shape of the hooks documentation's own input examples.
const SCRIPT = pathTools.join(PLUGIN_ROOT, 'hooks', 'lastmile.js');
let callNumber = 0;

function expandPayload(action, sessionId, cwd = busy) {
  return { session_id: sessionId, transcript_path: pathTools.join(scratch, 'transcript.jsonl'), cwd, permission_mode: 'default',
    hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: `lastmile:${action}`, command_args: '',
    command_source: 'plugin', prompt: `/lastmile:${action}` };
}

function toolPayload(commandText, sessionId, extra = {}) {
  callNumber += 1;
  return { session_id: sessionId, transcript_path: pathTools.join(scratch, 'transcript.jsonl'), cwd: busy, permission_mode: 'default',
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: commandText, description: 'lastmile control' },
    tool_use_id: `toolu_${String(callNumber).padStart(6, '0')}`, ...extra };
}

// The PostToolUse payload for the same call, as Claude Code sends it once the call ran.
function ranPayload(payload) {
  return { ...payload, hook_event_name: 'PostToolUse', tool_response: { stdout: 'lastmile control', stderr: '', interrupted: false } };
}

const controlForm = (action) => `node "${SCRIPT}" control ${action}`;
const contextOf = (response) => ((response || {}).hookSpecificOutput || {}).additionalContext || '';

test('slash commands: /lastmile:<action> typed by the user is carried out by the expand hook, without a block', () => {
  const off = lastmile.expand(expandPayload('off', 'slash'));
  assert.equal(off.decision, undefined, 'nothing is blocked, so no "blocked by hook" label');
  assert.match(contextOf(off), /^lastmile \/lastmile:off \(\d\d:\d\d:\d\d\): lastmile is OFF for this session\./);
  assert.equal(lastmile.loadState('slash').off, true);
  assert.match(contextOf(lastmile.expand(expandPayload('status', 'slash'))), /lastmile is OFF for this session/);
  assert.match(contextOf(lastmile.expand(expandPayload('on', 'slash'))), /lastmile is ON again for this session/, 'on works while off');
  assert.equal(lastmile.loadState('slash').off, undefined);
  assert.match(contextOf(lastmile.expand(expandPayload('on', 'slash'))), /already ON\. Nothing changed/);
  assert.match(contextOf(lastmile.expand(expandPayload('init-confirm', 'slash'))), /Nothing written: there is no preview/);
  assert.match(contextOf(lastmile.expand(expandPayload('init', 'slash', quiet))), /Nothing (?:written yet|to write)/);
  setGh(OPEN_PULL_REQUEST);
  assert.equal(gateOn('git switch -c slash-split', busy, 'Bash', { session_id: 'slash' }), 'deny');
  assert.match(contextOf(lastmile.expand(expandPayload('split', 'slash'))), /Approved: .* once\./);
  assert.equal(gateOn('git switch -c slash-split', busy, 'Bash', { session_id: 'slash' }), 'silent', 'the one creation passes');
  assert.equal(gateOn('git switch -c slash-late', busy, 'Bash', { session_id: 'slash-late' }), 'deny');
  assert.match(contextOf(lastmile.expand(expandPayload('split', 'slash-late'))), /Approved: /);
  for (const text of ['carry on', 'and on']) lastmile.prompt({ session_id: 'slash-late', prompt: text, cwd: busy });
  assert.equal(gateOn('git switch -c slash-late', busy, 'Bash', { session_id: 'slash-late' }), 'deny', 'an approval from the slash command expires by the same rule');
  for (const other of ['ponytail:ponytail', 'lastmile:lastmile', 'lastmile:reset', 'lastmile:offx']) {
    assert.equal(lastmile.expand({ ...expandPayload('off', 'slash'), command_name: other }), null, other);
  }
  const launched = runHook('expand', expandPayload('status', 'slash-launch'));
  assert.match(JSON.parse(launched.stdout).hookSpecificOutput.additionalContext, /lastmile is ON/, 'the hooks.json command line runs it');
});

test('skill files: three the model may run, three only the user may, and the gate refuses the model those three', () => {
  for (const action of ['status', 'init', 'on', 'off', 'split', 'init-confirm']) {
    const skillText = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'skills', action, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    const userOnly = ['off', 'split', 'init-confirm'].includes(action);
    assert.match(skillText, new RegExp(`^---\\nname: ${action}\\n`), `${action}: named for /lastmile:${action}`);
    assert.equal(/^disable-model-invocation: true$/m.test(skillText), userOnly, `${action}: user-only is ${userOnly}`);
    assert.equal(skillText.includes(`node "\${CLAUDE_PLUGIN_ROOT}/hooks/lastmile.js" control ${action}`), !userOnly,
      `${action}: only the model-runnable skills carry the control form`);
  }
  for (const action of ['off', 'split', 'init-confirm']) {
    const refusal = lastmile.gate({ ...toolPayload('', 'skill'), tool_name: 'Skill', tool_input: { skill: `lastmile:${action}` } });
    assert.equal(outcome(refusal), 'deny', action);
    assert.match(refusal.hookSpecificOutput.permissionDecisionReason, new RegExp(`/lastmile:${action} is the user's own command`));
  }
  assert.equal(outcome(lastmile.gate({ ...toolPayload('', 'skill'), tool_name: 'Skill', tool_input: { skill: 'lastmile:status' } })), 'silent');
  assert.equal(outcome(lastmile.gate({ ...toolPayload('', 'skill'), tool_name: 'Skill', tool_input: { skill: 'ponytail:ponytail' } })), 'silent');
});

test('control form: read-only actions run at once, only as the whole command, and record applies only the call the gate answered (2a, 2b)', () => {
  const status = toolPayload(controlForm('status'), 'ctl');
  assert.equal(outcome(lastmile.gate(status)), 'allow');
  assert.match(contextOf(lastmile.record(ranPayload(status))), /^lastmile status \(\d\d:\d\d:\d\d\): lastmile is ON for this session\./);
  const substituted = toolPayload(`node "${PLUGIN_ROOT}/hooks/lastmile.js" control status`, 'ctl');
  assert.equal(outcome(lastmile.gate(substituted)), 'allow', 'the path as a skill renders it, with a forward slash');
  assert.equal(outcome(lastmile.gate(toolPayload(controlForm('init'), 'ctl', { tool_name: 'PowerShell' }))), 'allow', 'PowerShell too');
  const copy = pathTools.join(scratch, 'lastmile.js');
  fileSystem.copyFileSync(SCRIPT, copy);
  const notTheForm = [
    `${controlForm('status')} && echo done`, `${controlForm('status')}; rm -rf build`, `${controlForm('status')} | cat`,
    `${controlForm('status')} > out.txt`, `echo $(${controlForm('status')})`, `node "${SCRIPT}" control $(whoami)`,
    `node "$HOME/x/lastmile.js" control status`, `cd build && ${controlForm('status')}`, `node "${copy}" control status`,
    `${controlForm('off')} && echo done`, `node "${SCRIPT}" control status --and-more`,
  ];
  for (const commandText of notTheForm) {
    const payload = toolPayload(commandText, 'ctl-chained');
    assert.equal(outcome(lastmile.gate(payload)), 'silent', `no gate answer, normal permissions apply: ${commandText}`);
    assert.match(contextOf(lastmile.record(ranPayload(payload))), /^lastmile did nothing: .*whole command, alone/, `never silent: ${commandText}`);
  }
  assert.deepEqual(lastmile.loadState('ctl-chained').control_calls, undefined, 'nothing was registered');
  assert.equal(lastmile.loadState('ctl-chained').off, undefined, 'a chained off changed nothing');
  setGh(OPEN_PULL_REQUEST);
  assert.equal(gateOn(`${controlForm('status')} && git switch -c hidden`, busy), 'deny', 'a creation chained to a control form is still checked');
  lastmile.prompt({ session_id: 'ctl-off', prompt: 'lastmile off', cwd: busy });
  const backOn = toolPayload(controlForm('on'), 'ctl-off');
  assert.equal(outcome(lastmile.gate(backOn)), 'allow', 'on is answered while lastmile is off');
  assert.match(contextOf(lastmile.record(ranPayload(backOn))), /lastmile is ON again/);
  assert.equal(lastmile.loadState('ctl-off').off, undefined);
});

test('control form: off, split and init-confirm are asked and applied only when confirmed; refused to subagents, where no prompt reaches the user, and for unknown actions (2c, 2d, 2e)', () => {
  const off = toolPayload(controlForm('off'), 'loose');
  const asked = lastmile.gate(off);
  assert.equal(outcome(asked), 'ask');
  assert.equal(asked.hookSpecificOutput.permissionDecisionReason, 'lastmile: switch lastmile OFF for this session?\n\nApprove only if you asked for it.');
  assert.equal(lastmile.loadState('loose').off, undefined, 'asking changes nothing: a No never reaches record');
  const otherCall = toolPayload(controlForm('off'), 'loose');
  assert.match(contextOf(lastmile.record(ranPayload(otherCall))), /lastmile did nothing/, 'a call the gate never answered applies nothing');
  assert.equal(lastmile.loadState('loose').off, undefined);
  assert.match(contextOf(lastmile.record(ranPayload(off))), /^lastmile off \(\d\d:\d\d:\d\d\): lastmile is OFF/);
  assert.equal(lastmile.loadState('loose').off, true);
  assert.match(contextOf(lastmile.record(ranPayload(off))), /lastmile did nothing/, 'the same confirmation is not applied twice');

  setGh(OPEN_PULL_REQUEST);
  assert.equal(gateOn('git switch -c loose-split', busy, 'Bash', { session_id: 'loose-split' }), 'deny');
  const split = toolPayload(controlForm('split'), 'loose-split');
  assert.match(lastmile.gate(split).hookSpecificOutput.permissionDecisionReason,
    /^lastmile: let one new branch or pull request through beside open work\?\nRepository: lastmile-test\/busy-repo \(GitHub, github\.com\)\nCheckout: .*busy repo\nBranch: main \(tip [0-9a-f]{7}\)\n\nApprove only if you asked for it\.$/);
  lastmile.record(ranPayload(split));
  assert.equal(gateOn('git switch -c loose-split', busy, 'Bash', { session_id: 'loose-split' }), 'silent');
  assert.equal(gateOn('git switch -c loose-split-2', busy, 'Bash', { session_id: 'loose-split' }), 'deny', 'one creation only');

  const initRepo = makeRepo('nl-init');
  fileSystem.writeFileSync(pathTools.join(initRepo, 'Tool.sln'), '\n');
  const early = lastmile.gate({ ...toolPayload(controlForm('init-confirm'), 'loose-init'), cwd: initRepo });
  assert.match(early.hookSpecificOutput.permissionDecisionReason, /nothing has been previewed/);
  const preview = { ...toolPayload(controlForm('init'), 'loose-init'), cwd: initRepo };
  assert.equal(outcome(lastmile.gate(preview)), 'allow');
  assert.match(contextOf(lastmile.record(ranPayload(preview))), /Nothing written yet/);
  const confirm = { ...toolPayload(controlForm('init-confirm'), 'loose-init'), cwd: initRepo };
  assert.match(lastmile.gate(confirm).hookSpecificOutput.permissionDecisionReason, /^lastmile: write this file exactly as previewed\?\nFile: .*\.lastmile\.json\n\nApprove only if you asked for it\.$/);
  assert.ok(!fileSystem.existsSync(pathTools.join(initRepo, '.lastmile.json')), 'nothing written before the confirmed call ran');
  assert.match(contextOf(lastmile.record(ranPayload(confirm))), /Written: /);
  assert.ok(fileSystem.existsSync(pathTools.join(initRepo, '.lastmile.json')));

  for (const action of ['off', 'split', 'init-confirm']) {
    const refusal = lastmile.gate(toolPayload(controlForm(action), 'loose-agent', { agent_id: 'worker', agent_type: 'general-purpose' }));
    assert.match(refusal.hookSpecificOutput.permissionDecisionReason, new RegExp(`^Not done: lastmile ${action}\\n\\nWhy: a subagent cannot send it`), `subagent: ${action}`);
    for (const mode of ['bypassPermissions', 'dontAsk', 'someNewMode', undefined]) {
      const denial = lastmile.gate(toolPayload(controlForm(action), 'loose-mode', { permission_mode: mode }));
      assert.equal(outcome(denial), 'deny', `${action} under ${mode}`);
      assert.match(denial.hookSpecificOutput.permissionDecisionReason, new RegExp(`cannot ask the user to confirm,[\\s\\S]*type /lastmile:${action}`));
    }
  }
  assert.equal(outcome(lastmile.gate(toolPayload(controlForm('status'), 'loose-agent', { agent_id: 'worker' }))), 'allow', 'a subagent may read');
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
    assert.equal(outcome(lastmile.gate(toolPayload(controlForm('off'), 'loose-modes', { permission_mode: mode }))), 'ask', mode);
  }
  for (const mode of ['bypassPermissions', 'dontAsk', 'someNewMode', undefined]) {
    assert.equal(gateOn('LASTMILE_SPLIT=1 git switch -c by-prefix', busy, 'Bash', { permission_mode: mode }), 'deny',
      `the prefix is a loosening action too: ${mode}`);
  }
  assert.equal(gateOn('LASTMILE_SPLIT=1 git switch -c by-prefix', busy, 'Bash', { permission_mode: 'auto' }), 'ask', 'auto mode can prompt');
  const unknown = lastmile.gate(toolPayload(controlForm('disable'), 'loose'));
  assert.match(unknown.hookSpecificOutput.permissionDecisionReason, /no action "disable"\.\n\nValid actions:\n {2}status, init, on +sent at once\n {2}off, split, init-confirm +the user confirms each/);
  const noCallId = lastmile.gate({ ...toolPayload(controlForm('status'), 'loose'), tool_use_id: undefined });
  assert.equal(outcome(noCallId), 'deny', 'no call id: nothing to tie the action to');
});

test('refusals are short labelled sections: blank lines between them, no line near 100 characters, titles cut', () => {
  setGh([{ number: 7, headRefName: 'feat/open', title: 'A very long pull request title that would wrap a narrow terminal line' }]);
  const denial = lastmile.gate({ session_id: 'layout', tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: busy, permission_mode: 'default' });
  const targetLines = ['Repository: lastmile-test/busy-repo (GitHub, github.com)', `Checkout: ${canonical(busy)}`,
    `Branch: main (tip ${gitIn(busy, 'rev-parse', '--short=7', 'main').trim()})`];
  assert.equal(denial.hookSpecificOutput.permissionDecisionReason, [
    'Not created: branch', ...targetLines, '',
    'Open work:', '  - feat/open (PR #7: A very long pull request title that would wrap…)', '',
    'Ride-along test:', '  Found doing this work, same deploy unit as an open branch, no riskier,',
    '  switches nothing on, reverts alone, verified?',
    '  Commit it there as its own commit. If not, the user can let one creation through.', '',
    'Choices:', '  1. Put this work on the open branch as its own commit:', '     git switch feat/open',
    '  2. Create it anyway: the user says so, or types /lastmile:split', '',
    'For Claude:', '  Stop and tell the user the two choices in plain words.',
    '  Create it anyway only after the user says so in their own words. Then:',
    '  - first write one line naming the action, for example:',
    '    "You asked to create it anyway, so I am sending it with lastmile\'s split;',
    '    you will be asked to confirm."',
    '  - then re-send the same command prefixed with',
    '      LASTMILE_SPLIT=1             (Bash)', '      $env:LASTMILE_SPLIT=1;       (PowerShell)',
    '  The user then confirms at the prompt.',
  ].join('\n'));
  const asked = lastmile.gate({ session_id: 'layout', tool_name: 'Bash', tool_input: { command: 'LASTMILE_SPLIT=1 git switch -c x' }, cwd: busy, permission_mode: 'default' });
  assert.equal(asked.hookSpecificOutput.permissionDecisionReason, [
    'lastmile: create this branch even though work is open?', ...targetLines, '',
    'Open work:', '  - feat/open (PR #7: A very long pull request title that would wrap…)', '',
    'Approve only if you asked for it.',
  ].join('\n'));
  setGh(null);
  const reasons = [denial, asked,
    lastmile.gate({ session_id: 'layout', tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: busy, permission_mode: 'default' }),
    lastmile.gate({ session_id: 'layout', tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: busy, agent_id: 'worker' }),
    lastmile.gate({ session_id: 'layout', tool_name: 'Bash', tool_input: { command: 'LASTMILE_SPLIT=1 git switch -c x' }, cwd: busy, permission_mode: 'dontAsk' }),
    lastmile.gate(toolPayload(controlForm('nonsense'), 'layout')),
    lastmile.gate(toolPayload(controlForm('off'), 'layout', { permission_mode: 'bypassPermissions' })),
  ].map((response) => response.hookSpecificOutput.permissionDecisionReason);
  for (const reason of reasons) {
    assert.match(reason, /^(?:Not created|Not done|lastmile): .*\n/, 'the outcome or the question comes first');
    assert.match(reason, /\n\n/, 'sections are separated by a blank line');
    for (const line of reason.split('\n').filter((text) => !/^(?:Repository|Checkout|File): /.test(text))) {
      assert.ok(line.length < 90, `short enough not to wrap: ${line}`);
    }
  }
  setGh([]);
  const core = lastmile.skillCore();
  assert.match(core, /Before every loosening step, write one line to the user naming the action/);
  assert.match(core, /No hook can check that line/);
});

test('files checked out with CRLF line ends read the same as LF: the core and the installer detection', () => {
  const toCrlf = (text) => text.replace(/\r?\n/g, '\r\n');
  const crlfSkill = pathTools.join(scratch, 'crlf-SKILL.md');
  const skillText = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'skills', 'lastmile', 'SKILL.md'), 'utf8');
  fileSystem.writeFileSync(crlfSkill, `﻿${toCrlf(skillText)}`);
  const core = lastmile.skillCore();
  assert.ok(core.startsWith('## Core') && core.includes('Did I run the thing'));
  assert.equal(lastmile.skillCore(crlfSkill), core, 'a CRLF SKILL.md with a byte-order mark gives the same core');
  assert.ok(!core.includes('\r'));
  const cases = [
    [{ Makefile: 'build:\n\ttrue\ntest:\n\ttrue\n' }, ['make test']],
    [{ Makefile: 'test := ./run\nbuild:\n\ttrue\n' }, []],
    [{ 'package.json': '{\n  "scripts": {\n    "test": "node --test"\n  }\n}\n' }, ['npm test']],
    [{ 'pyproject.toml': '[project]\nname = "x"\n\n[tool.pytest.ini_options]\n' }, ['python -m pytest']],
  ];
  cases.forEach(([files, expected], index) => {
    const folder = pathTools.join(scratch, `crlf-detect-${index}`);
    fileSystem.mkdirSync(folder, { recursive: true });
    for (const [name, content] of Object.entries(files)) fileSystem.writeFileSync(pathTools.join(folder, name), toCrlf(content));
    assert.deepEqual(lastmile.detectTestCommands(folder), expected, `CRLF ${Object.keys(files)[0]}`);
  });
});

test('the control form run by hand prints a note and changes nothing; the core hands the model the real path', () => {
  const ran = childProcess.spawnSync(process.execPath, [SCRIPT, 'control', 'off'], { encoding: 'utf8', env: process.env });
  assert.equal(ran.status, 0);
  assert.match(ran.stdout, /^lastmile control off: .*If there is none, nothing changed/);
  const core = lastmile.skillCore();
  assert.ok(core.includes(`node "${PLUGIN_ROOT}/hooks/lastmile.js" control <action>`), 'the core names the real script');
  assert.ok(!core.includes('${CLAUDE_PLUGIN_ROOT}'));
});

test('twenty concurrent writers lose no update and leave no staging file', async () => {
  const runs = Array.from({ length: 20 }, () => new Promise((resolve) => {
    const child = childProcess.spawn(process.execPath, ['-e', `require(${JSON.stringify(pathTools.join(PLUGIN_ROOT, 'hooks', 'lastmile.js'))}).main('prompt')`], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('exit', resolve);
    child.stdin.end(JSON.stringify({ session_id: 'parallel', prompt: 'go', cwd: scratch }));
  }));
  await Promise.all(runs);
  assert.equal(lastmile.loadState('parallel').turn, 20);
  assert.deepEqual(fileSystem.readdirSync(pathTools.join(scratch, 'state', 'sessions')).filter((name) => name.endsWith('.staging')), []);
});

test('switches: LASTMILE_GATE=off and LASTMILE_DISABLE=<id> silence every hook', () => {
  setGh(OPEN_PULL_REQUEST);
  const configured = pathTools.join(scratch, 'configured');
  const calls = {
    gate: { session_id: 'switch', tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: busy },
    record: { session_id: 'switch', tool_name: 'Bash', tool_input: { command: 'make test' }, cwd: configured },
    stop: { session_id: 'switch', hook_event_name: 'Stop', cwd: configured },
    session: { cwd: busy, source: 'startup' },
    subagent: { session_id: 'switch', agent_id: 'x' },
    prompt: { session_id: 'switch', prompt: 'lastmile status' },
  };
  assert.match(runHook('gate', calls.gate).stdout, /deny/);
  for (const [roleName, payload] of Object.entries(calls)) {
    assert.equal(runHook(roleName, payload, { LASTMILE_GATE: 'off' }).stdout, '', `off: ${roleName}`);
    assert.equal(runHook(roleName, payload, { LASTMILE_DISABLE: `stop,${roleName}` }).stdout, '', `disabled: ${roleName}`);
  }
});

test('the launcher: the same command line works from sh and from pwsh; no node means a visible, non-blocking error', () => {
  setGh(OPEN_PULL_REQUEST);
  const payload = { session_id: 'launch', tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, cwd: busy };
  // CI sets LASTMILE_REQUIRE_SHELLS=1, so a missing shell fails there instead of skipping. On Windows the plugin
  // root is a backslashed path, and Windows PowerShell 5.1 runs the same line.
  const shells = process.platform === 'win32' ? ['sh', 'pwsh', 'powershell'] : ['sh', 'pwsh'];
  for (const shell of shells) {
    if (!hasShell(shell)) {
      assert.notEqual(process.env.LASTMILE_REQUIRE_SHELLS, '1', `${shell} is required here and missing`);
      continue;
    }
    const result = runHook('gate', payload, {}, shell);
    assert.equal(result.status, 0, shell);
    assert.match(result.stdout, /"permissionDecision":"deny"/, shell);
  }
  // No node: a PATH holding only the shell's own folder. The hook then fails, which Claude Code reports as a
  // non-blocking hook error (no onFailure is set), so the tool call goes ahead; nothing is denied.
  const shellPath = childProcess.spawnSync(process.platform === 'win32' ? 'where' : 'which', ['sh'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0];
  const shellFolder = shellPath ? pathTools.dirname(shellPath) : '';
  const nodeBeside = shellFolder && fileSystem.existsSync(pathTools.join(shellFolder, process.platform === 'win32' ? 'node.exe' : 'node'));
  if (shellFolder && !nodeBeside) {
    const missing = childProcess.spawnSync(shellPath, ['-c', GATE_COMMAND], { input: JSON.stringify(payload), env: { ...process.env, PATH: shellFolder }, encoding: 'utf8' });
    assert.notEqual(missing.status, 0, 'no node: the hook command fails');
    assert.doesNotMatch(missing.stdout || '', /deny/);
  }
});

test('wiring, metadata and README agree; no hook fails closed by configuration', () => {
  const metadata = JSON.parse(fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'hooks', 'hooks.metadata.json'), 'utf8')).entries;
  const readme = fileSystem.readFileSync(pathTools.join(PLUGIN_ROOT, 'README.md'), 'utf8');
  const wired = [];
  for (const [eventName, groups] of Object.entries(LAUNCHER)) {
    for (const group of groups) {
      for (const handler of group.hooks) {
        const roleName = /main\('(\w+)'\)/.exec(handler.command)[1];
        assert.ok(lastmile.ROLES[roleName], roleName);
        assert.equal(handler.onFailure, undefined);
        assert.doesNotMatch(handler.command, /\$\{|&&|\|\||\$\(|;/, 'no shell constructs and no pasted plugin path');
        assert.doesNotMatch(handler.command, /[A-Za-z]:[\\/]|(?:^|[\s"'(,])[\\/]|\.claude[\\/]plugins|lastmile[\\/]lastmile/,
          'no absolute path and no plugin-root path written in');
        assert.equal(handler.command, `node -e "require(require('path').join(process.env.CLAUDE_PLUGIN_ROOT,'hooks','lastmile.js')).main('${roleName}')"`,
          'every hook starts through the one launcher, which finds the plugin from CLAUDE_PLUGIN_ROOT');
        wired.push(`${roleName}:${eventName}`);
      }
    }
  }
  const declared = metadata.flatMap((entry) => entry.events.map((eventName) => `${entry.id}:${eventName}`));
  assert.deepEqual(wired.sort(), declared.sort());
  for (const entry of metadata) assert.ok(readme.includes(`| \`${entry.id}\` |`), `README hook table lists ${entry.id}`);
});

test('per-call cost of one ordinary Bash call (reported, bounded)', (context) => {
  const payload = { session_id: 'cost', tool_name: 'Bash', tool_input: { command: 'ls -la' }, cwd: busy, tool_response: { stdout: '', stderr: '' } };
  const timings = {};
  for (const roleName of ['gate', 'record']) {
    const samples = [];
    for (let repeat = 0; repeat < 5; repeat += 1) {
      const started = process.hrtime.bigint();
      childProcess.spawnSync(process.execPath, ['-e', `require(${JSON.stringify(pathTools.join(PLUGIN_ROOT, 'hooks', 'lastmile.js'))}).main('${roleName}')`], { input: JSON.stringify(payload) });
      samples.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    timings[roleName] = Math.round(samples.sort((left, right) => left - right)[2]);
  }
  context.diagnostic(`median ms per ordinary Bash call: gate ${timings.gate}, record ${timings.record}`);
  assert.ok(timings.gate < 1500 && timings.record < 1500);
});
