---
name: init-confirm
description: Writes the .lastmile.json that /lastmile:init previewed, never over an existing file. Only the user runs this, by typing /lastmile:init-confirm.
disable-model-invocation: true
---

# lastmile init-confirm

lastmile carried this command out when the user typed it. Its answer is in your
context, in a line that starts `lastmile /lastmile:init-confirm`. Give that
answer to the user in one line, and do nothing else.

If there is no such answer in your context, nothing was written. Say so in one
line, and say that the user can type `lastmile init confirm` instead.
