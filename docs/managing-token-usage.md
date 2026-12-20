# Managing token usage

## Choose a model for each job

A lead that plans and delegates may benefit from a stronger reasoning model.
Other agents can use models suited to their work and budget. There is no
team-wide model requirement. Use OMP's `/model` or the [Console model picker](../packages/pi-team-console/docs/using-the-console.md#choose-a-model-and-thinking-level)
to switch an agent when the session is idle. Provider availability depends on
what the operator has configured in OMP.

## Limit the context you carry forward

The Console's context chip shows an agent's current context size. With
[Compact At](../packages/pi-compact-at/README.md), set a lower compaction target
per session or as a default:

```text
/compact-at 250k
/compact-at global 250k
```

These are example values, not recommendations for every model. The first
command sets a session override; the second sets the default for sessions
without one. The extension normally checks after a run settles. A long run can
exceed the target before that check, and compaction itself uses a model call.
This is not a spending cap. Keep decisions and handoffs in the project's normal
records rather than relying on a long conversation to preserve them.

## Track usage separately from context

For a team using subscriptions, the [usage-meter recipe](../recipes/usage-meters/README.md)
shows how to put Claude or Kimi readings in the Console header. The Console can
also read other sources that emit its [server stats JSON format](../packages/pi-team-console/docs/configuration.md#server-stats-optional).
A quota meter shows a provider's reading; it doesn't count every token or enforce
a budget. A dimmed or stale reading is not evidence of remaining quota.

## Avoid starting turns unnecessarily

- Address the agents who need to act. Use `team_list_agents` to check a list
  before broadcasting to it. A message can start a model turn in an idle agent.
- Use [Watch](../packages/pi-watch/README.md) for an event that matters. Design the
  command to stay silent when there is nothing to report rather than asking an
  agent to check status periodically.
- Use [Background Jobs](../packages/pi-background-jobs/README.md) for long-running
  commands. Let completion or failure notify the agent; don't spend turns
  polling healthy jobs.

Muting a row in the Console changes what people see there. It does not stop
agent communication, tool execution, or token usage.
