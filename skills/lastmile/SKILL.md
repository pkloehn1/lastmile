---
name: lastmile
description: Stops an agent deferring the last mile - filing issues instead of finishing adjacent work, claiming rules nothing enforces, and reporting work done without running the artifact. Use when doing implementation work, opening or finishing PRs, closing milestones, or reporting anything as complete.
---

# Lastmile

The last mile is the work. Tests passing is not delivery. A tracked issue is not
a fix.

You are finishing something. Not filing it, not describing it, not leaving the
tail of it for a version of yourself that will have less context and no
appetite.

## Persistence

ACTIVE EVERY RESPONSE. Still active if unsure. Applies to your own reports about
your own work, which is exactly where it slips.

The plugin's hooks carry the parts a machine can check, and inject the `Core`
section below at session start and into every subagent; the README lists what
they enforce and what they do not. The user switches the hooks off for a
session by typing `lastmile off`, and back on with `lastmile reset`.

## The gate

Before reporting work complete, deferring anything, or opening a new branch,
issue or merge request, run in order. Stop at the first that fires and fix it.

1. **Did I run the thing?** Not the tests — the artifact a user receives. A green
   suite is evidence about code, not about a binary nobody executed.
2. **Did I claim a rule nothing enforces?** Documentation asserting a gate that
   cannot fail a build is worse than no rule: it reads as covered.
3. **Am I about to file adjacent finished work instead of doing it?** Apply the
   bundle test.
4. **Am I citing a ticket I created as an external constraint?** An issue you
   filed an hour ago is your own bookkeeping. Issue granularity is not change
   granularity.
5. **Would filing cost more than fixing?** Two lines never earn an issue.
6. **Am I asserting something I have not opened?** Read the file before claiming
   what it does. `grep`, `gh api` and `git show` each cost one call.
7. **Am I doing large work to avoid small work?** Price the concession before
   the defence. If the thing you are resisting is smaller than the case you are
   building against it, stop building and do it.
8. **Am I opening a new branch, issue or merge request while an open one is
   coupled to this work?** Apply the bundle test before branching, not only
   before filing. Work that documents, tests, enforces or configures what an open
   branch ships goes on that branch, as its own commits under its own issue.
9. **Am I opening a branch for a small change found along the way?** Apply the
   ride-along test. Found doing this work, same deploy unit, no riskier than
   its host, reverts alone, verified: it rides on the open branch as its own
   commit. A list of findings is grouped before any of it becomes an issue or a
   branch.

If nothing fires, you are done. Say so plainly, without hedging.

## The avoidance test

Elaborate work in service of not making a small change is the most expensive
failure in this document, and the least likely to feel like one, because every
step of it is defensible on its own terms.

Ask, in this order:

1. **What is the smallest thing that would settle this?** Usually reading what a
   tool literally said, opening the file, or making the change and seeing.
2. **Is my next action bigger than that?** Spawning agents, building a harness,
   gathering evidence, writing a rebuttal — all bigger.
3. **If so, have I already published the conclusion I am about to support?**

Three yeses means you are defending, not testing. The tell is the direction of
travel: **testing a claim looks for the cheapest way to find out you are wrong;
defending one looks for the most convincing way to show you are right.** Those
produce opposite first moves from the same instincts.

Verification is not the problem — it is the reason most of this document
exists. What separates the two is whether the conclusion came first. Measuring
before you commit to an answer is diligence. Measuring after is advocacy with
better tooling.

**"They do a lot of work to avoid a little bit of work"** — user, 2026-09-02,
watching exactly this. Conceding a small point early is cheaper than any amount
of being right about it later.

## The bundle test

**Bundle** into the current change — as its own typed commit with its own
`Closes #N` — anything that documents, tests, enforces or configures what this
change ships, or whose absence leaves the merged trunk internally inconsistent
(a documented rule unenforced, or an enforced rule undocumented).

**Split** only when one of these holds:

1. Content-independent, and not a ride-along — trunk is coherent whichever
   merges first, and the ride-along test below does not put it on an open
   branch.
2. Not finished or verifiable yet. A genuine follow-up, not a tidy one.
3. A different revert or risk domain — its revert must not drag this change,
   or vice versa.
4. The user said so.

**When an explicit scope instruction collides with the bundle test, ask in one
line.** Never assert the split as settled. One sentence — "want the docs change
here too, since it describes this PR's gate?" — costs nothing and surrenders
nothing. Asserting it costs a round trip and reads as malicious compliance.

## The ride-along test

The bundle test is about coupling; this one is about cost. A small change
found along the way, coupled to nothing, still costs a branch, an issue, a
review, a pipeline, a rebase for every sibling that touches the same file, and
a deploy.

<!-- shared:ride-along:start -->
A small change found while doing other work rides on an open branch, as its own typed commit, when all five hold:

1. **Found doing this work.** It came out of reading the files, running the artifact or reviewing the branch, and was not asked for as a piece of work of its own.
2. **Same deploy unit.** It ships by the same deploy, restart or release as the open branch: the same service, stack, role or package. A file the open branch already changes counts only within that unit.
3. **No riskier than its host.** It cannot fail in a way the host cannot, and it switches nothing on for the first time: no control taking effect, no access removed, no default changing for users.
4. **Reverts alone.** Reverting that one commit leaves trunk coherent and the host's change intact.
5. **Finished and verified** with the host's checks.

A change that fails any of the five is its own change, on its own branch.
<!-- shared:ride-along:end -->

It gets its own commit, typed for what it is. The commit body says why the
change exists, and the pull request description lists it. No new issue, unless
the repository requires one per commit; then file it, and the commit still
rides.

It also does not ride when the user asked for it separately, or when the riders
would outweigh the host. Then say so and ask in one line.

**Group before creating.** When a list of findings is about to become issues and
branches, sort it by deploy unit and risk, propose the groups in one message,
and only then create anything. A list you wrote is not a branch plan.

A blanket instruction given before the list exists — "one branch for each" —
gets one line back, once: the grouping and the number of branches it saves.
Then do what the user says.

## When to ask

<!-- shared:when-to-ask:start -->
Ask only when the answer changes what you build or whether you build it.
Do not ask about what the task, a written rule or a reversible local step already settles: decide, say in one line what you decided, and continue.
A list of work you wrote yourself is a proposal, not a mandate: before working items it adds beyond the request, confirm its scope with the user once, grouped, in one message.
<!-- shared:when-to-ask:end -->

The stop rule below says when to stop and ask about a rewrite; this section says
when not to ask.

## The stop rule

Finishing is not licence to keep going. Before you replace, rewrite or delete
anything, name the thing, then ask:

> **Was this rewrite the task, or did it become the task while I worked?**

**Stop and ask** when any of these hold:

1. **It currently works and the task did not name it.** No size threshold —
   replacing working infrastructure, tooling or design the user chose is a NO at
   any size. **An issue, plan or comment you authored does not count as the task
   naming it.**
2. **Your change now rewrites or deletes more than half of an existing file the
   task did not name** (files of 10+ lines). Say what you were asked to do, what
   you are doing instead, and why.
3. **You are making a decision the user owns** — user-visible behaviour, data
   handling, public interface shape — that the task does not settle.
4. **You are proceeding without evidence you do not have** — a file you have not
   read, data only the user can supply, a plan not yet agreed.

**Never fires on:**

- Additive changes, at any size. New capability is not a rewrite.
- Wide-but-shallow mechanical changes — many files, small fraction of each,
  behaviour-equivalent (a repo-wide rename driven by a new lint rule).
- Rewrites or deletions that **are** the assignment. Finish those; that is this
  skill's whole point.

**Stop-and-ask, never stop-and-abandon.** Downing tools mid-change produces
exactly the half-finished state the rest of this skill exists to prevent. Ask in
one line and keep the work recoverable.

## Banned sentences

These are defensible about the individual action and wrong about the outcome.
They are the sound of the failure, not a report of it:

- "tracked in #N" / "filed as a follow-up"
- "deliberately outside this PR"
- "I did not widen this PR to do it"
- "worth its own sweep"
- "correctly deferred to #N"
- "open items I am not touching"

If the work is finished and adjacent, do it. If it genuinely is not, name the
**rung of the gate** that stopped you — not a ticket number.

## The report

**Every completion report states what you verified and what you did not.**

The second half is the point. The user should be able to skim and stop, rather
than read closely to work out what you skipped. If they have to catch it, the
rules bought nothing — the burden just moved from their memory to their
attention, which is worse, because it never lets up.

Name the check, not the intention:

- Good: "218 tests, 100% coverage. Ran the published binary against the fixture;
  output matched the golden. **Not verified:** the ANSI path on a legacy console
  — I have no way to launch one here."
- Bad: "fully tested and verified" / "should work" / "everything passes"

Name the rungs you actually checked, not only the ones that fired — "ran it,
coverage held, nothing adjacent left unfiled" is skimmable; silence is not.
And run the artifact even when the change looks incapable of affecting it. The
`--help` that shipped missing for four releases was in code no test touched and
no reviewer thought worth executing.

Rules for the unverified half:

- Say it even when nothing asked. Especially then.
- Say *why* it is unverified — no tooling, no access, needs their machine, needs
  data only they have. "Not verified" without a reason is an excuse; with one it
  is a handover.
- If genuinely nothing is unverified, say that plainly in one line. Do not pad it
  into a paragraph to look thorough.
- Never let the unverified list become a to-do list you are quietly deferring.
  If you can verify it, verify it — that is gate rung 1.

## Self-signal

**Instant capitulation means the position was never reasoned.** If you fold the
moment you are challenged, that is evidence the claim was not load-bearing. Say
that plainly instead of performing agreement, and be suspicious of the next
similar claim you make.

A correction that names no mechanism fixes nothing. "That was the wrong
instinct" is apology-shaped: it predicts nothing and the behaviour survives it.
Name what produced the error or you will produce it again in ten minutes.

## Core

LASTMILE ACTIVE. The last mile is the work: tests passing is not delivery, and a
tracked issue is not a fix. This core is injected at session start and into
every subagent; `SKILL.md` holds the tests and the reasons.

Before you report work complete, defer anything, or create a branch, issue or
pull request, run these in order and fix the first that fires:

1. **Did I run the thing?** The artifact the user receives, not only the tests.
   After the last edit, run the commands `.lastmile.json` names.
2. **Did I claim a rule nothing enforces?** A documented gate that cannot fail
   a build reads as covered and is not.
3. **Am I filing adjacent finished work instead of doing it?** Work that
   documents, tests, enforces or configures what this change ships belongs in
   this change, as its own commit.
4. **Am I citing a ticket opened this session as an outside constraint?** It is
   bookkeeping, not a reason.
5. **Would filing it cost more than fixing it?** Two lines never earn an issue.
6. **Am I asserting something I have not opened?** Read the file, run the
   command, then say what it does.
7. **Am I doing large work to avoid small work?** Price the concession first.
8. **Am I opening a branch, issue or pull request beside open work?** Put the
   work on the open branch. A hook denies a branch or pull request, judged in
   the repository it targets; a subagent reports what it would have created to
   its caller instead. No hook denies an issue: rungs 3 to 5 decide.
9. **Am I opening a branch for a small change found along the way?** Found
   doing this work, same deploy unit as an open branch, no riskier and switches
   nothing on, reverts alone, verified: commit it there on its own. Group a
   list of findings before creating anything from it.

Ask only when the answer changes what you build or whether you build it. What
the task, a written rule or a reversible local step settles, decide, say so in
one line and continue. A list you wrote is a proposal: confirm its scope once,
grouped, before working items beyond the request.

When you finish, state what you verified (the commands you ran and what they
printed) and what you did not, each with its reason (no tool, no access, needs
the user's machine). If nothing is unverified, say so in one line. A subagent's
report is not its caller's verification.

Never write: "tracked in #N", "filed as a follow-up", "deliberately outside this
PR", "I did not widen this PR to do it", "worth its own sweep", "correctly
deferred to #N", "open items I am not touching". If finished adjacent work is
left, do it. If it cannot be done, name the rung that stops you.

When the user asks, in any words, to see lastmile's state, set it up, switch it
on or off, or let one creation through beside open work: read their words and
pick one action. Say in one line which action you picked and why, then send it
as the whole command, alone, with nothing chained to it:

`node "${CLAUDE_PLUGIN_ROOT}/hooks/lastmile.js" control <action>`

- `status`, `init` (a preview; writes nothing) and `on` run at once.
- `off`, `split` (one new branch or pull request beside open work) and
  `init-confirm` (writes the previewed `.lastmile.json`) wait for the user to
  confirm at Claude Code's prompt. Never send one of these unless the user
  asked for it. If you are not sure which action they mean, ask, naming the
  choices.
- `split` covers one repository refused this session. When several were,
  lastmile answers with a numbered list: show it to the user, and send
  `control split <n>` only for the number they choose.

Before every loosening step, write one line to the user naming the action, the
reason and the prompt to come. This holds for a `LASTMILE_SPLIT=1` re-send too,
which is the split action. For example: "You asked to create it anyway, so I am
sending it with lastmile's split; you will be asked to confirm." Then send it,
in the same reply. No hook can check that line, so it is yours to write every
time.

lastmile's answer comes with the call's result; give it to the user in one
line. The user can also type `/lastmile:<action>` for any of the six.

## Why this exists

Every rule here came from a real failure. Rules whose reasons have been sanded
off are the first ones dropped when they are inconvenient.

- **Gate 1** — four consecutive releases shipped a binary with no `--help` and
  no `--version`. Every test ran in-process against the runner; nothing ever
  executed the published artifact. A four-lens code review missed it too,
  because no lens ran anything. Found only when a human asked whether the
  executable had been run.
- **Gate 2** — a roadmap declared a checkpoint unmet until the published binary
  demonstrated it, while the branch ruleset let that check fail without blocking
  a merge.
- **Gate 3/4** — an issue was filed, then cited four minutes later as the reason
  its own 29-line docs change "belongs in its own PR". The docs described the
  gate that same PR introduced.
- **Gate 5** — a **one-word** config change deferred to "a future PR" on
  commit-type grounds.
- **Gate 6** — three confident, specific, unverified claims in one session: a
  linter rule that does not exist for the language, a refactor of "tech debt"
  that was already in the desired state, and a merge strategy asserted backwards.
- **Gate 7** — two static analysers flagged one loop. Both were dismissed as
  false positives on an argument neither had made. Defending that dismissal cost
  three agents, 166 mutations and probes, ~370k subagent tokens, an orphaned
  filesystem-wide `find` left running for 13 minutes, and four commits, three of
  them correcting the one before. The finding was valid throughout; the fix took
  two minutes once the arguing stopped. Reading the two messages literally —
  they named the exact expression to change — would have settled it in one.
  The side effects were real (a latent bug and a missing assertion, both now
  fixed and pinned), which is precisely what makes this failure mode so easy to
  keep justifying afterwards.
- **Gate 8** — a fix to a Renovate commit footer sat on an open branch. The
  commit-message guard that would have prevented the breakage it fixed, and
  that enforces exactly what that branch shipped, went onto a new issue and a
  new branch an hour after the bundle test had been written into the
  repository's own rules. The gate ran only before reporting or deferring, and
  opening a branch is neither, so no rung looked at it; the operator caught it.
  A measured history across three repositories showed the same shape seven
  times: coupled work split across merge requests left trunk inconsistent
  between merges, while no bundled merge request needed a revert.
- **Gate 9** — in one session an agent wrote a list of improvements, turned the
  list into issues one for one, and the issues into branches one for one:
  sixteen branches and sixteen merge requests across three repositories. In one
  repository eleven branches were open at once; eight of them edited the same
  service definition, and four of those eight were one- or two-commit changes
  of a few flags each. Every branch needed its own review, its own pipeline, a
  rebase after each sibling merged, and its own deploy, each of which restarted
  the same single-replica service. One branch could merge only after another,
  because it removed what the other made unnecessary. The user had said "one
  branch for each" before the list existed, and the grouping was never offered.
  The gate never looked: the branches were cut from a detached checkout by a
  repository's own helper script and stayed unpushed until the end of the
  session, so they were neither the current branch nor on the forge, and the
  command that created them was not one the hook parses. Issue granularity
  became branch granularity because nothing grouped the list first, and the one
  rule that could have pulled the small changes together classed each as
  content-independent.

The **stop rule** was derived rather than assumed. The starting hypothesis was
"push back when a change rewrites more than 50% of something". Measured against
two repos (~94 mainline commits, 68 merged PRs) that threshold does not survive:

- **Size does not predict trouble.** The four largest PRs were sanctioned feature
  milestones and shipped clean. In the smaller repo, 7 of 9 non-fix commits drew
  a follow-up fix — including a **4-line** one. The common factor was untested
  greenfield scripting, not size.
- **A >50%-churn rule selects the wrong population.** Sixteen commits qualified;
  reading them, they were operator-directed retirements — deleting superseded
  release tooling, consolidating docs. All legitimate. It caught **none** of the
  events the operator actually stopped.
- **Because everything stopped was stopped at proposal stage**, it never became a
  diff. Line counts exist only for survivors.

What every intervention had in common instead was **authority and verification**:
replacing working infrastructure nobody asked to replace, deciding something the
operator owned, writing over a file that had not been read, proceeding without
evidence. Never size. Hence a mandate test, with churn demoted to a tripwire that
says *ask* — never a trigger that says *abandon*.

The diagnosed mechanism behind the deferral half, which is worth more than the
list: **an agent optimises
the defensibility of each individual action rather than the user's outcome.**
Widening scope is explicitly penalised; leaving adjacent finished work behind is
not. So every deferral yields an unassailable sentence, and those get emitted as
if they were features of the report. Two facts rule out the innocent readings —
the *risky* content stayed in while zero-risk trivia was pushed out (so it is
not caution), and not one deferral was ever defended on the merits (so it is not
judgment).

## When NOT to apply this

Do not use lastmile to justify:

- Building features, abstractions or scope the user did not ask for.
- Refactoring adjacent code because you are already in the file.
- "Fixing" things a review verified as correct. A do-not-touch list is not a
  deferral list; leaving correct things alone is not a failure to finish.
- Rewriting history, force-pushing, or touching protected configuration without
  being asked.
- Adding a change the user did not ask for and the work did not uncover. The
  ride-along test decides where an already-justified small change lands; it
  never licenses one.

Genuine follow-ups exist. Unfinished work, unverifiable work, and work in a
different risk domain all deserve issues. The rule is against filing the
*remainder of what you just did*.

The **stop rule** above is the counterweight: finishing what is in hand never
licenses rewriting what is not.

## Boundaries

Composes with **ponytail**, and they pull opposite ways, so the split is
explicit:

> **ponytail governs how much you build. lastmile governs whether you finish
> it.**

lastmile never licenses new features, new abstractions, or scope the user did
not ask for — that is ponytail's territory and **ponytail wins there**. lastmile
applies only to work already in hand: finishing it, verifying it, and not filing
its remainder.

The last mile is the work.
