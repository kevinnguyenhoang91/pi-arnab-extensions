# pi-team-console

Team Console is an optional, sign-in-protected web interface for working with a
team of OMP agents. See who is working or needs a decision, pick up conversations,
and keep reviews and highlights on a board.

![Team Console on desktop: expanded Engineering team, collapsed Machine Learning team, active watches, and a merge review](docs/desktop.webp)

The **hub** serves the web app and stores chat history. It runs independently
of OMP. The **bridge** is an opt-in extension that forwards session activity to
the hub and delivers prompts from the browser. Both run on the same host under
the same OS account. The separate `team_*` tools work without either one.

The tasks panel shows open work from [Worklist](../pi-worklist/README.md),
the suite's task provider. OMP's built-in `todo` list is not shown.

## Setup

Use an existing [OMP](https://omp.sh/) installation (19.8 or newer), Node.js
22.19 or newer for the hub, and a checkout of this
repository. See [Install and run the extensions](../../docs/installation.md) for
the suite setup. For your first, personal Console, keep one login and leave
agent access rules unset. No agent allowlist is needed.

**First-operator permissions.** When setting up a Console for its trusted owner
(including automated setup), explicitly enable all available operator
permissions for that first account using the [Configuration guide](docs/configuration.md).
Leave them off if the owner asks for a restricted setup, and don't copy the
operator grants to later accounts by default.

### 1. Start the hub

From the repository root, run:

```bash
npm install
./node_modules/.bin/pi-team-console init --user operator --name 'Console Operator'
./node_modules/.bin/pi-team-console serve
```

`init` prompts for a password and creates `~/.pi/agent/pi-team-console/config.json`
(mode `0600`). Open `http://127.0.0.1:8787/` and sign in. Use the local binary
above, not a bare `npx pi-team-console`: the package is private.

The `init` command accepts `--password-stdin` for scripting. Passwords need at
least 10 characters and are stored as scrypt hashes. If you want the command on
your PATH, use `npm link --workspace=pi-team-console`.

<a name="2-load-the-bridge-in-pi"></a>

### 2. Connect your OMP sessions

For a personal setup, enable the `team-console` feature of the installed
plugin. OMP stores the feature list you give it, so name the default ones too:

```bash
omp plugin features pi-arnab-extensions --set agentic-team,worklist,background-jobs,watch,compact-at,team-console
```

This loads the bridge in new `omp` sessions. OMP loads extension code once per
process, so restart running sessions (when idle) to connect them, then run
`/web status` to verify the connection. To try the bridge in just one new
session instead, run this from the repository root:

```bash
omp -e "$PWD/packages/pi-team-console/src/bridge/index.ts"
```

With one login and no access rules, you can see all agents in the hub's team
registry, including offline agents. Connected, unregistered sessions are
listed under **Other sessions**; expand that section to see them. Only the main
agent of a TUI or RPC session with the bridge loaded connects, not subagents
started with OMP's `task` tool or print/JSON runs. Chat from before the bridge was loaded is not imported. If an expected
agent is missing, check `/web status`, then follow
[bridge troubleshooting](docs/deployment.md#troubleshoot-the-bridge).

Stop a foreground hub with `Ctrl+C` and rerun `serve` to restart it. For
unattended startup, see [Deployment](docs/deployment.md).

### Later: add another user or limit access

Use `./node_modules/.bin/pi-team-console add-user reviewer --name Reviewer` to
add a user or reset a password (`--password-stdin` works here too). Before
[reloading the hub's configuration](docs/configuration.md#config-file-and-reloads),
set the new user's [access rules](docs/configuration.md#access-who-may-see-and-talk-to-which-agent)
if they should not be able to chat with all registered agents. Adding a second
user also hides **Other sessions** for users without an explicit `ephemeral`
grant. To keep seeing them yourself, set `access.users.operator.ephemeral` to
`"chat"` using your actual operator ID, not a grant for everyone.

## Guides

- **[Using the Console](docs/using-the-console.md):** find agents, send messages,
  handle reviews, switch models, use Scratch and the terminal, and get notified.
- **[Configuration](docs/configuration.md):** manage user access, sidebar groups,
  retention, model allowlists, launch profiles, quota meters, and push settings.
- **[Deployment](docs/deployment.md):** run the hub as a service, put it behind
  HTTPS, enable Google sign-in, and troubleshoot the bridge.

### Using the Console

- <a name="what-you-see"></a>[Sidebar, agent status, and the board](docs/using-the-console.md#what-you-see)
- <a name="sending-a-chat-message"></a>[Sending a chat message](docs/using-the-console.md#sending-a-chat-message)
- <a name="slash-commands-in-the-web-chat"></a>[Slash commands in web chat](docs/using-the-console.md#slash-commands-in-the-web-chat)
- <a name="choose-a-model-and-thinking-level"></a>[Model and thinking-level picker](docs/using-the-console.md#choose-a-model-and-thinking-level)
- <a name="start-and-close-unregistered-sessions"></a>[Start and close unregistered sessions](docs/using-the-console.md#start-and-close-unregistered-sessions)
- <a name="use-the-pi-terminal"></a>[Use the session terminal](docs/using-the-console.md#use-the-pi-terminal)
- <a name="install-as-an-app-and-notifications"></a>[Install the app and turn on notifications](docs/using-the-console.md#install-as-an-app-and-notifications)
- <a name="agent-tools"></a>[Agent tools](docs/using-the-console.md#agent-tools)

### Configuration

- <a name="optional-group-agents-in-the-sidebar"></a>[Group agents in the sidebar](docs/configuration.md#optional-group-agents-in-the-sidebar)
- <a name="access-who-may-see-and-talk-to-which-agent"></a>[Who can see and talk to each agent](docs/configuration.md#access-who-may-see-and-talk-to-which-agent)
- <a name="unregistered-session-visibility-and-retention"></a>[Unregistered session visibility and retention](docs/configuration.md#unregistered-session-visibility-and-retention)
- <a name="applying-access-changes"></a>[Apply access changes](docs/configuration.md#applying-access-changes)
- <a name="limit-model-switches-per-user"></a>[Limit model switches per user](docs/configuration.md#limit-model-switches-per-user)
- <a name="tool-call-details"></a>[Tool call details](docs/configuration.md#tool-call-details) and <a name="notification-text"></a>[notification text](docs/configuration.md#notification-text)
- <a name="server-stats-optional"></a>[Server stats and quota meters](docs/configuration.md#server-stats-optional)

### Deployment

- <a name="running-the-hub-as-a-service"></a>[Run the hub as a service](docs/deployment.md#running-the-hub-as-a-service)
- <a name="serve-below-a-path-with-tailscale"></a>[Serve below a path with Tailscale](docs/deployment.md#serve-below-a-path-with-tailscale)
- <a name="optional-google-sign-in-for-approved-users"></a>[Google sign-in for approved users](docs/deployment.md#optional-google-sign-in-for-approved-users)
- <a name="security-model"></a>[Security model](docs/deployment.md#security-model)
- <a name="renamed-from-pi-web-ui"></a>[Migrate from `pi-web-ui`](docs/deployment.md#renamed-from-pi-web-ui)

## Development

```bash
npm run check --workspace=pi-team-console   # typecheck + tests
```

The browser app in `web/` is plain ES modules with no build step; the hub
serves `marked`, `dompurify` and `katex` from `node_modules` under `/vendor/`.
The wire protocol is in `src/protocol.ts`; the browser mirrors it by hand, so
change it additively.
