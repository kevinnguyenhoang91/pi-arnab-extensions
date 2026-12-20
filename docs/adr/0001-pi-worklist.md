# ADR 0001: pi-worklist — personal tasks in a shared store

**Status:** Accepted, 2026-12-18. Design only; not yet implemented.

## Context

Agents already use `TaskCreate`, `TaskList`, `TaskGet`, and `TaskUpdate` well.
The common question is “What work do I have left?” Returning completed work
and coordination metadata on every list call makes that question harder to
answer and consumes context. At the same time, a lead needs to delegate work,
find blockers across agents, and learn when a result is ready without polling.

Today the [Console task reader](../../packages/pi-team-console/src/bridge/tasks.ts)
reads selected per-session JSON files from `pi-tasks`. Local task numbers can
collide across sessions. A current snapshot also cannot tell us who held a task
last week or how long work spent blocked.

## Decision

Build **`pi-worklist`** as a standalone replacement, keeping the four familiar
tool names. Default to personal, open work. Store enough information for team
coordination and historical analysis without putting it in routine tool output.
Joining or leaving a team must not move tasks between databases.

### One store, one sequence

Use a local SQLite database at `~/.pi/agent/pi-worklist/worklist.db` by default.
`PI_WORKLIST_DIR` selects a different directory. Everyone using the same store
shares one increasing sequence of task IDs, independent of project, session,
team tags, and installed plugins. Never reuse an issued ID. Display `T#345`;
accept `345` or `T#345` as a task reference.

A solo session needs neither a team registration nor a running Console. Its
ordinary list is personal, not global. Any agent sharing the store can explicitly
read any task, including closed tasks, or request a cross-agent list. There are
no per-agent read ACLs. Assignment rules coordinate edits; they are not an
isolation boundary. This does not change which agents a human Console user can
see.

### Ownership survives changes in team registration

Use the host session ID internally. Resuming the same saved session retains that ID;
a new session or fork normally gets a new one. A team agent UUID identifies a
registration that can outlive a particular session. Do not invent a third
public or internal worklist ID for an agent.

Record the session ID and, when known, the team UUID for each role: creator,
assignee, and actor completing or cancelling the work. Keep a history of the
session-to-registration associations and distinguish the current binding from
past ones. The optional team integration resolves the **current session's**
registration; it must not infer identity from a name, alias, team tag, or PID.

| Change | Required behavior |
| --- | --- |
| A standalone session first registers | Bind it to the team UUID. Its personal work remains its own, including work created before registration. |
| The same registration resumes in a different session | Refresh its current binding. Its team-owned work follows it; future notifications go to the current assignee, not the old session. |
| The team plugin is unavailable | A session can still work on its own tasks through its stored association. Absence alone is not a transfer or a reason to erase history. |
| A session starts using an unrelated registration | Do not transfer the previous registration's team-owned tasks to the new one. Historical bindings are not permission to edit. |
| A new standalone session or fork has no matching registration | Start with its own list. Existing work is still discoverable by ID or an explicit global query. |

For example, if session S1 joins as A1 and A1 later moves to S4, S4 must see
A1's outstanding work. If S1 then registers as A2, A2 must not inherit that work.
The creation event must still identify the original actor. Resolve ownership by
the team UUID when associated, not by a match on **either** historical ID.
Refresh bindings idempotently and reconcile changes transactionally. A session
joining a team is not a user-run migration.

**Never expose session IDs through worklist tools**, including tool details,
errors, history, or cursors. Accept team UUIDs for explicit agent references.
Use `self` for the caller and a descriptive label for an unregistered peer.
Registered names and optional Console aliases are display information, not
routing keys. Without the team integration an agent can still take ownership of
an open task by its task ID using `assignee: "self"`.

### Four tools, small defaults

| Tool | Ordinary use | Additional capabilities |
| --- | --- | --- |
| `TaskCreate` | Require a subject; default to pending and self-assigned. Return `Created T#345.` | Optional description, one assignee, and `blockedBy` task IDs. |
| `TaskList` | List the caller's open tasks, one line each: ID, state, subject, and unresolved blocker IDs when relevant. | Filter and page results. Include assignee labels when comparing agents. |
| `TaskGet` | Inspect any task by ID, including completed or cancelled work. Return structured JSON. | Include description, attribution, timestamps, result, dependencies, unresolved blockers, and reverse links. `history: true` requests events. Omit absent fields. |
| `TaskUpdate` | Patch just the supplied fields by task ID. Return a short confirmation, not a task dump. | Edit text, reassign, change status, supply a result, or use `addBlockedBy` / `removeBlockedBy`. |

No preliminary `TaskGet` is required. Check ownership and apply a patch to the
latest record in one transaction. Return an actionable error if it can't be
applied. Creation and update responses can briefly confirm a delegation or
notification queued. Keep structured tool details separate from the concise
text shown to the model.

`TaskList` filters:

- `assignee` defaults to `"self"`; `createdBy` defaults to `"all"`. Both accept
  **only** `"self"`, `"all"`, or a nonempty list of team UUIDs. A single UUID
  still goes in a list. Creation and reassignment instead take a **single**
  destination: `"self"` or a team UUID.
- `status` defaults to `open`. Also support `pending`, `in_progress`, `blocked`,
  `completed`, `cancelled`, and `all`. `open` includes blocked work.
- `query` is a case-insensitive regular expression over subject and description,
  not a wildcard language. Offer bounded results via `limit` and `cursor`.
- Combine different filters with AND, and entries in one list with OR. For
  example, `{"assignee":"all","createdBy":"self","status":"completed"}`
  finds completed work the caller created, including work delegated to others.

### Lifecycle and writes

Persist `pending`, `in_progress`, `completed`, or `cancelled`. The last two are
closed. Remove closed tasks from **all standard views** immediately, including
`TaskList()`, the `/tasks` view and the Console's per-agent task panel. Keep the
records, relationships and events. No deletion command or automatic cleanup.
Reopen by setting an open status; preserve prior outcomes in history.

Only the current assignee edits the task. Anyone can assign a new task or
reassign an open task. Evaluate rights **before** applying the patch: a
non-owner can take ownership but cannot also edit or complete the task in that
same call. Anyone may also add or remove prerequisites of an open task, because
coordination needs one agent to say that its work comes first (see
[Dependencies and notifications](#dependencies-and-notifications)). That is the
only edit open to a non-owner besides reassignment, it is never combined with
reassignment or another field, and `blocks` is not an input: the edit always
goes on the waiting task. A stale update must not overwrite unrelated fields or
bypass an intervening reassignment.

To complete or cancel a delegated task, include a nonempty `result` describing
the outcome or reason. It is optional for personal work. Compare the creator
and assignee as logical owners, not just their current sessions. Include the
result in the creator's notification and in `TaskGet`, not in ordinary lists.

### Dependencies and notifications

`blocked` is derived, not a fifth stored status. An open task is blocked if any
prerequisite is not completed. It can be both in progress and blocked. Both
filters should find it. Keep resolved edges for inspection. Accept references
to existing tasks across assignees; reject self-dependencies and cycles, even
when agents add edges concurrently. The assignee may complete a blocked task.
Resolving a dependency does not start work automatically.

| Event | Who should hear about it? |
| --- | --- |
| Personal creation or ordinary edits | Nobody. |
| Create for another agent | New assignee. Include outstanding blockers, if any. |
| Reassign open work | New and previous assignees, excluding the actor. |
| Complete or cancel delegated work | Creator, with the result. |
| Last unresolved prerequisite completes | Current assignee of each newly ready open task. |
| Attach an already completed prerequisite | Current assignee immediately if all prerequisites are satisfied, unless they attached it. |
| Prerequisites added or removed on an open task (create or update) | The task's assignee, naming the actor and the change; and the assignee of each open prerequisite, saying work now waits on it or no longer does. Never the actor; one message per person, even if they are both. |
| A prerequisite is cancelled | Assignee of each affected open task. Cancellation does not satisfy the prerequisite or cascade cancellation. |
| A prerequisite reopens and blocks work again | Current assignee of each newly blocked open task. |

For example, if T#347 needs T#345 and T#346, finishing the first generates no
readiness notice. Finishing the second generates one. Repeating that update
must not notify again. If a prerequisite reopens and completes again, that is
a new readiness transition. Combine notices from one operation for the same
recipient where sensible.

Record notification intent in the same transaction as the change. Deliver
after commit, using the existing [durable inbox](../../packages/durable-inbox/README.md)
where available. Notifications identify task events, not messages requesting a
reply. A delivery retry must not repeat the task mutation. The task store remains
usable without a live recipient, team plugin or Console.

Document the transition rules next to the code that decides notifications, and
test the matrix there. Keep the user README short. Agent-facing assignment
tool descriptions must say that assigning work notifies the other agent and can
wake an idle session.

### History and reporting

Maintain a current task record for fast reads and an append-only event history.
Record creation, first start, status changes, assignments, dependency changes,
blocking and readiness transitions, completion, cancellation, and reopening.
Keep timestamps, the actor, and enough old/new values to reconstruct the state
and assignee at any time. Preserve known registered names for historical
attribution; aliases can change.

This supports two different questions: “How many tasks were pending, working,
or blocked at that point?” and “Who created or completed work during this
period?” Do not attribute past completions to today's assignee. A reopened
task can have multiple completion events but is still one task. Blocked counts
overlap pending and working counts; cancellations are not completions.
A dashboard is not required for the initial release.

## Alternatives and consequences

- **Separate personal and team stores** would require moving work when a plugin
  is toggled. A shared store makes the personal view a filter and gives every
  task an unambiguous number.
- **One JSON file per task** would be convenient to inspect by hand, but would
  require custom locking, indexing and recovery across IDs, dependencies,
  events and notifications. SQLite gives us transactions without a database
  service, at the cost of needing a reader for manual inspection.
- **Session-only ownership** loses continuity when a registration moves.
  **Team-only ownership** excludes standalone sessions. Recording both adds binding
  logic but supports both workflows.
- Keep goals, project hierarchies, role-based management, deletion and retention
  policy out of this decision. Implementers own schema details, SQLite runtime
  compatibility, delivery retries, and the optional Console bridge contract.

## Cutover from pi-tasks

Do not enable two providers of the same tool names at once. First test the new
plugin in isolation, including standalone use, concurrent writers, identity
changes, notification delivery, and the Console open-only view. Only when ready
to switch, inventory the old stores and decide whether an import is practical.

Prefer a one-off dry-run importer **outside the plugin**. Preserve IDs where
unambiguous, remap collisions and dependent references together, and verify
counts, ownership and outstanding work. Do not invent missing history. Coordinate
a brief pause in updates, retain the original files, switch providers, and
verify tool discovery and task visibility in existing sessions. If import is
impractical, agree on a clean start first and notify agents before and after the
switch so outstanding work can be carried forward deliberately.
