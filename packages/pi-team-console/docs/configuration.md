# Configure Team Console

[Team Console](../README.md) · [Using the Console](using-the-console.md) · [Deployment](deployment.md)

- [Config file and reloads](#config-file-and-reloads)
- [Sidebar groups](#optional-group-agents-in-the-sidebar)
- [Access and retention](#access-who-may-see-and-talk-to-which-agent)
- [Model allowlists](#limit-model-switches-per-user)
- [Session launch settings](#session-launch-settings)
- [Tool and notification detail](#tool-call-details)
- [Server stats and quota meters](#server-stats-optional)
- [Web Push settings](#web-push-settings-and-storage)

## Config file and reloads

`~/.pi/agent/pi-team-console/config.json` (override the directory with
`PI_TEAM_CONSOLE_DIR`) is hand-edited and never written by the UI. Use the
[Console CLI](../README.md#1-start-the-hub) to manage passwords, not plaintext
entries in this file:

```json
{
  "server": { "name": "Pi Team", "host": "127.0.0.1", "port": 8787, "secure": false },
  "users": { "operator": { "displayName": "Maintainer", "passwordHash": "scrypt$…" } },
  "history": { "maxMessagesPerAgent": 2000 }
}
```

`maxMessagesPerAgent` is a budget in message equivalents: a chat message counts 1
and a tool-call chip counts 0.1, so tool-heavy runs do not push the discussion
out of the history. The oldest messages are dropped once the total passes 1.25
times the budget.

- `server.name`: what this console calls itself (default `Pi Team`, 1 to 40 characters).
  It is the page title, the logo (the last word takes the accent colour), the name of the
  installed app, and the start of every notification title ("Pi Team · Review needed"), so
  with several consoles you can tell them apart. The home-screen label is the name cut to
  12 characters. A `SIGHUP` applies a new name to pages and the manifest; an app that is
  already installed keeps its old home-screen label until you remove it and add it again.
- `server.host`/`port`: where the browser UI listens. The default is loopback;
  reach it over an SSH forward, or put an HTTPS front end (Tailscale serve,
  Cloudflare, a reverse proxy) in front.
- `server.basePath`: the one browser mount. Omit it (or use `/`) to serve at the
  root. For a mount such as `/agents`, the console serves only `/agents/` and
  its children, and redirects the slashless URL to `/agents/`.
- `server.secure`: set `true` when the UI is reached over HTTPS so cookies are
  marked `Secure`. The server reads no forwarded headers. It warns when bound
  to a non-loopback address with `secure: false`.
- Reload without restarting: send the hub `SIGHUP` (`systemctl --user reload
  pi-team-console` if installed as a service). Changes to users, `access`,
  `history`, `server.name`, `sessionControls`, `layoutEditors`, `serverStats`, `push`,
  `toolDetails` and `messageDetails` take effect. A removed user or one with a
  new password is signed out everywhere. Changes to `server.host`, `port`,
  `basePath` or `secure` need a restart and are reported. An invalid config is
  rejected and the previous one stays in force. For public access and Google
  sign-in, see the [deployment guide](deployment.md).

The hub keeps UI-managed state (pins, aliases, read positions, marks, history,
images, sessions) under `state/` in the same directory, mode 0700/0600.

## Optional: group agents in the sidebar

Use the [browser layout editor](#edit-the-shared-layout-in-the-browser) or create
`team-layout.json` next to `config.json` in the Console config directory.
This is a **display layout**, not a reporting structure: it does not change
team tags, permissions, or any `team-*` tool. Without the file (or with an
empty `groups` list), the sidebar stays flat.

```json
{
  "groups": [
    {
      "id": "operations",
      "label": "Operations",
      "lead": "10000000-0000-4000-8000-000000000001",
      "members": ["10000000-0000-4000-8000-000000000002"]
    },
    {
      "id": "development",
      "label": "Development",
      "includeTeam": "dev"
    }
  ]
}
```

Use agent registry UUIDs (the `id` from `team_list_agents`), not display names
or Pi session IDs. Group `id`s are stable keys for the open/closed preference;
changing a label doesn't reset it. The optional `lead` is included automatically
and shown first when present. `members` and `lead` override **every** tag rule,
so don't list an agent explicitly in more than one group. Otherwise, the first
`includeTeam` match in file order wins. Each agent has one home, but all of its
tags still work in the team filter. Unmatched registered agents go under **Other
agents**; Scratch and unregistered sessions remain under **Other sessions**.

An unpinned lead's card stays visible even when their group's other members are
collapsed. Pins move the full row to **Pinned**; a pinned lead has a shortcut in
the group if other members match the current filters. Muted agents stay under
**Muted**, even if pinned, and a muted lead has no card or shortcut in the group. Hidden agents
contribute no rows, names, counts or badges. Use group labels that are suitable
for anyone who can see a member. Groups with no visible cards are hidden. Group
expansion is remembered in this browser for each Console user; search and
filters reveal matches without changing that preference.

Send the hub `SIGHUP` (for a systemd installation, `systemctl --user reload
pi-team-console`) to apply the file independently of `config.json`. An invalid
edit keeps the last good layout; removing the file returns to the flat sidebar.
Running agents need no restart.

### Edit the shared layout in the browser

To enable the editor, add trusted Console user IDs to `config.json` and reload
hub configuration:

```json
{
  "layoutEditors": ["operator"]
}
```

Omitting this setting or using `[]` disables browser editing. The editor requires
visibility of all registered agents and also refuses a layout containing UUIDs
outside the current roster. It never grants access to agents. If an obsolete
UUID prevents editing, update the file on the hub first. To edit from the
browser, use a regular file owned by the hub account, not a symlink.

[Save in the editor](using-the-console.md#edit-the-sidebar-layout) applies the
change live and replaces `team-layout.json` atomically, keeping the existing
permissions and owning group. If the file or the roster changed after you opened
the editor, reopen it before saving. Avoid making manual edits at the same time
as browser edits.

## Access: who may see and talk to which agent

By default every user may read and chat with every team agent. The optional
`access` section limits that per user. Three levels:

- `none`: the agent does not exist for that user: not in the sidebar, the board,
  "Needs you", the unread counts or push notifications, and its history and images
  are refused.
- `view`: read the chat, the board and the status chips; bookmark, pin, mute and
  dismiss reviews for themselves. No sending, `/stop` or other commands, replying
  to a card, highlighting or renaming (those change what everyone sees). No
  terminal access.
- `chat`: everything above, plus sending prompts and commands, replying to cards,
  highlighting and renaming. For eligible sessions, this also grants access to
  [view and control the unredacted Pi terminal](using-the-console.md#use-the-pi-terminal).

```json
{
  "users": {
    "alex":  { "displayName": "Alex",  "passwordHash": "scrypt$…" },
    "sam":   { "displayName": "Sam",   "passwordHash": "scrypt$…" },
    "priya": { "displayName": "Priya", "passwordHash": "scrypt$…" }
  },

  "access": {
    "default": { "agents": "chat", "ephemeral": "none" },
    "users": {
      "sam": {
        "agents": "view",
        "teams": { "ml": "chat" },
        "agent": { "11111111-1111-4111-8111-111111111111": "none" }
      },
      "priya": {
        "agents": "none",
        "teams": { "dev": "chat", "ops": "view" }
      },
      "alex": { "ephemeral": "chat" }
    }
  }
}
```

Here Alex has the defaults: chat with every team agent. Sam may only view team
agents, may chat with team `ml`, and cannot see one particular agent at all.
Priya sees only teams `dev` (chat) and `ops` (view). `access.default` explicitly
sets the built-in defaults for a multi-user Console.

The most specific grant wins: the agent's own id, then its teams (several
matching teams give the highest level, so one more team never removes access),
then the user's grant for the class (`agents`: agents in the team registry),
then `access.default`, then the built-in default. Keys in `agent` are persistent
registry UUIDs (`agent_id` from `team_list_agents`), not Pi session IDs. Keys in
`teams` are lowercase team names. For
unregistered sessions, the `ephemeral` class defaults to `chat` on a single-user
console and `none` on a multi-user console. Grant it to individual users via
`access.users.<id>.ephemeral`, or set `access.default.ephemeral`.

### Unregistered session visibility and retention

The hub records conversations from eligible unregistered sessions, even when
no web user has access. Start Pi with `PI_TEAM_CONSOLE=off` to keep that process
out of the console and its history entirely.

After disconnect, an unregistered session remains visible for **30 seconds**.
An open review keeps it visible to the recipient for up to **24 hours**. A pin
keeps the offline row visible to the user who pinned it and preserves the
session's history beyond 24 hours while any pin remains. Neither a review nor a
pin grants access. Once retention expires with no pins, the hub deletes the
history, images and related state. These rules don't affect Pi's own transcripts.

If the session later runs `team_register`, its team access rules apply to its
entire retained history, including earlier messages, images, and cards.
Conversely, when a registration is archived with `team_delete_member`, a
still-running session with an eligible TUI or RPC bridge moves back to **Other
sessions**. Ephemeral access and retention then apply to the same history.
Archiving does not stop Pi, and it does not by itself create an offline session.

In either direction, people may gain or lose access to earlier activity. A pin
preserves history but cannot grant access. Registering after expiry deletion
has started does not recover expired history.

Override these defaults with `"ephemeral": { "enabled": true, "graceSeconds": 30,
"retentionHours": 24 }` inside `access`. Set `enabled` to `false` to stop admitting,
showing or recording unregistered sessions; regular team agents are unaffected.
`graceSeconds` accepts 0–3600, and `retentionHours` accepts 1–720.

### Applying access changes

Mistakes never grant by accident: an unknown key, user, level or malformed id
rejects the whole config on reload, and the previous one stays in force. The user
id `all` is reserved (cards use it for everyone). A change applies at once on
reload, including to someone who has the agent open: they stop receiving it.

Agents are told what they cannot do: a review or highlight addressed to someone
who cannot see the agent is refused with the names of those who can, and
`web_list_users` lists only the users who can see the asking agent. A person who
may only view an agent still gets pushes for cards addressed to them. The
`/api/image/<id>` route follows the same rule (images saved before access control
had no owner and stay fetchable by their unguessable id).

### Limit model switches per user

Optionally set `access.users.<id>.modelSwitch` in the hub's `config.json`.
It applies to model targets in Team Console for that signed-in user, across
agents they already have `chat` access to. Omit it to allow any model the
agent makes available. An empty list (`[]`) disallows all model switches
through the console's picker and chat commands without removing chat access.

```json
{
  "access": {
    "users": {
      "reviewer": {
        "modelSwitch": ["openai/gpt-5-mini", "anthropic/claude-haiku-*"]
      }
    }
  }
}
```

Use case-sensitive `provider/model` references. A single trailing `*` matches
any suffix within that provider (`anthropic/*` allows the whole provider).
Regex is not supported. The picker and `/model list` show only allowed options;
`/model <name>` resolves the query as usual, then checks the exact target. The
current model remains visible and is not changed automatically. An older bridge
that already supports the picker can still switch through the picker, but
restricted `/model` commands with arguments are refused until the bridge is
updated and reloaded.

The hub can apply changes to this config through [config reload](#applying-access-changes).
Requests already sent to Pi may finish. This is not a spending cap or a Pi-wide
policy: ordinary chat, `/thinking`, terminal control, Discord, and model changes
made by Pi itself are unchanged. For a hard usage restriction, also constrain
model availability or credentials at the session or provider level.

## Session launch settings

Only users with ephemeral `chat` access can start and close sessions. Profiles
run as the hub’s OS account, not in a sandbox. See [Starting and closing sessions](using-the-console.md#start-and-close-unregistered-sessions)
for what the controls do, and [Deployment](deployment.md#launch-requirements-and-troubleshooting)
for the host requirements.

By default, **+ (New session) → Scratch → Start** creates a private workspace under
`~/pi-scratch/<session-id>/`. To change the root for future workspaces,
add this to `config.json` and reload the hub:

```json
{
  "sessionControls": {
    "scratchRoot": "/srv/pi-scratch"
  }
}
```

The hub creates the root if its account has permission to do so. For a path
like `/srv/pi-scratch`, the host operator may need to create it first. The root
must be an owner-only directory owned by the hub account, with trusted parent
directories. Changes affect new sessions only; existing workspaces are not moved.

Other optional `sessionControls` settings:

- `enabled: false` turns off both controls. `users: ["operator"]` further
  restricts them to named console users who also have ephemeral `chat` access.
- `profiles` replaces Scratch with fixed `{ "id", "label", "cwd" }` entries.
  `profiles: []` permits close but not start. The browser cannot pass a command,
  path, or `omp` arguments. Custom directories must not need interactive
  confirmation at startup.
- `piPath` (name kept for existing configs) sets the absolute path of the `omp`
  executable; otherwise the hub searches its absolute `PATH` entries,
  `~/.bun/bin/omp` and `~/.local/bin/omp`. A session starts as
  `omp --session-id <id> -e <bridge>` in tmux. `tmuxPath` defaults to
  `/usr/bin/tmux`, and `maxSessions` defaults to `4`.

The bulk **Reload agents when idle** action and its `reloadOperators` setting
are gone: OMP cannot reload extension code in a running session. An existing
`reloadOperators` entry is ignored. Restart an agent's `omp` process to update
its bridge.

## Tool call details

Tapping a tool chip in the chat opens a panel with the tool, when it started,
how it ended (running, finished with the time taken, failed, or "ended without
reporting a result" if the agent stopped first) and the exact command (for
`bash`) or arguments. Tool *outputs* are never sent. File contents, message
text and any long value are reduced to their size (`content: (1204 chars)`),
the rest is shortened to 1 KB, and common secret shapes (passwords, tokens,
API keys, `Authorization` headers, credentials in URLs) are replaced by `***`.
Team messages (`team_send_message`, `team_reply`, `team_broadcast`) are the
exception: their text is shown (cut to 700 characters), and the chip reads
`📨 → <agent name>`, with the recipient's id replaced by the agent's name in
the panel (ids the registry does not know stay as they are). A reply learns
its recipient from the tool result when it finishes, so its chip starts as
`📨 ↩ reply` and becomes `📨 → <agent name>`; a broadcast chip lists its teams and the names of the agents it went to
(`📨 → dev, ml, Build Agent`, or `📨 → everyone` for `all: true`). That scrubbing is best effort, not a guarantee. To stop commands being shown
at all, set `"toolDetails": false`; chips then still show their state. Chips
recorded before this existed stay plain.

## Notification text

Team messages and job or watch notifications appear in the chat as one-line
notes (`🔔 team-message · Build Agent`). Clicking a note opens its full text
underneath (one open at a time, like tool chips). The text is cut to 4 KB and
common secret shapes are replaced by `***`, as for tool commands (best effort).
Set `"messageDetails": false` to keep notes as one line only. Notes recorded
before this existed, and notes with no text, stay plain.

## Server stats (optional)

A few numbers about the machine or your accounts (quota left, GPU, CPU, memory)
can sit in the header for everyone who signs in. Nothing is shown until you
configure `serverStats` in `config.json`:

```json
"serverStats": {
  "sources": [
    { "id": "claude", "label": "Claude", "pin": true, "everySeconds": 600,
      "command": ["/home/me/bin/usage-meters", "claude"] },
    { "id": "gpu", "label": "GPU", "builtin": "gpu" },
    { "id": "cpu", "label": "CPU", "builtin": "cpu" },
    { "id": "mem", "label": "Memory", "builtin": "memory" }
  ]
}
```

- A source is either a `builtin` (`cpu`, `memory`, `gpu` via `nvidia-smi`) or a
  `command`: an absolute program path followed by its arguments. It is run
  without a shell, with a minimal environment, a `timeoutSeconds` (default 30)
  and a 64 KB output cap.
- Sources run on their own `everySeconds` (builtins 15, commands 300; minimum 5)
  only while at least one browser is connected, and the readings are shared by
  all viewers. Opening the panel or pressing Refresh reads everything again, at
  most once every 10 seconds.
- A command prints JSON on stdout:

  ```json
  {"meters": [{"id": "7d", "label": "Claude 7d", "value": 93.2, "unit": "%",
               "max": 100, "projected": 98.5, "resetsAt": "2026-12-05T01:00:00Z",
               "warnAt": 80, "critAt": 95, "primary": true}],
   "note": "free text, one line"}
  ```

  `value` is the only number that must be there besides `id`. `max` (100 for `%`)
  draws the bar; `projected` adds a tick where the value is heading. At or above
  `warnAt` / `critAt` the chip border turns amber / red. `primary` picks the
  meter a pinned chip shows (else the first).
- **Pinned** sources (`"pin": true`) show as a chip in the header; everything is
  in the panel that opens when you click the chips. On a phone only the pinned
  source (first in your configured order) shows; the level never reorders anything, it only colours the border. A source whose last run failed keeps its last
  good numbers, dimmed and marked stale with a short reason (the details go to the hub log).
- Limits that keep the header readable: at most 12 sources, 3 pinned, 4 meters
  per source, 16-character source labels. A config over the limits is rejected.
- `SIGHUP` applies changed `serverStats` without a restart. The hub never
  hard-codes a provider: anything you can turn into the JSON above works.

## Web Push settings and storage

See [Install as an app, and notifications](using-the-console.md#install-as-an-app-and-notifications)
for device setup and per-user switches.

- Notifications are silent by default. Set `"push": { "silent": false }` to
  request sound and vibration. Where a browser ignores the silent flag, its
  system notification settings apply.
- The hub sends standard Web Push (VAPID) through your browser vendor's push service
  (Mozilla for Firefox, Google for Chrome, Apple for Safari). It only posts to those
  services: a subscription pointing anywhere else is refused.
- `state/push.json` (owner-only) holds the hub's push key pair, each person's
  subscriptions and their four switches. Keep the key pair: deleting it makes every device subscribe again.
- `push.subject` in `config.json` identifies this server to the push services (sent
  with every push). It defaults to a placeholder; set a real contact if a service
  complains: `"push": { "subject": "mailto:ops@your-team.example" }`.
- Every push logs one line (accepted, with the service's HTTP status); a push that a
  service reports as gone removes that subscription; other failures are logged by status code only and never delay or fail the review request itself.
- The service worker (`/sw.js`) only shows notifications and focuses the console when
  tapped. It caches nothing and does not touch your requests.
