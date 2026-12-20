# Working alongside OMP's built-in features

The extensions here add team coordination to [OMP](https://omp.sh/); they do not
replace what OMP already ships. Long-lived teammates, temporary helpers, and
work tracking are separate: `team_send_message` talks to a registered teammate,
not to a subagent or a to-do list.

| OMP feature | When to use it | What the Team Console shows |
| --- | --- | --- |
| Subagents (`task` tool) | An agent needs a short-lived helper for a review, research, or a bounded task. | Running helpers, from the `task` call's progress and the session's background task jobs, with elapsed time, tokens so far and the model OMP resolved. Subagent sessions do not appear as separate Console agents, and they never join the team or receive team messages. |
| `todo` list | Track the steps of the current session. | Nothing: it belongs to the session. |

[Worklist](../packages/pi-worklist/README.md) is included by default and is the
recommended task tracker for teams. It supports personal lists, delegation and
cross-agent dependencies, and it outlives the session. Team Console shows only
the agent's open Worklist tasks. To turn it off, see
[choosing which extensions load](installation.md#choose-which-extensions-load).

Pi companion plugins such as `pi-subagents` and `pi-tasks` are not needed and
are not read by the Console. Other OMP extensions, such as tools of your own,
work alongside these even without a dedicated Console display. Test
permission, provider or other workflow extensions separately rather than
assuming a custom UI is supported in web chat. For the status details, see
[Read agent status](../packages/pi-team-console/docs/using-the-console.md#read-agent-status).

## Answering terminal prompts

When OMP waits on a tool approval or a plan review, the Console shows
**Waiting for input**. It does not render the prompt or its choices in chat.
Answer in the local OMP TUI, or use **Terminal → Take keyboard** on an eligible
connected tmux session. Terminal access requires `chat` access and exposes the
**unredacted** current pane; do not grant it to someone who should only read
chat. RPC, non-tmux, and offline sessions do not have this terminal view. See
[Use the session terminal](../packages/pi-team-console/docs/using-the-console.md#use-the-pi-terminal)
for requirements. Dialogs an extension opens on its own are not reported by OMP
and do not show the waiting indicator.
