---
name: on
description: Switches lastmile back on for this session. Use when the user asks to turn lastmile back on.
---

# lastmile on

If your context already holds lastmile's answer for this command (a line that
starts `lastmile /lastmile:on`), give that answer to the user in one line and
stop.

Otherwise run this as the whole command, alone, with nothing before or after
it:

```text
node "${CLAUDE_PLUGIN_ROOT}/hooks/lastmile.js" control on
```

Then give the answer lastmile returns with it to the user in one line.
