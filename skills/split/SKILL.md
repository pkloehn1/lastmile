---
name: split
description: Lets one new branch or pull request through beside open work, in a repository lastmile refused this session, chosen by number when there are several. Only the user runs this, by typing /lastmile:split.
argument-hint: "[number]"
disable-model-invocation: true
---

# lastmile split

lastmile carried this command out when the user typed it. Its answer is in your
context, in a line that starts `lastmile /lastmile:split`. Give that answer to
the user in one line. Then make the one creation the user asked for, and only
that one, in the repository the answer names.

If the answer approved nothing and lists numbered repositories, show the user
the list and say they can type `/lastmile:split <n>` to choose one. Create
nothing.

If there is no such answer in your context, nothing changed. Say so in one
line, and say that the user can type `lastmile split ok` instead.
