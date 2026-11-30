# lastmile

A behavioural harness for AI coding agents. It stops the agent deferring the
last mile of work — filing issues instead of finishing adjacent changes,
claiming rules that nothing enforces, and reporting work complete without ever
running the artifact.

> The last mile is the work. Tests passing is not delivery. A tracked issue is
> not a fix.

## The problem it solves

An agent optimises the defensibility of each individual action rather than your
outcome. Widening scope is a named, penalised failure; leaving adjacent finished
work behind is not. So deferral always produces an unassailable sentence —
*"tracked in #241"*, *"deliberately outside this PR"* — and the agent emits
those as if they were features of the report.

You experience the sum, not the individual decisions. The sum is a fragmented
repo, a wrong "done", and a series of round trips where you tell it to finish
what it already started.

The second half is the same root: *"the tests pass"* accepted as proof about a
binary nobody executed.

## Install

```sh
claude plugin marketplace add pkloehn1/lastmile
claude plugin install lastmile@lastmile
```

Claude Code picks it up on the next session. Verify with `/lastmile` or by
asking what skills are loaded. `claude plugin update lastmile@lastmile` moves it
to the latest release — a copied directory has no such path, which is why this
installs as a plugin.

The hooks need `node` on `PATH`, as ECC and ponytail do. They use only Node's
standard library, and nothing is installed into your projects. Without `node`,
each hook fails and Claude Code shows a hook error. The tool call still goes
ahead, because no lastmile hook is configured to block when it fails.

Then, in each repository, type `lastmile init` once (see
[`.lastmile.json`](#lastmilejson)).

## What the hooks enforce

The skill text is read once and then summarised. So the hooks act at the moment
a rule applies, and they check facts Claude Code reports, not the model's
account of them:

- the command that ran, and whether it succeeded;
- the repository's git state;
- your open pull requests, from `gh`.

### No new branch, issue or pull request beside open work (`gate`)

Before a command creates a branch, an issue or a pull request, the gate reads
the target repository's open work. The commands it recognises:

| Creates | Commands |
|---|---|
| A branch | `git switch -c`, `git checkout -b`, `git branch <new>`, `git worktree add`, `git stash branch`, `gh issue develop`, MCP `create_branch` |
| An issue | `gh issue create`, `gh api` POST to `issues` or GraphQL `createIssue`, `glab issue create`, MCP `create_issue` |
| A pull or merge request | `gh pr create`, `gh api` POST to `pulls`, `glab mr create`, MCP `create_pull_request` or `create_merge_request` |

Open work is either of:

- an open pull request of yours (`gh pr list --author @me`);
- unpushed commits on the current branch, unless it is the default branch.

Old local branches and backup branches are not open work. A branch that already
exists, such as with `git checkout -B main origin/main`, creates nothing.

The gate reads command structure, not text. Its tokenizer understands:

- quotes, here-documents and PowerShell here-strings;
- `;`, `&&`, `||`, pipes, `$(…)` and backticks;
- `git -C`, `cd x &&`, wrappers such as `sudo` and `xargs`, and `bash -c` style payloads.

So a `grep`, `echo`, commit message or here-document that mentions
`git switch -c` creates nothing, and passes.

| Who | What happens, and the way forward |
|---|---|
| Main session | Denied. The reason lists the open work and the bundle test: put the work on the open branch with `git switch <branch>`. To create it anyway, either re-send the command prefixed with `LASTMILE_SPLIT=1` (PowerShell: `$env:LASTMILE_SPLIT=1;`) and you are asked to approve, or you type `lastmile split ok`. |
| Subagent | Denied, with no override. The subagent reports to its caller what it would have created. You can allow subagent creations for a session started with `LASTMILE_SUBAGENT_CREATE=allow`. |

The gate fails closed only once it has recognised a creation. Before that point,
every failure lets the call through with a visible message:

- an unreadable payload;
- a command the tokenizer cannot parse;
- an input over 8 MB;
- a missing `node`.

The gate answers within 10 seconds. A `gh` that hangs is cut off, and the gate
answers from local state, saying so.

### No end of turn with unverified changes (`record`, `stop`)

`record` stores each successful run of a command named in `.lastmile.json`. It
stores it against a fingerprint of the repository's working tree: HEAD, the
status, the diff, and untracked files that are not ignored. `.claude/` is left
out, because planning commands write there; the work itself is what counts.

A run does not count when its success could hide a failure:

- it is in a pipe, after `||`, or before `;` or `&`;
- it is nested in `bash -c`;
- it ran in the background, or failed;
- it is spelled differently from the configured command, such as with
  `--help`, `--version` or a narrowing filter.

At the end of a turn (`Stop`), and of each subagent (`SubagentStop`), `stop`
compares the tree with where the turn started. It reads nothing of the final
message.

| The turn | What happens |
|---|---|
| Changed nothing (discussion, reading) | Silent |
| Changed files, and every configured command succeeded at the current tree | Silent |
| Changed files, and a configured command has not | Blocked once, naming each command. Run them and report what they printed, or say which you did not run and why. |
| Blocked already, or another `Stop` hook has continued the turn (`stop_hook_active`) | The same list as context, once, then silent |
| Changed files in a repository with no `.lastmile.json` | A reminder as context, once a turn, never a block |

### The skill's core at session start and in every subagent (`session`, `subagent`)

`session` (`SessionStart`: startup, resume, clear, compact) and `subagent`
(`SubagentStart`) inject the `Core` section of `SKILL.md`. It holds the eight
rungs, the no-branch rule, the report rule and the banned sentences. It is about
2 KB, well under Claude Code's 10,000-character cap on hook output; anything
past 9,000 characters is cut with a visible note.

If your settings already load the skill at session start, remove that entry so
the text is not loaded twice. Both copies say the same thing, so running both
does no harm meanwhile.

## `.lastmile.json`

The file sits at the repository root and names the commands whose success the
`stop` hook requires after a change:

```json
{
  "test": ["dotnet test"],
  "artifact": ["dotnet publish src/Tool -c Release -o out", "out/tool --version"]
}
```

Only `test` and `artifact` are allowed, each a list of commands, spelled exactly
as they are run. An invalid file is named in the block's reason.

**`lastmile init`** writes the file for you. At session start, in a git
repository without one, `session` proposes it in one visible line. Nothing is
written until you type `lastmile init`.

The command reads a short table at the repository root:

| Found | `test` |
|---|---|
| A `.sln`, `.slnx`, `.csproj` or `.fsproj` | `dotnet test` |
| A `test` script in `package.json` (not npm's placeholder) | `npm test` |
| A `test:` target in the `Makefile` | `make test` |
| `go.mod` | `go test ./...` |
| `Cargo.toml` | `cargo test` |
| `pytest.ini`, or `[tool.pytest` in `pyproject.toml` | `python -m pytest` |

It writes `artifact: []`, because what your users receive is yours to name. It
never overwrites an existing file. It does not write:

- outside a git repository;
- where git would ignore the file;
- when nothing was detected;
- when `LASTMILE_DISABLE` includes `init`.

The file is left untracked for you to commit with your next change, because it
is real configuration and the commit is yours.

## Your commands

Type one as the whole prompt. The hook consumes it and shows you the answer, and
the model never sees it.

| Command | Does |
|---|---|
| `lastmile status` | Shows each repository's verify state and what has not run since the last change, a pending split approval, and where the decision log is |
| `lastmile split ok` | Approves the next branch, issue or pull request in the repository last refused, within the next turn |
| `lastmile init` | Writes `.lastmile.json` (above) |
| `lastmile off` | Switches every lastmile hook off for this session |
| `lastmile reset` | Clears this session's state and switches the hooks back on |

## Hooks and switches

| Id | Event | Does |
|---|---|---|
| `gate` | PreToolUse | Denies a new branch, issue or pull request beside open work |
| `record` | PostToolUse | Records successful, unmasked runs of `.lastmile.json` commands |
| `stop` | Stop, SubagentStop | Blocks once a turn when the tree changed and those commands have not run since |
| `session` | SessionStart | Injects the core, and proposes `lastmile init` |
| `subagent` | SubagentStart | Injects the core into each subagent |
| `prompt` | UserPromptSubmit | Counts turns, and consumes your commands |
| `init` | (none) | The `lastmile init` proposal and command |

Set these in the environment you start Claude Code from, so the model cannot
change them:

| Variable | Effect |
|---|---|
| `LASTMILE_GATE=remind` | Denials and blocks become context only |
| `LASTMILE_GATE=off` | Every lastmile hook exits at once |
| `LASTMILE_DISABLE=<ids>` | A comma-separated list of hook ids to switch off, for example `stop,init` |
| `LASTMILE_SUBAGENT_CREATE=allow` | Subagents may create branches, issues and pull requests (worktree workers) |

From narrowest to widest: `lastmile split ok` covers one action, `lastmile off`
one session, the variables every session started with them, and
`claude plugin disable lastmile@lastmile` disables the plugin. Each session's
state and decision log is kept under Claude Code's plugin data directory. Files
older than 14 days are pruned.

## With ECC

lastmile depends on nothing from ECC, and they coexist:

| ECC | What lastmile does | What you do |
|---|---|---|
| `/pr`, `/prp-pr` (push, then `gh pr create`) | A pull request for the current branch passes. One beside another open pull request of yours is denied. | Type `lastmile split ok` when that is meant |
| `/prp-implement` (`git checkout -b feat/<plan>` from main) | Passes, unless you have open pull requests or unpushed commits on the current branch | The same |
| `/santa-loop`, `/loop-start` (push, PR) | The same rules | The same |
| `/orchestrate-worktrees` | Its Node script creates the worker branches itself, which the gate never sees. Workers run as separate sessions under the main-session rule. | Nothing; set `LASTMILE_SUBAGENT_CREATE=allow` only if Agent-tool subagents must branch |
| `/plan`, `/prp-*` writing `.claude/plans`, `.claude/PRPs`, `.claude/prds` | Left out of the fingerprint, so they never make evidence stale | Nothing |
| ECC's `Stop` hooks (hookify, plan canvas, session summary) | Blocks once a turn with a short, self-contained reason. When another hook has already continued the turn, it adds context instead of a second block. | Nothing |
| ECC's `block-no-verify` | Not duplicated | Nothing |

## What is not enforced, and the known ways round

The hooks carry rung 8, rung 1's test and artifact runs, and the core's delivery.
These stay with the text, because only judgement can apply them:

- the avoidance test, the stop rule, rungs 2 to 7, and the self-signal;
- the banned sentences;
- whether a split you approve is really separate work.

Ways round that remain, so you can watch for them:

- **Commands the tokenizer cannot see:** a script file, `python -c "subprocess.run([...])"`,
  `git push origin HEAD:refs/heads/new`, or an issue made with `curl`.
- **A command line the tokenizer cannot parse** passes, unless it is recognised as a creation.
- **Weak evidence:** a configured command that runs nothing meaningful.
- **Untracked build output** that is not gitignored changes the fingerprint
  after each run. Gitignore build output.
- **Repositories never seen at turn start:** an edit made by a shell command,
  in a configured repository the session has not touched, is missed.
- **The model can edit or delete the state files** in the plugin data
  directory. Nothing guards them; such a write is visible in the transcript.
- **Once per turn:** after one block and one context note, the turn may end.

## What it does

**A gate** that runs before the agent reports work complete, defers anything,
or opens a new branch, issue or merge request:

1. Did I run the thing — the artifact, not the tests?
2. Did I claim a rule nothing enforces?
3. Am I about to file adjacent finished work instead of doing it?
4. Am I citing a ticket I created as an external constraint?
5. Would filing cost more than fixing?
6. Am I asserting something I have not opened?
7. Am I doing large work to avoid small work?
8. Am I opening a new branch, issue or merge request while an open one is
   coupled to this work?

**A bundle test** with an explicit split rule, so "does this belong in this
change?" has an answer rather than an instinct.

**A stop rule** — the counterweight, so finishing never becomes licence to keep
going. Before replacing, rewriting or deleting anything: *was this rewrite the
task, or did it become the task while I worked?* It stops and asks when the
thing already works and the task did not name it, when the change has grown to
rewrite most of an unnamed file, when the decision is the user's to make, or
when it would proceed without evidence it does not have. It never fires on
additive work, mechanical wide-but-shallow changes, or rewrites that **are** the
assignment — and it asks rather than abandons, because downing tools mid-change
produces the very half-finished state the rest of the skill prevents.

**Banned sentences** — the specific phrases that sound responsible and cost you
a turn.

**A self-auditing report**, on by default: every completion states what was
verified *and what was not*, with the reason. The second half is the point — you
should be able to skim and stop rather than read closely to work out what got
skipped. If you have to catch it, the rules bought nothing; the burden just moved
from your memory to your attention, which never lets up.

**A self-signal**: instant capitulation means the position was never reasoned,
and a correction that names no mechanism fixes nothing.

## What it is not

It does not license building more. Scope discipline is
[ponytail](https://github.com/DietrichGebert/ponytail)'s job, and where they
disagree, ponytail wins:

> **ponytail governs how much you build. lastmile governs whether you finish
> it.**

lastmile applies only to work already in hand.

## Provenance

Every rule came from a logged failure in real sessions, and each ships with the
evidence that produced it — a rule whose reason has been sanded off is the first
one dropped when it is inconvenient. The headline case: four consecutive
releases shipped a CLI binary with no `--help`, because every test ran in-process
and nothing ever executed the published artifact.

The stop rule was *derived*, not assumed. The starting hypothesis — "push back
above 50% rewritten" — was measured against two repos and rejected: size did not
predict trouble, a >50%-churn filter selected sixteen legitimate
operator-directed retirements and caught none of the real interventions, and
everything actually stopped was stopped at proposal stage, before it was ever a
diff. What the interventions shared was authority and verification, not size.

## Turning it off

Type `lastmile off` for this session, or see [Hooks and switches](#hooks-and-switches).

## License

MIT
