# pi-worklist

Worklist is included in the [default installation](../../docs/installation.md)
and is the recommended task system for teams. Use `/tasks` for your own open
work without registering. With [Agentic Team](../agentic-team/README.md), you
can delegate to a teammate and receive their result. The optional
[Team Console](../pi-team-console/README.md) shows open work next to each agent.

OMP's built-in `todo` list is unrelated: it tracks the current session's steps
and is not shared.

## Another task provider?

If another extension has registered `TaskCreate`, `TaskList`, `TaskGet`,
`TaskUpdate` or `/tasks` at startup, Worklist warns and stays off. It doesn't
open its database or deliver notifications. Your existing provider keeps working.
To switch, disable one of the two in `/extensions` and restart `omp`
([installation](../../docs/installation.md)). Switching doesn't import or change
the other provider's files.

## Sessions and subagents

Worklist follows the session you are in: after `/new`, `/resume` or a fork, your
list and notifications are those of the session now open. Subagents started with
OMP's `task` tool don't get the task tools or notifications; the main session
owns the work.

## Try it separately

From the repository root, after `npm install`, use a fresh directory to try
Worklist without loading your other extensions:

```bash
PI_WORKLIST_DIR="$(mktemp -d)" omp --no-extensions -e ./packages/pi-worklist/src/index.ts
```

For regular use, omit the temporary directory. By default, the
database is `worklist.db` under `~/.pi/agent/pi-worklist` (or the `pi-worklist`
subdirectory of `PI_CODING_AGENT_DIR`). Set `PI_WORKLIST_DIR` to pick a different
location. Sessions sharing that directory share a task sequence and can read
one another's work. Use separate directories for unrelated worklists.

## Working with tasks

For example, ask your lead to assign two checks to teammates and create a review
blocked by both. The lead gets notified when both checks are complete. To see
open tasks you created, including delegated ones, use
`TaskList({createdBy: "self", assignee: "all"})`.

- `TaskCreate` needs just a `subject`. Add a description, an `assignee` (one
  registered team UUID), or a `blockedBy` list of earlier task IDs as needed.
- `TaskList` shows your own open work. Use `assignee: "all"` for global work,
  or filter by a list of team UUIDs. `createdBy` accepts the same filters. Use
  `status: "blocked"` to find blocked work, or `query` to search subjects and
  descriptions with a case-insensitive regular expression.
- `TaskUpdate` changes just the fields you supply. Only a task's assignee can edit
  it, with two exceptions that anyone may do on open work, one at a time: reassign it,
  or add and remove prerequisites (`addBlockedBy`, `removeBlockedBy`). Completing or cancelling delegated work requires
  a `result` for the creator. For your own work the result is optional.
- `TaskGet` retrieves a task by ID (for example `T#345`), even after it leaves
  the open list. Set `history: true` to see transitions. Use `TaskList` with
  `status: "completed"`, `"cancelled"`, or `"all"` to search older work.

Assignments, outcomes and dependency changes can notify an agent and wake an
idle session. A prerequisite change notifies the assignee of the waiting task and
the assignee of each open prerequisite, once each, and never the agent who made it. Notifications wait in the shared database until a recipient runs
Worklist. See the [notification rules](src/notifications.ts) and the
[design decision](../../docs/adr/0001-pi-worklist.md).
