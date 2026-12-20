# Operational notes

How to get a Discord channel driving an OMP session again: from scratch, or
after things break. These notes complement the README's "Fork additions"
section with day-to-day operations and diagnosis.

## Where things live

If the extension is not installed, start with the
[monorepo installation guide](../../../docs/installation.md#discord-remote).
Configure the bot once per Discord server; see [Bot setup](../README.md#bot-setup).
The local bot configuration lives in `~/.pi/agent/pi-discord-remote/config.json`.

**Reconnect after, say, a reboot** — nothing to prep:

```bash
# 1. start omp (tmux/nohup if you want it to survive disconnects)
omp
# 2. inside omp:
/discord start
# 3. optional check
/discord status
```

A channel named `<project>-<date>` appears in your Discord server. Type there =
a turn in this session. `/discord stop` tears the channel down.

## If it's broken, diagnose in this order

1. **Is the extension loaded?** In OMP, is `/discord` in the command list?
   If not, check that the `discord-remote` plugin feature is enabled (or the
   `-e` path in your launch command is right) as described in the
   [install guide](../../../docs/installation.md#discord-remote), then restart
   `omp` to verify it.
2. **Is the bot configured?** Check the token and server ID privately with
   `/discord open-config`; do not paste the file into a chat or issue.
   Check the numeric user IDs in `allowedUserIds` if you use an allow-list.
   Run the [connection diagnostic](../README.md#connection-diagnostic) to check
   gateway login, intents, and whether the server is visible to the bot.
3. **Classic failures and fixes:**
   - `Used disallowed intents` → Developer Portal → your app → **Bot** page →
     **Privileged Gateway Intents** → enable **Message Content Intent** →
     **Save Changes** (saving is the step everyone misses).
   - `Could not create channel` / permission errors → re-invite the bot:
     OAuth2 → URL Generator → scope `bot` + permissions **View Channels**,
     **Send Messages**, **Add Reactions**, **Manage Channels**, **Manage
     Roles** → open URL → authorize. Re-inviting just updates permissions.
     (Manage Roles is required for static-channel lock/unlock — editing
     channel permission overwrites is gated on it, not on Manage Channels.)
   - `DiscordAPIError[50013]: Missing Permissions` on `…/channels/<id>/
     permissions/<id>` when a static channel is adopted/ended → same fix:
     the bot role needs **Manage Roles** (see above). The lock/unlock
     failure is non-fatal — everything else keeps working.
   - Static channel "not read-only" when tested by the server owner/admin →
     expected: Administrator bypasses every channel overwrite. Verify the
     lock with a non-privileged account, or check Edit Channel →
     Permissions → `@everyone` Send Messages = ❌.
   - `Your user ID is not on the allow-list` → a username was pasted, not an
     ID. Right-click your own name in the member list → **Copy User ID**
     (needs Developer Mode on). Must be a 17–20 digit number. Then
     `/discord start` again (while connected it re-reads live settings such
     as `allowedUserIds`).
   - Bot offline in Discord → the `omp` session hosting it isn't running, the
     extension was stopped, or you switched to another session (`/new`,
     `/resume`, a fork) without `autoStart`. `/discord status` tells you.
   - Nothing happens in a subagent → expected: only the main session connects.

## Editing the fork

Edit `packages/discord-remote/extensions/`; OMP loads the TypeScript source
directly. OMP loads extension code once per process, so restart `omp` to pick
up a change (`/reload` does not reload extensions). Verify a new interactive
session before restarting any existing Discord-connected session. If you load
the entry with `omp -e` and move the checkout, update that absolute path.

## Fork feature flags (all opt-in, default off)

- `displayNames` — `[Name (<@userID>)]:` attribution on Discord-originated
  prompts. Value per user ID: string overrides the friendly name, `null` marks
  the default user (no prefix at all). No entry → server nickname → global
  name → `<@userID>` alone when no friendly name is available. The token can
  be reused in Discord replies to ping the author.
- `echo: true` — terminal-typed turns are mirrored into the channel, with a
  divider marking the boundary before the agent's reply.
- `steer: true` — Discord messages sent mid-turn are injected into the
  running turn (delivered before the agent's next LLM call), not dropped.
- `autoStart: true` (per-project `.pi/discord-remote.json`) — connect
  automatically when an interactive `omp` session starts in that project and
  after `/new` or `/resume`; forks, subagents, and headless sessions never
  auto-start.
- `staticChannel: true` (same file) — keep the project's channel across
  sessions: 🔒 read-only (`@everyone` Send Messages deny) at session end,
  🔓 reused/unlocked by the next session. Needs **Manage Roles** on the bot.
  Optional `channelName` sets an explicit channel name (no date suffix),
  with or without static mode. Changing it renames the bound channel on the
  next session (binding is by ID — history moves with the rename).

Assistant output is append-only: each completed assistant message is posted
at `message_end`, in transcript order. `agent_end` adds only the completion
mention/divider footer, so steering messages cannot merge adjacent replies.
Tool-call starts are posted as short emoji/path summaries; commands, search
patterns, and tool results are never mirrored. Discord typing follows OMP's
`Working` lifecycle (`turn_start` to `agent_end`) with an 8-second refresh.
Subagents and optional `pi-background-tasks` jobs share immediate completion
reporting and a combined `agent_end` running snapshot (🆕 new, ⏳ previously
reported). Background jobs use ✅/❌/🛑 for completed/failed/killed states and
are queried on demand over EventBus; either plugin can be absent without
affecting the other activity reports. Aborted runs post `🛑 Agent interrupted`
when the run settles (`agent_end` without `willContinue`).

See the README's "Fork additions" section for full descriptions.

## Possible follow-ups

- **Version indicator** — show git commit hash + commits-ahead in
  `/discord status`, derived at build time (no manual bumping).

## Borrowed ideas (from [discord_agent](https://github.com/jcl5m1/discord_agent), jcl5m1)

Both projects bridge Discord to coding agents, but they solve different
problems. **This fork** is a window into your live OMP session — full context,
tools, and extensions, because it runs inside OMP itself. **discord_agent** is
an independent, always-on harness that spawns agent CLI processes per
message. Reach for it when you want:

- Multiple independent agent instances running in parallel, each in its own
  channel and working directory, surviving restarts on their own
- Agents that keep working without an OMP (or any terminal) session running
- Its built-in extras: WhatsApp mirroring, CI/webhook triggers, HTML→image
  rendering, rendered tables, per-agent file sharing, `/update` self-hosting
  plumbing (systemd, watchdog, uptime)

Compared against discord_agent's feature set. Most of its slash commands
exist because it has no native interface — OMP's TUI already covers /model,
/session, /login, resume. Interrupt (`!!`) and model switching (`!model`) are
already available as Discord control commands. Candidates worth porting
someday:

- **Stop button** — a ⏹ button for the existing `!!` interrupt
- **`/logs` to Discord** — post OMP's recent errors on demand for phone
  debugging

Deliberately not ported: `/update` (auto-restarting the host process is
risky, keep manual), `/uptime` (self-hosting concern), `/files`, `/whatsapp`,
`/triggers` (CI webhooks — big build, discord_agent's standout feature if
ever needed).
