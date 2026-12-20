# Getting started

A first agent in five steps. It then becomes your coordinator and can set up the rest.

1. **Install** the extensions ([OMP](https://omp.sh/) must already work):
   `omp install git:github.com/hirak99/pi-arnab-extensions@main`
   This loads Agentic Team, Worklist, Watch, Background Jobs and Compact At.
   See the [installation guide](../../docs/installation.md) to choose which of them load.
2. **Pick one root directory for all agents**, e.g. `~/agents/`. Nothing forces agents to live
   there (an agent can join from any directory), but one root keeps them easy to find, clone and back up.
3. **One kebab-case subdirectory per agent**: lowercase words joined by dashes, e.g.
   `~/agents/dev-agent-1`.
4. **Start `omp` from there** and ask it to join a team:
   ```bash
   mkdir -p ~/agents/dev-agent-1 && cd ~/agents/dev-agent-1 && omp
   ```
   > Register yourself as "Dev Agent 1" in team "dev" (you coordinate the others).

   The agent calls `team_register`. It is reachable while its `omp` process is live.
   Resume the same session (`omp --resume <session-id>`) to keep the registered identity
   across a restart.
5. **Let it take over.** Ask it to read this repository's README and `recipes/` (with a
   `git:` install, `<repo>` is the folder OMP cloned to) and offer next steps, typically:
   the web console (`packages/pi-team-console`), more agents (clone with
   [`team-tooling`](../team-tooling/README.md)), and the conventions in
   [`setup`](../setup/README.md).
