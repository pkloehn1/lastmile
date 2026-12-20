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
standard library. They write into your project only when you ask:
`/lastmile:init-confirm` writes `.lastmile.json`.

Without `node`, each hook fails and Claude Code shows a hook error on every
call. The tool call still goes ahead, because no lastmile hook is configured to
block when it fails. No lastmile switch can silence those errors, because the
switches are read by the hook, which then cannot start. Disable the plugin
instead (`claude plugin disable lastmile@lastmile`).

Then, in each repository, type `/lastmile:init` once (see
[`.lastmile.json`](#lastmilejson)).

## Commands

Each action has three routes:
- **A slash command:** type it, and lastmile carries it out before the model
  reads anything. The model then states the outcome in one line.
- **Ordinary words:** the model picks the action, says which one and why, and
  sends it. You confirm the three loosening actions at Claude Code's own
  permission prompt, which the model cannot answer.
- **A typed phrase,** as the whole prompt: the fallback that never involves the
  model (see [Typed phrases](#typed-phrases)).

| Action | Slash command | Typed phrase | In ordinary words, for example | Who confirms |
|---|---|---|---|---|
| See what lastmile is checking | `/lastmile:status` | `lastmile status` | "is lastmile on?" | Nobody: it only reads |
| Preview the setup file | `/lastmile:init` | `lastmile init` | "set lastmile up here" | Nobody: it writes nothing |
| Switch back on | `/lastmile:on` | `lastmile on` | "turn lastmile back on" | Nobody: it adds care; it works while lastmile is off |
| Switch off for this session | `/lastmile:off` | `lastmile off` | "switch lastmile off for now" | You: the slash command or the phrase, or Yes at the prompt |
| Let one creation through beside open work | `/lastmile:split [n]` | `lastmile split ok [n]` | "make the new branch anyway" | You, the same ways |
| Write the previewed setup file | `/lastmile:init-confirm` | `lastmile init confirm` | "yes, write that file" | You, the same ways |

How each rule is held:
- **The model cannot run the user-only three.** Their skills set
  `disable-model-invocation: true`, and the gate denies a Skill call for them.
  Their work is done only by the `expand` hook, which Claude Code runs when you
  type the command, never when the model calls the Skill tool.
- **For ordinary words,** the model sends
  `node "<plugin>/hooks/lastmile.js" control <action>` as the whole command,
  with nothing chained, piped, substituted or redirected. The gate answers
  only that exact form:
  - it lets `status`, `init` and `on` run at once;
  - it asks you about `off`, `split` and `init-confirm`;
  - it denies an action that does not exist, with the list of valid ones.

  `split` takes an optional number, `control split <n>`. With several refused
  targets and no number it asks you nothing; the model gets the numbered list
  to put to you.

  The `record` hook applies the action only for the call the gate answered, so
  your No changes nothing. Any other form gets no answer from the gate, the
  usual permissions apply, and `record` tells the model that nothing changed.
- **A subagent is refused** `off`, `split` and `init-confirm`, with no
  override.
- **Where Claude Code cannot show you a prompt,** the gate denies the three
  loosening actions and names the slash command. That covers
  `bypassPermissions`, `dontAsk`, a missing mode and any mode lastmile does not
  know. It also covers the `LASTMILE_SPLIT=1` prefix.

## What the hooks enforce

The skill text is read once and then summarised. So the hooks act at the moment
a rule applies, and they check facts Claude Code reports, not the model's
account of them:

- the command that ran, and whether it succeeded;
- the repository's git state;
- your open pull requests, from `gh`, or merge requests, from `glab`.

### No new branch or pull request beside open work (`gate`)

Before a command creates a branch or a pull request, the gate reads the open
work of the repository it targets. The commands it recognises:

| Creates | Commands |
|---|---|
| A branch | `git switch -c`, `git checkout -b`, `git branch <new>`, `git worktree add`, `git stash branch`, `gh issue develop`, `gh api` POST to `git/refs` or GraphQL `createRef`, MCP `create_branch` |
| A pull or merge request | `gh pr create`, `gh api` POST to `pulls` or GraphQL `createPullRequest`, `glab mr create`, MCP `create_pull_request` or `create_merge_request` |

Creating an issue is never denied, by any route: an issue is the record work
starts from, and new work starts at the branch. `gh issue develop` makes a
branch, so it is gated as one.

A merge request is treated as a pull request throughout, so one for the current
branch passes through `glab` and through either MCP tool, just as
`gh pr create` does, unless another branch made this session has unpushed
commits of its own. An MCP `create_merge_request` or `create_pull_request`
that names its source branch (`source_branch`, or GitHub's `head`) is that
branch's own request instead: the source passes, and the current branch counts
as open work like any other.

Open work is any of:

- an open pull request of yours on GitHub (`gh pr list --author @me`), or an
  open merge request of yours on GitLab (below);
- unpushed commits on the current branch, unless it is the default branch;
- unpushed commits of its own on a branch made this session, however it was
  made: by a command the gate parses, by a script or helper it cannot, from a
  detached HEAD, or in another worktree of the same repository.

Unpushed means:
- past its upstream;
- with no upstream, on no remote branch;
- with no remote at all, not on the default branch.

A branch whose configured upstream is gone (pushed, then merged and pruned) was
pushed once and counts nothing. For a branch made this session, only commits of
its own count: none reachable from the current HEAD or from the request's
source branch. So a placeholder branch made at the current HEAD counts nothing,
and a branch stacked on another counts only the commits it adds.

A branch made this session is one that was not there at the session's first
look at the repository. `session` takes that look for the repository it starts
in, and `record` takes it the first time a Bash or PowerShell call runs in any
other. Branches made by that first call, including the call's own, become part
of the list. Only the call's working directory is looked at: a `git -C` into
another repository does not take that repository's list. Linked worktrees
share one list, keyed by git's common directory, so a branch made in one
worktree is seen from the main one. A branch with no unpushed commits is not
open work.

Every creation is judged against one target: forge, host, repository and
branch. Each denial, question, answer and status report shows it in up to
three lines, leaving out a line whose value is not known:

```text
Repository: group/project (GitLab, gitlab.example.com)
Checkout: C:\work\project
Branch: fix/x (tip 1a2b3c4)
```

The decision log carries the same target as a key, such as
`gitlab:gitlab.example.com/group/project`, `github:github.com/o/r` or
`local:C:\work\project`. An approval holds for one key, compared exactly. The
target is worked out this way:

- **Repository:** the one named by `gh -R` or `glab mr create -R` (`-Rx`,
  `--repo` and `=` forms too), a `GH_REPO=` prefix on `gh`, the
  `repos/<owner>/<repo>/` path of a `gh api` call, a GitLab MCP tool's
  `project_id`, or a GitHub MCP tool's `owner` and `repo`; else the `origin` of
  the directory the command runs in.
  `gh -R` takes `OWNER/REPO`, `HOST/OWNER/REPO` or a URL. For `glab` a plain
  path is always the project path, subgroups included, never a host.
- **Forge:** GitLab for a GitLab tool or `glab -R`, GitHub for a GitHub tool or
  `gh -R`. From `origin`, a dotted host other than `github.com` or one of its
  subdomains (such as `ssh.github.com`, GitHub's SSH over port 443) is GitLab;
  `github.com`, its subdomains and a dotless host are GitHub; no origin, or a
  local-path origin, is `local`.
- **Host:** `github.com` for GitHub. For a named GitLab project, the host the
  name carries (a URL); else the host of the GitLab checkout the command runs
  in, which is where `glab` reads it; else `?`, shown as "host unknown", which
  matches only itself. A GitLab MCP tool's project is taken to be on that
  checkout's host too.
- **Branch:** the pull request's source (`gh pr create --head` or `-H`,
  `glab mr create --source-branch` or `-s`, MCP `head` or `source_branch`);
  else the current branch of a checkout of the target. The tip is shown when
  that checkout has the branch.

So `git switch -c` in a checkout of `o/r` and an MCP creation naming `o/r` are
one repository, and `o/r` on GitHub and `o/r` on GitLab are two.

GitLab is read with one `glab` call:

```text
glab api -X GET projects/:fullpath/merge_requests -f state=opened -f scope=created_by_me -f per_page=100
```

That call runs in the repository, so `glab` fills in `:fullpath` and the host
from the remote. For a named project, `:fullpath` is replaced by its path,
URL-encoded, or its numeric ID. `glab` takes the host from the working
directory's repository; a host the name carries that differs from it is
passed with `--hostname`. A GitHub target uses `gh`. A local target makes no
forge call. Each command makes at most one call to one of the two, under the
same 10-second deadline.

The `glab` form comes from the installed binary's own help (glab 1.133.0):
- `glab api` documents `-X GET` with `-f` fields as query parameters, and the
  `:fullpath` placeholder.
- `glab mr list --author` takes only a username, with no "mine" form, so it is
  not used.

The `state=opened` and `scope=created_by_me` parameters, and the `iid`, `title`
and `source_branch` fields, are from GitLab's REST documentation. The hook was
tested against a fake `glab`, not against a live GitLab.

A read that fails denies the creation, because open work the gate cannot see is
not taken to be none. That covers a CLI that is missing, not signed in, timed
out, answering with an HTTP error, or printing something other than JSON. The
reason names the real cause and the fix that matches it:
- **Not installed, or not on the PATH** of the terminal Claude Code started from:
  install it, or start Claude Code from a new terminal, because a terminal
  opened before an install does not see it.
- **Not signed in:** the tool's own first line of error, then
  `glab auth login --hostname <host>` or `gh auth login`.
- **Another failure,** such as an HTTP error: the tool's own first line of
  error. Anything shaped like a token is hidden.
- **No answer in time,** or an answer that is not JSON: said as such.

The cause sits in its own section of the denial, one fact a line:

```text
Your open pull requests could not be checked:
  gh is not signed in. It said:
    "To get started with GitHub CLI, please run:  gh auth login"
  Fix: sign in with `gh auth login`, then try again.
```

Both ways past a denial work as for open work:
- `LASTMILE_SPLIT=1` turns it into a prompt for you;
- `/lastmile:split` (or `lastmile split ok`) passes the next creation in a
  target refused this session.

A subagent is denied with no override. A pull or merge request for the current
branch is denied too while the read fails: the read is what shows whether
another one is open, and an unsigned `gh` or `glab` could not create it anyway.

A GitHub Enterprise host is not `github.com`, so it is read with `glab`, which
fails there and denies. So does any other forge on a dotted host.

Local branches and backup branches that were there before the session are not
open work unless current. A branch that already
exists, such as with `git checkout -B main origin/main`, creates nothing.

The gate reads command structure, not text. Its tokenizer understands:

- single, double and ANSI-C quotes, here-documents, `<<<`, arithmetic `$((…))`,
  PowerShell here-strings and block comments;
- `;`, `&&`, `||`, pipes, `(…)`, `$(…)` and backticks, and in Bash also inside
  double quotes (a substitution there that cannot be read is skipped, and an
  unclosed `$(` is plain text);
- Bash keywords that start a compound command (`if`, `then`, `do`, `else`,
  `while`, `{`, `!`), and PowerShell script blocks `{ … }`;
- `git -C`, `cd x &&`, wrappers such as `sudo` and `xargs`, and `bash -c` style payloads.

A creation is judged in the repository its command runs in. `cd`, `pushd`,
`Set-Location` and `git -C` move it, also behind `command`, `builtin` or `time`
and their options, in
order and relative to the session's directory, and Git Bash drive paths such
as `/c/work/shop` count as `C:\work\shop`. A directory change the gate cannot
resolve is refused, with no override, and the model is told to name the
directory literally: an unset variable, a command substitution, `cd -`,
`popd`, a bare `cd`, a path that is not a directory, or `env -C`, `env
--chdir`, `sudo -D` or `sudo --chdir`. An absolute path after it resolves the
command again. A `"$(…)"` substitution in a command that changes directory
anywhere is refused too, since the gate does not track where it stands.

A directory change moves the commands joined to it by `&&`, as in
`cd D && git switch -c x` or `git fetch && cd D && gh pr create`. It moves the
commands after its `;` or line end only when it runs for certain, in the same
shell: first in its list, not piped, not run in the background with `&`, and
after no group, substitution or compound command (`( )`, `{ }`, backticks,
`if`, `while`, `for`, `case`). Otherwise a creation after it is refused as
unresolved, because it may run in either directory. So one group, substitution
or compound command anywhere earlier in a command makes every later
`;`-separated directory change refuse, while the `&&` form still passes.
`&>` and `&>>` are redirections, not `&`. PowerShell is read the same
way. Its `&&` and `||` work as in Bash. A pipeline or script block there shares
the directory, but is refused all the same: the gate errs toward refusing.

A creation that names its repository is judged against that repository (see
the target, above). Its open pull or merge requests are read there. The working
directory's unpushed commits count only when the working directory is a
checkout of the same target: same forge, host and path. These are refused with
no override, because the gate cannot tell which repository is meant:

- a repository or source branch named twice with different values, since
  `gh` and `glab` take the last: `-R a/b --repo c/d`, `-H x --head y`, or
  `GH_REPO=a/b` with `-R c/d`;
- a `-R`, `-H` or `-s` that may be another flag's value: a joined form such as
  `-Rx` right after a flag (`--name -Rx`), an exact or `--repo=` form right
  after a flag of that tool that takes a value (`--title -H x`), a short
  cluster holding the letter (`-cR o/r`), or one holding a space
  (`--name "-R o/r"`); `--draft -R o/r`, `-d -R o/r` and `--fill -R o/r` pass
  for `gh`;
- `GH_REPO`, `GH_HOST`, `GIT_DIR` or `GIT_WORK_TREE` set by the command for
  what follows (`export`, `declare -x`, cmd's `set`, a bare assignment, or
  PowerShell's `$env:NAME = …` in any spacing): every later creation in that
  command is refused, naming the variable;
- a GitLab `project_id` and a GitHub `owner` and `repo` in one call;
- `--git-dir`, `--work-tree`, or a `GIT_DIR=`, `GIT_WORK_TREE=` or `GH_HOST=`
  prefix, given directly or through `env`, which move git or `gh` off any
  checkout the gate can judge;
- a GraphQL `createPullRequest` or `createRef`, which names its repository by
  an ID; the model is told to use `gh pr create` or the REST endpoint.

So a `grep`, `echo`, commit message or here-document that mentions
`git switch -c` creates nothing, and passes.

| Who | What happens, and the way forward |
|---|---|
| Main session | Denied. The reason starts "Not created:", lists what is open, states the ride-along test when an open branch is listed, and tells the model to stop and tell you, in plain words, what is open and what your choices are: put the work on the open branch (`git switch <branch>`, or the path of the worktree that has it checked out), or create it anyway. The model may re-send the command prefixed with `LASTMILE_SPLIT=1` (PowerShell: `$env:LASTMILE_SPLIT=1;`) only after you say so in your own words, and you then confirm at the permission prompt, which stays the control. Where no prompt can reach you (see [Commands](#commands)), the prefix is denied. Or you type `/lastmile:split` (or `lastmile split ok`). |
| Subagent | Denied, with no override. The subagent reports to its caller what it would have created. You can allow subagent creations for a session started with `LASTMILE_SUBAGENT_CREATE=allow`. |

Every refusal and prompt is set out as short labelled sections with a blank
line between them. A long title is cut with an ellipsis, so each list line
stays on one line. A main-session denial reads:

```text
Not created: branch
Repository: acme/shop (GitHub, github.com)
Checkout: C:\work\shop
Branch: main (tip 1a2b3c4)

Open work:
  - feat/cart (PR #7: Cart totals round per line, not per…)
  - fix/vat-label (created this session, 2 unpushed commits)

Ride-along test:
  Found doing this work, same deploy unit as an open branch, no riskier,
  switches nothing on, reverts alone, verified?
  Commit it there as its own commit. If not, the user can let one creation through.

Choices:
  1. Put this work on the open branch as its own commit:
     git switch feat/cart
  2. Create it anyway: the user says so, or types /lastmile:split

For Claude:
  Stop and tell the user the two choices in plain words.
  Create it anyway only after the user says so in their own words. Then:
  - first write one line naming the action, for example:
    "You asked to create it anyway, so I am sending it with lastmile's split;
    you will be asked to confirm."
  - then re-send the same command prefixed with
      LASTMILE_SPLIT=1             (Bash)
      $env:LASTMILE_SPLIT=1;       (PowerShell)
  The user then confirms at the prompt.
```

The re-send then shows you this at the permission prompt:

```text
lastmile: create this branch even though work is open?
Repository: acme/shop (GitHub, github.com)
Checkout: C:\work\shop
Branch: main (tip 1a2b3c4)

Open work:
  - feat/cart (PR #7: Cart totals round per line, not per…)

Approve only if you asked for it.
```

The line the model writes before it re-sends is an instruction only: no hook
can check a sentence. The permission prompt is the control.

The gate fails closed only once it has recognised a creation. Before that point,
every failure lets the call through with a visible message:

- an unreadable payload;
- a command the tokenizer cannot parse;
- an input over 8 MB;
- a missing `node`.

The gate answers within 10 seconds. A `gh` or `glab` that hangs is cut off,
and the creation is denied with the sign-in line, as for any failed read.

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

Untracked files up to 1 MB are hashed by content, so touching one without
changing it is no change. Larger ones are compared by size and time.

At the end of each main-session turn (`Stop`), `stop` compares each configured
repository's tree with where the turn started. It reads nothing of the final
message, and it does not run for subagents: their edits are checked when the
main turn ends.

The starting point is taken afresh at every prompt, so edits you make between
turns never count against the model. That costs one fingerprint per configured
repository the session holds: about a second on a large repository, with 8
seconds in all per prompt. A repository not fingerprinted in that time is
dropped and never counted as changed. The next edit in it registers it again as
changed, and a run of one of its commands registers it from the tree as it is
then, so a run alone blocks nothing.

| The turn | What happens |
|---|---|
| Changed nothing (discussion, reading) | Nothing |
| Changed files, and every configured command succeeded at the current tree | Nothing |
| Changed files, and a configured command has not | Blocked once, naming each command. Run them and report what they printed, or say which you did not run and why. |
| Blocked already this turn, or another `Stop` hook has continued the turn (`stop_hook_active`) | Nothing |
| Any turn in a repository with no `.lastmile.json` | Nothing |

### The skill's core at session start and in every subagent (`session`, `subagent`)

`session` (`SessionStart`: startup, resume, clear, compact) and `subagent`
(`SubagentStart`) inject the `Core` section of `SKILL.md`. It holds the nine
rungs, the when-to-ask rule, the no-branch rule, the report rule and the banned
sentences. It is about 3.9 KB, well under Claude Code's 10,000-character cap on hook output; anything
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

**Setting it up** follows ECC's project setup (`/project-init`): detect, show
what would change, then apply only after you confirm. At session start, in a
git repository without the file, `session` proposes it in one visible line.
Then two steps, by any route in [Commands](#commands):

1. `/lastmile:init` shows exactly what would be written and where: the file that
   showed the test command, the path, and the full content. It writes nothing.
2. `/lastmile:init-confirm` writes exactly that preview, then reads the file
   back and shows it.

The preview reads a short table at the repository root:

| Found | `test` |
|---|---|
| Exactly one `.sln` or `.slnx`, or no solution and exactly one `.csproj` or `.fsproj` | `dotnet test` |
| A `test` script in `package.json` (not npm's placeholder) | `npm test` |
| A `test:` rule in the `Makefile` (not a `test :=` variable) | `make test` |
| `go.mod` | `go test ./...` |
| `Cargo.toml` | `cargo test` |
| `pytest.ini`, or `[tool.pytest` in `pyproject.toml` | `python -m pytest` |

It writes `artifact: []`, because what your users receive is yours to name. It
never overwrites a file, including one made between the preview and the
confirm. It does not write:

- outside a git repository;
- where git would ignore the file;
- when nothing was detected;
- when `LASTMILE_DISABLE` includes `init`, which also stops the session-start
  proposal.

The file is left untracked for you to commit with your next change, because it
is real configuration and the commit is yours.

## Typed phrases

Type one as the whole prompt. The hook consumes it and shows you the answer, and
the model never sees it. They are the fallback for when the model is confused
or refuses; `lastmile reset`, which also clears the session's state, exists only
here.

Claude Code shows the answer under its own label, "UserPromptSubmit operation
blocked by hook". That is only how it presents a hook that consumes a prompt:
the hooks documentation offers no other way to answer without passing the text
to Claude. The slash commands have no such label, because they block nothing.
So every typed answer starts with the command and the time, then the outcome,
and ends with "Handled by lastmile; nothing was sent to Claude.":

```text
lastmile off (23:04:17): lastmile is OFF for this session.
Type /lastmile:on to turn it back on.
Handled by lastmile; nothing was sent to Claude.
```

The documentation does not say the input box is cleared after such an answer,
and in practice the text stays there, so Enter sends it again. A repeat is
harmless:
- a second `lastmile off` says it was already off, and since when;
- a second `lastmile split ok` while the first waits, or within a minute of
  the first once it is used, grants no second creation, and names the target
  of the first;
- a second `lastmile init confirm` says the file was already written.

| Phrase | Does |
|---|---|
| `lastmile status` | Shows each repository's verify state and what has not run since the last change, a split approval that has not expired, the numbered list of targets refused this session, and where the decision log is |
| `lastmile split ok [n]` | Approves one new branch or pull request, within the next turn, in a target refused this session. With one refused target, that one. With several and no number, nothing: it shows the numbered list, in the order first refused, and `lastmile split ok <n>` picks one. A target refused again keeps its number, so a number names one target until that target is let through. With none, nothing: nothing has been refused. The answer names the target in full. An approval not used by then expires, and a new `lastmile split ok` grants a new one. A repeat while one waits, or within a minute of the approval once it is used, grants nothing more. Typed `lastmile` phrases do not count as turns |
| `lastmile init` | Shows the `.lastmile.json` it would write, and where (above) |
| `lastmile init confirm` | Writes the file that `lastmile init` showed |
| `lastmile off` | Switches every lastmile hook off for this session (the prompt and expand hooks still read your commands, and the gate still answers `control on`) |
| `lastmile on` | Switches lastmile back on, keeping this session's state |
| `lastmile reset` | Clears this session's state and switches the hooks back on |

## Hooks and switches

| Id | Event | Does |
|---|---|---|
| `gate` | PreToolUse | Denies a new branch or pull request beside open work in the repository it targets; answers the model's control form; denies the model a Skill call for `/lastmile:off`, `split` and `init-confirm` |
| `record` | PostToolUse | Records successful, unmasked runs of `.lastmile.json` commands; stores a repository's local branches at the session's first shell call there; applies a control action for the one call the gate answered |
| `stop` | Stop | Blocks a main-session turn once when the tree changed and those commands have not run since |
| `session` | SessionStart | Injects the core, proposes `/lastmile:init`, and stores the starting repository's local branches |
| `subagent` | SubagentStart | Injects the core into each subagent |
| `prompt` | UserPromptSubmit | Counts turns, takes each configured repository's starting tree, and consumes your typed phrases |
| `expand` | UserPromptExpansion | Carries out a `/lastmile:<action>` you type, and gives the model the outcome |
| `init` | (none) | The `/lastmile:init` proposal, preview and confirm |

Set these in the environment you start Claude Code from, so the model cannot
change them:

| Variable | Effect |
|---|---|
| `LASTMILE_GATE=remind` | Denials become context only; the end-of-turn block becomes a message to you |
| `LASTMILE_GATE=off` | Every lastmile hook exits as soon as it starts (when `node` is missing, nothing starts; see Install) |
| `LASTMILE_DISABLE=<ids>` | A comma-separated list of hook ids to switch off, for example `stop,init` |
| `LASTMILE_SUBAGENT_CREATE=allow` | Subagents may create branches and pull requests (worktree workers) |

From narrowest to widest: `/lastmile:split` covers one action, `/lastmile:off`
one session, the variables every session started with them, and
`claude plugin disable lastmile@lastmile` disables the plugin. Each session's
state and decision log is kept under Claude Code's plugin data directory. Files
older than 14 days are pruned. Each log entry about a creation or an approval
carries `target` (the key above), and `branch` and `directory` when known.

## With ECC

lastmile depends on nothing from ECC, and they coexist:

| ECC | What lastmile does | What you do |
|---|---|---|
| `/pr`, `/prp-pr` (`git push -u origin HEAD`, then `gh pr create`) | A pull request for the current branch passes, unless another branch made this session has unpushed commits of its own. One beside another open pull request of yours is denied. | Type `/lastmile:split` when that is meant |
| `/prp-implement` (on a clean main, `git checkout -b feat/{plan-name}`) | Passes, unless you have open pull requests, or unpushed commits on the current branch or on a branch made this session | The same |
| `/santa-loop` (`git push -u origin HEAD` once both reviewers pass) | Nothing to check: a push creates no branch or pull request | Nothing |
| `/loop-start` | Nothing to check: it prints the commands that start a loop and creates nothing itself. A creation inside the loop meets the rules above. | The same as above |
| `scripts/orchestrate-worktrees.js` (run by `/multi-workflow`, or `npm run orchestrate:tmux`) | Its Node code runs `git worktree add -b` itself, which the gate never sees at the time. When the main session started it, each worker branch with unpushed commits then counts as open work there. Each worker runs the plan's own launcher command in a tmux pane. When that command starts Claude Code, the worker is a separate session under the main-session rule. | Nothing; set `LASTMILE_SUBAGENT_CREATE=allow` only if Agent-tool subagents must branch |

The commands in this table were read from ECC 2.2.3, at these places:
- `commands/pr.md` and `commands/prp-pr.md`, lines 88 and 137;
- `commands/prp-implement.md`, line 85;
- `commands/santa-loop.md`, line 175;
- `commands/loop-start.md`;
- `commands/multi-workflow.md`, line 115;
- `scripts/lib/tmux-worktree-orchestrator.js`, lines 213 to 240 and 232.

No test runs ECC itself.
| `/plan`, `/prp-*` writing `.claude/plans`, `.claude/PRPs`, `.claude/prds` | Left out of the fingerprint, so they never make evidence stale | Nothing |
| ECC's `Stop` hooks (hookify, plan canvas, session summary) | Blocks at most once a turn, with a short, self-contained reason. When another hook has already continued the turn (`stop_hook_active`), it does nothing. | Nothing |
| ECC's `block-no-verify` | Not duplicated | Nothing |

## What is not enforced, and the known ways round

The hooks carry rung 8 for branches and pull requests, rung 1's test and
artifact runs, and the core's delivery. These stay with the text, because only
judgement can apply them:

- the avoidance test, the stop rule, rungs 2 to 7, and the self-signal;
- an issue filed to defer adjacent finished work, which rungs 3 to 5 forbid:
  the gate never denies an issue, so only the written rules stop it;
- the banned sentences;
- whether a split you approve is really separate work;
- the ride-along judgment itself (rung 9): deploy unit, risk and
  revertability are not machine-checked. The hook only makes branches made
  this session visible while they are unpushed, and prints the test in the
  denial.

Ways round that remain, so you can watch for them:

- **A branch made by a script is seen after the call that made it, not
  before,** so the first such creation is never denied. A creation the gate
  cannot parse, such as another run of the same script, is never denied
  either. Only the next creation the gate parses beside it is: `git switch -c`,
  a `gh` or `glab` create, or an MCP create.
- **Branches cut one after another by runs of a repository's own script,** the
  pattern in the skill's Gate 9 record, are never stopped as each is made; that
  pattern is still covered only by the skill text.
- **Branches made before the session started** are not counted unless current.
  Nor are branches made in a repository before the session's first look at it.

- **Commands the tokenizer cannot see:** a script file, `python -c "subprocess.run([...])"`,
  `git push origin HEAD:refs/heads/new`, a git alias (`git -c alias.nb="switch -c" nb x`),
  `Start-Process git -ArgumentList …`, or a pull request made with `curl`.
- **GitHub Enterprise and other forges on their own host** are read with
  `glab` (above), which fails there, so every creation is denied until you use
  an override. A creation that names its repository is read with `gh` on its
  default host instead, where a repository with the same path answers for it.
  A dotless host (an SSH alias) is keyed as `github.com`.
- **A numeric GitLab `project_id`** cannot be matched to `origin` without a
  second forge call, so the working directory's unpushed commits always count
  against it, even when it names another project. Its key is
  `gitlab:?/<id>`, so an approval for it does not cover the same project named
  by its path.
- **A GitLab project named by its path alone, outside any GitLab checkout,**
  has host `?`. It is read on `glab`'s default host, and a project with the
  same path there answers for it. Its key differs from the same project's key
  on a known host, so an approval for one does not cover the other.
- **A GitLab MCP server pointed at another GitLab host** is not seen: its
  project is taken to be on the host of the GitLab checkout the session is in,
  so it shares that host's keys.
- **`GH_REPO`, `GH_HOST`, `GIT_DIR` or `GIT_WORK_TREE` in the environment
  Claude Code started with** is not read. `gh` then reads that repository while
  the gate judges the working directory's. Nor is one set by `read`, `eval`,
  `source` or `.`, or in PowerShell by `Set-Item env:`, `New-Item env:` or
  `[Environment]::SetEnvironmentVariable`.
- **A flag that takes a value and is missing from the gate's list** lets the
  `-R`, `-H` or `-s` after it be read as a flag, though `gh` or `glab` reads it
  as that flag's value.
- **A GitLab on a dotless host,** such as `localhost`, is read with `gh`, which
  fails there with the same result, unless the creation names its project.
- **A repository with no origin, or a local-path origin,** makes no forge call,
  so only unpushed commits count. A creation that names another repository is
  read from the forge, and those commits do not count against it. Its key is
  its checkout's root, so each linked worktree of it is a target of its own.
- **PowerShell subexpressions inside double quotes,** such as
  `Write-Host "$(git switch -c x)"`, are not read. Nor is a Bash substitution
  inside double quotes that cannot be parsed.
- **A command line the tokenizer cannot parse** passes, unless it is recognised as a creation.
- **Weak evidence:** a configured command that runs nothing meaningful.
- **Untracked build output** that is not gitignored changes the fingerprint
  after each run. Gitignore build output.
- **Repositories never seen at turn start:** an edit made by a shell command,
  in a configured repository the session has not touched, is missed.
- **The model can edit or delete the state files** in the plugin data
  directory. Nothing guards them; such a write is visible in the transcript.
- **Once per turn:** after one block, the turn may end without the runs.
- **Subagents' turns are not checked on their own:** a subagent's unverified
  edit is caught when the main turn ends, not when the subagent reports.

Not verified yet, by any test or live session:

- **How the permission prompt lays out lastmile's question.** The tests check
  the text lastmile sends. Nobody has yet seen the dialog keep its blank lines
  and indents, because it vanishes once it is answered.
- **The deny in `bypassPermissions` and `dontAsk` modes,** in a real session.
  The tests send those modes in a payload; a live session has not run in them.
- **A model trying `/lastmile:off`, `split` or `init-confirm` itself,** in a
  real session. The tests deny a Skill call for them. The name of the field
  the gate reads, `skill`, comes from the Skill tool's own definition, not
  from the hooks documentation.
- **macOS.** CI runs on Linux and Windows, and the live sessions ran on
  Windows.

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
9. Am I opening a branch for a small change found along the way?

**A bundle test** with an explicit split rule, so "does this belong in this
change?" has an answer rather than an instinct.

**A ride-along test** for small changes found along the way and coupled to
nothing: one that shares the open branch's deploy unit, is no riskier and
reverts alone goes on that branch as its own commit, not on a branch of its
own. A list of findings is grouped before any of it becomes an issue or a
branch.

**A when-to-ask rule**: ask only when the answer changes what gets built or
whether it gets built. What the task, a written rule or a reversible local step
settles is decided, said in one line, and carried on. A list the agent wrote
itself is a proposal, and its scope is confirmed once, grouped, before it works
items beyond the request.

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

## Text shared with other plugins

Two blocks of `skills/lastmile/SKILL.md` are the same words in the plugins that
carry them, so each plugin works installed on its own with the same
expectations. Each sits between marker comments and is not reworded here:

| Block | Markers | Shared with | Where |
|---|---|---|---|
| Ride-along conditions | `shared:ride-along` | [blastradius](https://github.com/pkloehn1/blastradius) | "The ride-along test" |
| When to ask | `shared:when-to-ask` | [karpathy-minimalism](https://github.com/pkloehn1/karpathy-minimalism) | "When to ask" |

The `validate` workflow checks this on every pull request and once a week (Mondays, 06:00 UTC). For each block it requires exactly one start marker before exactly one end marker in this repository's `SKILL.md`, fetches the sibling's `SKILL.md`, and compares the text between the markers with `diff`. A difference fails the run, as does a malformed block in the sibling. A sibling with no such block yet gets a `::notice::` and the step passes, so the check starts to bite only once both sides have published the block. The sibling's file comes from the branch with the same name as the branch under test when that exists, else from `main`: a change to a block lands by giving the branches in every repository that carries it the same name.

## Turning it off

Type `/lastmile:off` (or `lastmile off`) for this session, or see [Hooks and switches](#hooks-and-switches).

## License

MIT
