"""Runs karaoke-lyrics.py on one job dir after another in a single Python (scripts/check-lyrics.ts), as `python -I check-lyrics.py <dir>`.

<dir>/jobs.json: {code: the script's text, jobs: [job dir]}. A job that breaks says so on stderr and leaves no result, as it does alone.
"""
import json
import sys
import traceback
from pathlib import Path

DIR = Path(sys.argv[1])
(DIR / "started").touch()
asked = json.loads((DIR / "jobs.json").read_text())
code = compile(asked["code"], "karaoke-lyrics.py", "exec")
for job in asked["jobs"]:
    sys.argv = ["karaoke-lyrics.py", job]
    try:
        exec(code, {"__name__": "__main__"})
    except Exception:
        traceback.print_exc()
