---
name: init
description: Previews the .lastmile.json that lastmile would write for this repository, and where. Writes nothing. Use when the user asks to set lastmile up for a repository.
---

# lastmile init

If your context already holds lastmile's answer for this command (a line that
starts `lastmile /lastmile:init`), show that preview to the user and stop.

Otherwise run this as the whole command, alone, with nothing before or after
it:

```text
node "${CLAUDE_PLUGIN_ROOT}/hooks/lastmile.js" control init
```

Then show the user the preview lastmile returns with it. Nothing is written.
The user writes it with `/lastmile:init-confirm`, or asks you to, and then
confirms at Claude Code's prompt.
