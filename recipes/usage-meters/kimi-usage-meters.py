#!/usr/bin/env python3
"""Team Console stats source for a Kimi coding subscription's usage limits.

    kimi-usage-meters.py                  asks the Kimi usage API and prints meters JSON
    kimi-usage-meters.py --input FILE     reads the API's JSON answer from FILE (for testing)

The API key is read from OMP's credential store at run time (the `kimi-coding` entry of
`omp auth export`), so it is never stored here and never printed. The endpoint is Kimi's, not a
documented public API: if its shape changes, adjust `meters`. The meters JSON format is described in
packages/pi-team-console/README.md ("Server stats").
"""

import json
import subprocess
import sys
import urllib.request
from datetime import UTC, datetime, timedelta

URL = "https://api.kimi.com/coding/v1/usages"
WINDOWS = {"5h": timedelta(hours=5), "7d": timedelta(days=7)}


def meters(payload: dict, now: datetime) -> dict:
    found = []
    for window in ("5h", "7d"):
        seen = payload.get("usages", {}).get(f"limit_{window}")
        if not seen:
            continue
        used = round(100 * float(seen["used_ratio"]), 1)
        out = {"id": window, "label": f"Kimi {window}", "value": used, "unit": "%", "max": 100, "warnAt": 80, "critAt": 95}
        if seen.get("reset_time"):
            reset = datetime.fromisoformat(seen["reset_time"].replace("Z", "+00:00")).astimezone(UTC)
            out["resetsAt"] = reset.strftime("%Y-%m-%dT%H:%M:%SZ")
            remaining = (reset - now).total_seconds()
            elapsed = WINDOWS[window].total_seconds() - remaining
            if remaining > 0 and elapsed > 0:
                out["projected"] = round(used * WINDOWS[window].total_seconds() / elapsed, 1)  # at the pace so far
        found.append(out)
    if not found:
        raise SystemExit("the usage answer has no limit_5h or limit_7d")
    # The chip shows the weekly limit, the one that actually runs out.
    next((m for m in found if m["id"] == "7d"), found[0])["primary"] = True
    return {"meters": found}


def kimi_key(export: dict) -> str:
    """The `kimi-coding` API key from `omp auth export` JSON."""
    for entry in export.get("credentials", []):
        credential = entry.get("credential") or {}
        if entry.get("provider") == "kimi-coding" and credential.get("type") == "api_key" and credential.get("key"):
            return credential["key"]
    raise SystemExit("OMP has no kimi-coding API key (log in to the kimi-coding provider in omp)")


def main(argv: list[str]) -> None:
    if len(argv) == 3 and argv[1] == "--input":
        payload = json.load(open(argv[2], encoding="utf-8"))
    elif len(argv) == 1:
        export = subprocess.run(["omp", "auth", "export"], capture_output=True, text=True, check=True, timeout=30).stdout
        key = kimi_key(json.loads(export))
        with urllib.request.urlopen(urllib.request.Request(URL, headers={"Authorization": f"Bearer {key}"}), timeout=30) as response:
            payload = json.load(response)
    else:
        raise SystemExit("usage: kimi-usage-meters.py [--input FILE]")
    json.dump(meters(payload, datetime.now(UTC)), sys.stdout)


if __name__ == "__main__":
    main(sys.argv)
