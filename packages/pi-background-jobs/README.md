# pi-background-jobs

Focused background shell jobs for [oh-my-pi](https://github.com/can1357/oh-my-pi) (`omp`). Six tools, temporary bounded output,
automatic completion notifications, a session footer, and no agent/provider
subsystems.

## Features

- `job_run`, `job_status`, `job_logs`, `job_export`, `job_kill`, and `job_clear`
- `/bg-jobs` lists running and recent session jobs; `/bg-jobs clear` permanently
  removes finished jobs and their internal files (omp's built-in `/jobs` is a
  different command)
- Jobs belong to the session that started them. Re-opening the same session
  (for example `/reload`) keeps them running; switching, branching, or forking
  to another session stops them, and exiting omp stops them too. History is
  kept, but commands are never relaunched and persisted PIDs are never adopted
- POSIX process groups let timeout and kill terminate the whole process tree
- Combined stdout/stderr recent output with bounded 50 KB tool reads
- Atomic permanent export of all retained output across both segments
- Internal output paths stay out of tool results, notifications, and job listings
- Per-user private temporary storage and two-segment byte rotation; jobs never
  fail merely because their output grows
- Session-scoped status, logs, and lifecycle operations
- Native completion notifications with Discord Remote support

There are no delegate, Fusion, attestation, attribution, update-check, or
provider-registration features. The initial implementation targets the current
POSIX/Bash environment; Windows process-tree behavior is not verified.

## Install

Install the monorepo and select this extension, or load a local clone directly:

```bash
omp install git:github.com/hirak99/pi-arnab-extensions@main
omp -e /path/to/pi-arnab-extensions/packages/pi-background-jobs/src/index.ts
```

Picking up new extension code requires restarting `omp`.

The `job_*` tools are approval-tiered: `job_run` is `exec` (it runs a shell
command), `job_status`/`job_logs` are `read`, and `job_export`, `job_kill`, and
`job_clear` are `write`.

## Tools

```text
job_run(name="Docs server", command="npm run docs:dev")
job_run(name="Tests", command="npm test", timeoutSeconds=300)
job_status()
job_status(taskId="<id-or-unique-prefix>")
job_logs(taskId="<id>", tail=true, maxBytes=50000)
job_export(taskId="<id>", path="/explicit/permanent.log")
job_export(taskId="<id>", path="/explicit/permanent.log", overwrite=true)
job_kill(taskId="<id>")
job_clear(taskId="<id-or-unique-prefix>")
job_clear(allFinished=true)
```

`job_run` uses `/bin/bash -c` with the current directory and environment. It
returns immediately with only the generated job ID; use `job_status` for runtime
details. Internal output paths are deliberately not exposed. Use `job_logs` for
bounded inspection and `job_export` when retained output must be saved
permanently. Status results retain diagnostic fields but omit the command and
owning session ID. Completion starts a native follow-up turn; do not poll
`job_status` or `job_logs` merely to wait. Commands run with the user's normal
OS permissions and are not sandboxed.

The footer shows running counts and aggregates unseen completed, failed, and
killed jobs as `N finished`. When running and finished jobs are both present,
the footer combines them as `N of M jobs running`. This presentation is
statusbar-only: `/bg-jobs` and the agent tools retain individual outcomes. `/bg-jobs`
lists the jobs and clears their unseen footer notices. `/bg-jobs clear` and
`job_clear(allFinished=true)` permanently remove all completed, failed, and
killed jobs owned by the current session, including their metadata and output
logs. `job_clear(taskId=...)` removes one finished job and returns a concise
acknowledgment without echoing its supplied ID. `job_kill` likewise returns only
final status. Running jobs are always
untouched: single-job cleanup rejects them with an error and changes nothing.
Deletion is permanent, so failed-job logs should be inspected or deliberately
deemed unnecessary before cleanup. The entire footer item has a blue background
while any job is running and standard text otherwise, including when only failed
jobs remain. Set `NO_COLOR` to disable ANSI styling.

## Lifecycle and storage

Runtime metadata is stored under `.pi/jobs/<session-id>/` in the launch
directory. Set `PI_JOBS_DIR` to use a different metadata parent. Output is stored
under `${os.tmpdir()}/pi-<username>/background-jobs/<session-id>/`; the private
per-user root is mode `0700` and output files are mode `0600`. Set
`PI_JOBS_OUTPUT_DIR` only when an explicit alternate output parent is needed.

Each job has JSON metadata plus an internal fixed `.output` path and at most one
`.output.1` rotated segment. Each segment is bounded to 10 MiB. Rotation keeps
recent output without failing or truncating the job itself. A small temporary
state file tracks cumulative omitted lines; `job_logs` reports `omitted_lines`
only when older output has actually been discarded. Tool reads remain capped at
50 KB and span both retained segments.

`job_export` saves a consistent point-in-time snapshot of both retained segments
in chronological order, without the 50 KB inspection cap. Relative destinations
resolve against the session working directory. Export writes a temporary sibling
and atomically publishes it, refusing an existing destination unless
`overwrite:true` is explicit. It works for running and finished jobs; export
after completion when final output is required. The result reports
`bytes_written` and, when applicable, `omitted_lines`. Exported files are
independent and are never removed by `job_clear`.

Temporary output may disappear during external temporary-directory cleanup or
reboot. Cold restore and log reads tolerate missing files. Use `job_export` to
save retained output to an explicit permanent location.
Ending, failing, or killing a job retains its recent output; only `job_clear`,
`/bg-jobs clear`, external temporary cleanup, or explicit deletion removes it.

Stopping a session's jobs (session switch or omp exit) sends SIGTERM and then SIGKILL after a grace period. Terminal
metadata is saved after output closes. Cold restore never signals or adopts an
old PID. If omp crashed while a job was running, its historical record is marked
as not adopted rather than accidentally relaunched.

## Discord Remote

Discord Remote understands this package's `background-job-finished` custom
notification and its display-only `pi-background-jobs:*:v1` status API. Running
jobs participate in Discord's unified activity summary, and terminal jobs use
the same concise, deduplicated messages as `pi-background-tasks`, including
when echo is disabled.

## Development

```bash
npm run check --workspace=pi-background-jobs
```

## License

[Apache License 2.0](LICENSE)
