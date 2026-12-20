# Contributing

Human-written and agent-written contributions are welcome. The author opening the PR is responsible for reviewing the change and explaining how it was verified. Use the [pull request template](.github/pull_request_template.md) to share that evidence.

## Disclose agent-written code

If an agent wrote any of the code, list its model name (prefer the exact provider/model ID) and thinking level in the PR. If multiple models made substantial code changes, list each with the level used. Report thinking as `off` or `not exposed` where applicable rather than guessing. You don't need to share prompts or transcripts.

## Test the change in use

Exercise functional changes in the runtime they affect, not just in unit tests. An isolated OMP session (for example `omp --profile <scratch> -e <entry>`), test hub, or browser fixture is fine; production access isn't required. In the PR, describe the setup, what you tried, and what happened. If you couldn't run a live check, say why and spell out what's still unverified so reviewers can decide whether it needs testing before merge.

For a visible change, prefer a screenshot or short video attached directly to the PR. Use fictional or sanitized data; don't include credentials, private conversations, or identifying details. Don't commit PR screenshots, videos, or other test recordings to the repository. For non-visual changes, short reproduction steps and observed results are more useful than a screenshot.

## Keep existing workflows working

Verify the existing workflow your change touches as well as the new behavior. Don't assume everyone has the same plugins, tools, configuration, or services enabled. If a feature integrates with an optional dependency, test both with and without it: the integration may be unavailable, but the existing workflow should still work. See [companion plugin compatibility](docs/plugin-compatibility.md) for examples.

For code changes, run the automated checks from the repository root as well:

```bash
npm install
npm run build
npm run check
```

Add a regression test where practical, and report any checks you couldn't run.
