---
name: status
description: Shows whether lastmile is on for this session, which .lastmile.json commands have not run since the last change, and any approval waiting. Use when the user asks whether lastmile is on or what it is checking.
---

# lastmile status

If your context already holds lastmile's answer for this command (a line that
starts `lastmile /lastmile:status`), give that answer to the user in one line
and stop.

Otherwise run this as the whole command, alone, with nothing before or after
it:

```text
node "${CLAUDE_PLUGIN_ROOT}/hooks/lastmile.js" control status
```

Then give the answer lastmile returns with it to the user in one line.
