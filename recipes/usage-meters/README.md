# Usage meters

Show how much of a subscription's usage limit is used (5-hour and weekly, with the
pace it is heading for) as a chip in the Team Console header. Two small, standalone,
stdlib-only scripts; use the one for the subscription you have.

| Script | Reads | Needs |
| --- | --- | --- |
| `claude-usage-meters.py` | the text of Claude Code's `/usage` screen (`claude -p /usage`) | the `claude` CLI, logged in with your subscription |
| `kimi-usage-meters.py` | Kimi's coding usage endpoint, with the key read from OMP at run time (the `kimi-coding` entry of `omp auth export`) | `omp` on `PATH`, logged in to the `kimi-coding` provider |

The meters are a Team Console feature (its `serverStats` sources), not part of OMP. OMP's own
status line has only built-in segments and cannot run an external command, so it cannot show them.

Both print the Console's [server stats JSON](../../packages/pi-team-console/docs/configuration.md#server-stats-optional) and
accept `--input FILE` to parse a saved answer instead of calling out. The weekly limit is
marked `primary`, so it is the one the pinned chip shows.

Add them to `serverStats` in the hub's `config.json` (use absolute paths), then reload it
with `systemctl --user reload pi-team-console` or `kill -HUP`:

```json
"serverStats": {
  "sources": [
    { "id": "claude", "label": "Claude", "pin": true, "everySeconds": 600, "timeoutSeconds": 60,
      "command": ["/abs/path/to/recipes/usage-meters/claude-usage-meters.py"] },
    { "id": "kimi", "label": "Kimi", "pin": true, "everySeconds": 600, "timeoutSeconds": 60,
      "command": ["/abs/path/to/recipes/usage-meters/kimi-usage-meters.py"] }
  ]
}
```

- **Large Claude history:** `claude -p /usage` scans its whole config directory when it starts, and
  `projects/` there grows with every session, so on a busy account the check can take most of a
  minute. The Claude script links only `.credentials.json` into a temporary config directory for the
  call, removes it afterwards, and never reads or copies the file. If your login is in the macOS
  keychain instead of that file, it uses the normal directory.
- **Fragile by nature:** neither source is a documented public API. If a provider changes
  its wording or JSON, the script fails and the chip keeps its last numbers, dimmed and
  marked stale; fix the parsing in the script.
- **Other providers:** anything that can print the same JSON works; copy one of these.
- **Safety:** nothing here stores or prints a key. The Kimi script reads OMP's credential
  export only in memory and keeps just the `kimi-coding` key. The Claude script removes
  `ANTHROPIC_*` variables so a stray API key is never used instead of your subscription login.
- **Test:** `python3 -m unittest recipes/usage-meters/test_usage_meters.py`
