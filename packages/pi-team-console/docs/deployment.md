# Deploy Team Console

[Team Console](../README.md) · [Using the Console](using-the-console.md) · [Configuration](configuration.md)

Start with the [Console quick start](../README.md#setup) from a checkout with
workspace dependencies installed. See [suite installation](../../../docs/installation.md)
if you still need to install Pi extensions. The hub and its bridges share a
host and OS account; only the browser endpoint should be reachable remotely.

## On this page

- [Run the hub as a service](#running-the-hub-as-a-service)
- [Use HTTPS and a reverse proxy](#serve-below-a-path-with-tailscale)
- [Enable Google sign-in](#optional-google-sign-in-for-approved-users)
- [Security model](#security-model)
- [Troubleshoot the bridge](#troubleshoot-the-bridge)
- [Troubleshoot session launches](#launch-requirements-and-troubleshooting)
- [Migrate from `pi-web-ui`](#renamed-from-pi-web-ui)

## Running the hub as a service

On Linux with systemd, create `~/.config/systemd/user/pi-team-console.service`.
Substitute the absolute paths to Node.js 22.19 or newer and your checkout. If you
use a custom config directory, also set `Environment=PI_TEAM_CONSOLE_DIR=/absolute/path/to/config-dir`
in `[Service]`.

```ini
[Unit]
Description=Pi Team Console hub

[Service]
ExecStart=/absolute/path/to/node --experimental-strip-types --disable-warning=ExperimentalWarning /absolute/path/to/pi-arnab-extensions/packages/pi-team-console/src/cli.ts serve
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure

[Install]
WantedBy=default.target
```

Stop any foreground `serve` instance before starting the service, so both hubs
don't try to use the same port and socket. Then run:

```bash
systemctl --user daemon-reload
systemctl --user enable --now pi-team-console.service
```

Once the unit is installed, use `systemctl --user status pi-team-console.service`
to check it and `systemctl --user restart pi-team-console.service` to restart it.
For startup before login, also enable lingering with `loginctl enable-linger "$USER"`
(this may require administrator approval). The unit starts only the hub, not Pi
agents or a public tunnel. Agents with the bridge reconnect when the hub returns.

### macOS LaunchAgent

Save this as `~/Library/LaunchAgents/com.example.pi-team-console.plist`. Replace
both checkout paths, the path to Node.js 22.19 or newer, and `/Users/you` in both
log paths with your actual absolute paths. In the plist, use literal paths,
not `~` or `$HOME`. If you change the label, update the filename and commands
below to match. A LaunchAgent runs while you are logged in, not before login.
Keep `PATH` usable for the sessions the hub launches.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.example.pi-team-console</string>
  <key>ProgramArguments</key>
  <array>
    <string>/absolute/path/to/node</string>
    <string>--experimental-strip-types</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>/absolute/path/to/pi-arnab-extensions/packages/pi-team-console/src/cli.ts</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key><string>/absolute/path/to/pi-arnab-extensions</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>/Users/you/Library/Logs/pi-team-console/hub.log</string>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/pi-team-console/hub.err.log</string>
</dict>
</plist>
```

Stop any foreground hub before loading the service so they do not compete for
its port and socket. Create the directory referenced by both log paths, check
the plist, and load the agent:

```bash
mkdir -p -m 700 "$HOME/Library/Logs/pi-team-console"
plutil -lint "$HOME/Library/LaunchAgents/com.example.pi-team-console.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.example.pi-team-console.plist"
```

Use `launchctl print "gui/$(id -u)/com.example.pi-team-console"` to check it and
`launchctl kickstart -k "gui/$(id -u)/com.example.pi-team-console"` to restart it.
For [settings that support reload](configuration.md#config-file-and-reloads),
run `launchctl kill SIGHUP "gui/$(id -u)/com.example.pi-team-console"` so only this
hub receives the signal. Changes to host, port, base path, or secure mode need
a restart. To unload it, use
`launchctl bootout "gui/$(id -u)/com.example.pi-team-console"`; to prevent it
from loading at the next login, also remove the plist.

For browser session controls, use `command -v tmux` to find your installed tmux
and set `sessionControls.tmuxPath` to its absolute path. If the hub cannot find
Pi on its `PATH` or in `~/.local/bin/pi`, set `sessionControls.piPath` to an
absolute Pi executable. Use profile directories trusted by Pi to avoid startup
prompts that the browser chat cannot answer.

## Serve below a path with Tailscale

Keep the hub on loopback behind a trusted HTTPS proxy and set `server.secure`
to `true`. For `/agents/` with Tailscale Serve, merge these settings into the
hub config and restart the hub (bridges reconnect; agents need no restart):

```json
{
  "server": { "host": "127.0.0.1", "port": 8787, "secure": true, "basePath": "/agents" }
}
```

On the hub machine, use the same prefix on both sides of the
[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) route:

```sh
tailscale serve --bg --set-path=/agents http://127.0.0.1:8787/agents
```

Serve strips its mount path before proxying; the `/agents` in the target adds
it back for the hub. Use the resulting HTTPS `/agents/` URL. A different reverse
proxy should likewise pass the configured prefix to the hub, keep the browser
`Host` header, and forward WebSocket upgrades. No forwarded-prefix header is
needed. The hub won't also serve at `/` in this configuration.

After moving an existing console, sign in at the new path and update your
bookmarks. Reinstall any old home-screen shortcut and re-enable notifications
from the new path: its worker and push subscription are scoped to that mount.
Chat history and user preferences stay in place.

## Optional: Google sign-in for approved users

Password sign-in works without Google. The Console can also sign in users you
explicitly approve with a Google account; this is not public registration or a
configuration for arbitrary OAuth providers.

1. In your Google Cloud project, open [Google Auth Platform → Clients](https://console.cloud.google.com/auth/clients).
   Click **+ Create Client**, select **Web application**, and give the client
   a name, such as `Example Agents Console`. Configure the Google consent
   screen and audience as appropriate for the project. If the app is in
   testing, add the approved accounts as test users in Google as well.
2. Under **Authorized redirect URIs**, add exactly
   `<server.publicUrl origin><basePath>/auth/callback/google`, with no trailing
   slash. Omit `<basePath>` for a root mount. For example, for the fictional
   origin `https://console.example.invalid` and mount `/agents`, register
   `https://console.example.invalid/agents/auth/callback/google`. Save the
   client and download its Web application credential JSON.
3. Set `server.publicUrl` to the browser-facing origin (scheme, host, and port
   if needed), not the mount path or the hub's internal listen address. An
   optional trailing `/` is normalized away. Use HTTPS with `server.secure`
   set to `true`; use HTTP on localhost only for isolated development.
4. Set `oauth.providers.google.clientCredentialsFile` to the absolute path of
   the downloaded JSON. Use a regular file owned by the account running the
   hub (mode `0600`, not a symlink). The Console reads `web.client_id` and
   `web.client_secret`; it does not use the download's callback URLs or
   endpoints. Do not paste the JSON into `config.json` or commit it to source
   control. A separate service that uses the same Web client should have its
   own protected credential copy and its own exact redirect URI registered.
5. Add the authorized addresses to `users.<id>.emails` and restart the hub.
   Use only verified Gmail or Google Workspace addresses for which Google is
   authoritative. A user can have `emails` only, `passwordHash` only, or both.
   Keep a working password sign-in for an administrator as a fallback.

Illustrative config fragment (all values are fictional):

```json
{
  "server": { "publicUrl": "https://console.example.invalid", "basePath": "/agents", "secure": true },
  "oauth": {
    "providers": {
      "google": {
        "clientCredentialsFile": "/path/to/console-secrets/google-web-client.json"
      }
    }
  },
  "users": {
    "example-member": { "displayName": "Example Member", "emails": ["member@example.invalid"] },
    "example-admin": { "displayName": "Example Admin", "passwordHash": "scrypt$…" }
  }
}
```

Replace the placeholder address with an eligible approved account and use a
real password hash generated by the Console's `init` or `add-user` command
for the fallback administrator. Google sign-in never creates a Console user.
After the first authorized sign-in, the Console pins Google's issuer and
subject (the stable account ID) to the approved address. Subsequent sign-ins
still require an approved email. Removing an email from a user's allowlist
signs that user out and revokes Web Push subscriptions created through the
revoked Google sign-in. They can still sign in with a configured password, even
if Google is unreachable or the credential file is unavailable. Keep
`state/oauth-bindings.json` with the Console's private state when backing up or migrating: deleting it would allow
a different Google account to enroll for a previously pinned address. If an
address is reassigned, use a different approved address or password instead
of deleting the bindings.

**Migrating from split credentials:** The old `clientId` and
`clientSecretFile` settings are no longer accepted. Stage an owner-only Web
client JSON and a copy of the new config with both old settings replaced by
`clientCredentialsFile`. Switch to the new code and config together when
restarting the hub; keep the old config and credential file for rollback to
the old code. Do not delete or recreate `state/oauth-bindings.json`.

For a credential rotation, register every consumer's exact callback on the
new Web client and verify a complete sign-in on each service before revoking
the old credentials. The same client ID, callback, and email allowlist keep
existing Console Google sessions valid; a new client ID requires those users
to sign in again. Password sessions are not tied to the Google client.

## Security model

- Agents connect to the hub only over a Unix socket (`state/agent.sock`,
  mode 0600). The network listener serves only the web app, the login API, the
  image route, and the browser WebSocket.
- Login uses per-user passwords or [optional Google sign-in](#optional-google-sign-in-for-approved-users)
  for approved users. Both issue `HttpOnly` `SameSite=Strict` session cookies
  (30 days). Passwords are hashed with scrypt and have a per-username throttle:
  after a failed attempt that user must wait 3 seconds (attempts during the wait
  do not extend it), which caps guessing at one try per 3 seconds per account
  without a long lockout. Keep passwords long and random; the throttle cannot
  be bypassed by changing IP. The WebSocket and Google sign-in start require
  a same-origin `Origin` header; password login rejects cross-origin POSTs.
- All markdown (with KaTeX) is sanitized in the browser with DOMPurify under a
  strict Content-Security-Policy (`script-src 'self'`).
- Images enter only through the `web_send_image` tool, are accepted only when
  the file's bytes are PNG, JPEG, GIF or WebP (no SVG), are capped at 8 MiB,
  and are served only to signed-in users with a sandboxing CSP.
- Every signed-in user can chat with every team agent unless `access` says
  otherwise (see [Access](configuration.md#access-who-may-see-and-talk-to-which-agent)): it can hide
  agents from a user or make them read-only. Users are not isolated beyond that:
  server stats are shown to everyone, and anyone with `chat` on an agent can ask
  it to run anything.

## Troubleshoot the bridge

Run `/web status` in OMP. An unknown `/web` command means the bridge isn't loaded:
check `omp plugin features pi-arnab-extensions` lists `team-console` as enabled,
then restart `omp`.
If it reports that it's waiting for the hub, check that both run on the same
machine under the same OS user and use the same `PI_TEAM_CONSOLE_DIR` override,
if any. If a registered agent is missing or appears under **Other sessions**,
check that the hub and the agents use the same team registry (`PI_TEAM_DIR`, or
`~/.pi/agentic-team/` by default), and that the registration belongs to the
current session.

If the bridge is connected but **Other sessions** is missing, check the search
and sidebar filters. The section is shown only when there are matching visible
unregistered sessions. Check [ephemeral access](configuration.md#access-who-may-see-and-talk-to-which-agent)
for the signed-in user, especially after adding a second login.

Subagents (OMP's `task` tool) and print/JSON runs don't connect. Use
`PI_TEAM_CONSOLE=off` to opt a process out of both the bridge and Console history.
`/web stop` disconnects until the next session start or switch; `/web start`
reconnects it. The bridge buffers up to 200 messages while disconnected. A
`/new`, `/resume` or fork reconnects as the new session; re-opening the same
session keeps the connection.
No history from before the bridge connected is recovered.

## Launch requirements and troubleshooting

`omp` opens as a TUI with the bridge in dedicated tmux. It reads its own settings
and credentials; hub-service secrets are not passed to the terminal. With a
systemd user service, launching requires `/usr/bin/systemd-run` and a working
user manager to keep the terminals outside the hub's service cgroup. Sessions
survive a hub restart, not a machine restart. To inspect a session that didn't
connect, list or attach to the console's dedicated tmux server:

```bash
tmux -S ~/.pi/agent/pi-team-console/state/sessions.tmux list-sessions
tmux -S ~/.pi/agent/pi-team-console/state/sessions.tmux attach-session -t 'pi-SESSION_ID'
```

Use the actual console directory if it is overridden. A session that starts but
doesn't connect still counts toward `maxSessions` until it exits.

## Renamed from pi-web-ui

The package, command and folder were renamed from `pi-web-ui` to
`pi-team-console`. What changed and what did not:

- Command: `pi-team-console` (was `pi-web-ui`). Config folder:
  `~/.pi/agent/pi-team-console/` (was `~/.pi/agent/pi-web-ui/`). Environment
  variable: `PI_TEAM_CONSOLE_DIR`; the old `PI_WEB_UI_DIR` still works.
- A machine that still has the old folder and no new one keeps using the old
  folder, so nothing breaks before you move it. To migrate, stop the hub, move
  the folder, optionally leave a symlink under the old name so sessions that
  have not been reloaded yet can still reach the hub, and start the hub again.
- Not related to the npm packages `pi-web-ui` (a different product) or
  `pi-team` (a multi-model task runner). This package is private and not
  published.
- Unchanged: the agent tools (`web_request_review`, `web_highlight`,
  `web_list_users`, `web_send_image`) and the `/web start | stop | status`
  command, which name the channel and not the package.
