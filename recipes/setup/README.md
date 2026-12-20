# Recommended setup and conventions

## Extensions

Nothing here is required except Agentic Team for teams. The extensions can be
used without Team Console. For what the Console can display from other plugins,
see [Companion plugin compatibility](../../docs/plugin-compatibility.md).

| Extension | What it gives you | Team Console | Needed? |
| --- | --- | --- | --- |
| **Agentic Team** (`packages/agentic-team`) | Named, persistent agents; durable messages between them (`team_send_message`, `team_reply`, `team_broadcast`) | message chips with recipient names | yes, for teams |
| [Worklist](../../packages/pi-worklist/README.md) | Personal tasks, team delegation, results and dependencies | open tasks per agent | included by default, recommended |
| **Watch** (`packages/pi-watch`) | Durable watches: run a check, get notified, no tokens while idle | watches pill and list | recommended |
| **Background Jobs** (`packages/pi-background-jobs`) | Long-running commands as jobs with bounded output | jobs pill and list | recommended |
| **Compact At** (`packages/pi-compact-at`) | Compact at a token limit you choose, with a default (`/compact-at`) | limit in the context popover and bar, `/compact-at` | optional, inert until set |
| **Team Console** (`packages/pi-team-console`) | Web UI for all agents: chat, board, status, phone friendly | | optional, recommended |
| **Discord Remote** (`packages/discord-remote`) | The same remote chat over Discord | | optional alternative |

OMP itself provides subagents (`task`), a session todo list (`todo`) and web search, so
the Pi companions for those (`pi-subagents`, `pi-tasks`, `pi-web-access`) are not needed.

Provider-specific extras (subscription usage meters, for example) are recipes, not
recommendations: see [`../usage-meters`](../usage-meters/README.md).

With Team Console installed and configured, top-level TUI and RPC sessions
can be recorded by the hub even when they aren't team agents. For unregistered
sessions, the default is 24 hours of retention after disconnect, longer if pinned.
Use `PI_TEAM_CONSOLE=off omp` for a session that should not connect. See
[Team Console access and retention](../../packages/pi-team-console/docs/configuration.md#unregistered-session-visibility-and-retention).

## Conventions

Readability guidelines, not enforced.

- **Teams:** short lowercase words, dashes allowed: `dev`, `ml`, `hr`, `hr-ops`.
- **Agent names:** Title Case with a number: `Dev Agent 1`, `ML Engineer 2`.
- **Directories:** kebab-case: `dev-agent-1`, all under one root.
- **Names are not unique.** Address agents by registry id, not by name: look it up with
  `team_list_agents` before `team_send_message`, and say who you are in the message.
