# Install and run the extensions

Start with [OMP](https://omp.sh/) (oh-my-pi) 19.8 or newer. The extensions run
inside OMP's own runtime; Node.js 22.19 or newer is needed only to run the Team
Console hub or to develop in a checkout. To load Agentic Team, Worklist, Watch,
Background Jobs and Compact At, install the Git package:

```bash
omp install git:github.com/hirak99/pi-arnab-extensions@main
```

If you have a checkout instead, install its dependencies and link it, so OMP
loads the files in place:

```bash
cd /path/to/pi-arnab-extensions
npm install
omp plugin link /path/to/pi-arnab-extensions
```

Review the package before enabling it. Extensions execute with OMP's OS
permissions; neither the team registry nor a console user's access grants
sandbox an OMP process.

## Choose which extensions load

Each extension is a feature of the `pi-arnab-extensions` plugin. List them and
see which are enabled:

```bash
omp plugin features pi-arnab-extensions
```

| Feature | Loaded by default |
| --- | --- |
| `agentic-team` | yes |
| `worklist` | yes |
| `background-jobs` | yes |
| `watch` | yes |
| `compact-at` | yes |
| `team-console` | no |
| `discord-remote` | no |

To change the selection, pass the complete list with `--set`. OMP stores the
list you give it, so name every feature you want, defaults included. For
example, to load only Agentic Team and Worklist:

```bash
omp plugin features pi-arnab-extensions --set agentic-team,worklist
```

Restart running `omp` sessions to apply a change: OMP loads extension code once
per process, and its `/reload` command reloads context files, not extensions.
The same applies after updating the package with `omp plugin upgrade`.

[Worklist](../packages/pi-worklist/README.md) is the recommended way to delegate
work between agents. `/tasks` shows your own list, but sessions sharing the same
local database can read each other's tasks. Use separate `PI_WORKLIST_DIR`
directories to keep unrelated work apart. OMP's built-in `todo` list is
unrelated: it tracks the current session's steps and is not shared. If another
extension already provides a Worklist tool or `/tasks` at startup, Worklist
warns and stays off; disable one of the two and restart.

## Run the first agent

Follow the [getting-started recipe](../recipes/getting-started/README.md). Agents
that work together need the same `PI_TEAM_DIR` on the host; if none set it,
they use `~/.pi/agentic-team/`. Run `/team-agent-register` with duties, or ask
the agent to call `team_register`. Use `team_list_agents` to find teammates.
[Agentic Team](../packages/agentic-team/README.md) documents registration and
messaging in detail. OMP subagents started with the `task` tool are not team
members: they do not register or receive team messages.

## Add an interface if you need one

`omp plugin list` shows where the plugin is installed. Use that checkout for the
optional setup below, or use a separate explicit clone. Neither interface loads
by default, and `team_*` is available without either one.

### Team Console

The [Team Console setup guide](../packages/pi-team-console/README.md#setup)
walks through starting the hub, enabling the `team-console` feature, and
checking the connection with `/web status`. The hub and bridges run on the same
host under the same OS account. Before enabling remote access, read the
[access rules](../packages/pi-team-console/docs/configuration.md#access-who-may-see-and-talk-to-which-agent)
and [deployment guide](../packages/pi-team-console/docs/deployment.md).

### Discord Remote

Enable the `discord-remote` feature alongside the ones you already use, for
example:

```bash
omp plugin features pi-arnab-extensions --set agentic-team,worklist,background-jobs,watch,compact-at,discord-remote
```

To try it in one invocation instead, pass its entry by absolute path:
`omp -e /path/to/pi-arnab-extensions/packages/discord-remote/extensions/index.ts`.
Start `omp` from the project directory where you want to work. Then follow
[Bot setup](../packages/discord-remote/README.md#bot-setup) to configure the bot
and connect. The npm package named `pi-discord-remote` is the upstream Pi
project, not this workspace build.
