"""Guards around the shell tool (LP-58 Fixes C and D).

**C — no blind retry.** On 2026-11-25 (leo-zale) a system spec timed out after
5 minutes because headless Chrome could not start, and Leo re-ran the exact same
command 3 seconds later. Each turn now remembers how every command it ran ended;
a command that timed out, hit an environment failure, or was stopped by the user
is refused if Leo tries the identical string again in the same turn. A changed
command is always allowed — that is the model doing its job.

**D — memory preflight for browser tests.** Chrome on a 2 GiB box is an OOM loop
(that same box: 1.91/2.00 GiB used, 5 OOM kills). Before a browser test runs we
read the Rails container's cgroup and skip it when under ~600 MiB is free, tell
Leo to use request/model specs instead, and save a box memory so later turns do
not try again.

Pure functions here; the docker exec plumbing lives in rails_agent/tools.py.
"""
from __future__ import annotations

import logging
import re
import threading
import weakref
from datetime import datetime, timezone
from typing import Optional

logger = logging.getLogger(__name__)

MIB = 1024 * 1024
#: Free memory below which a headless browser is not worth starting.
BROWSER_MIN_FREE_BYTES = 600 * MIB

# --- C: per-turn command memory -------------------------------------------

#: Outcomes that make an identical re-run pointless.
REFUSE_REPEAT = frozenset({"timed_out", "env_error", "stopped", "skipped_low_memory"})

_REASON_TEXT = {
    "timed_out": "it timed out",
    "env_error": "it failed for an environment reason",
    "stopped": "the user stopped it",
    "skipped_low_memory": "this box does not have the memory for it",
}

_lock = threading.Lock()
# Keyed by the turn's metrics object, so history dies with the turn. Commands
# run outside a chat turn (tests, cron) fall back to a key per thread id.
_by_turn: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()
_by_thread: dict = {}


def normalize_command(command: str) -> str:
    return re.sub(r"\s+", " ", (command or "").strip())


def _history(thread_id) -> dict:
    try:
        from app.lib.turn_metrics import current_turn

        turn = current_turn()
    except Exception:  # noqa: BLE001
        turn = None
    with _lock:
        if turn is not None:
            try:
                return _by_turn.setdefault(turn, {})
            except TypeError:
                pass
        key = str(thread_id)
        if len(_by_thread) > 500:
            _by_thread.clear()
        return _by_thread.setdefault(key, {})


def record_outcome(thread_id, command: str, outcome: str, reason: str = "") -> None:
    _history(thread_id)[normalize_command(command)] = (outcome, reason)


def refuse_repeat(thread_id, command: str) -> Optional[str]:
    """The refusal text if this exact command already failed this turn, else None."""
    previous = _history(thread_id).get(normalize_command(command))
    if not previous or previous[0] not in REFUSE_REPEAT:
        return None
    outcome, reason = previous
    because = _REASON_TEXT.get(outcome, outcome)
    detail = f" ({reason})" if reason else ""
    return (
        f"NOT RUN: you already ran this exact command in this turn and {because}{detail}. "
        "Running it again unchanged will fail the same way. Change the approach: fix the "
        "cause first, run a narrower command (one spec file, request/model specs instead "
        "of browser specs), or tell the user what is blocking you."
    )


def reset() -> None:
    """Tests only."""
    with _lock:
        _by_thread.clear()
        _by_turn.clear()


# --- D: browser-test detection and memory headroom ------------------------

_BROWSER_TEST_RE = re.compile(
    r"(spec/system|spec/features|test:system|test/system|\bferrum\b|\bgrover\b|"
    r"\bcuprite\b|selenium|headless[_ -]?chrome|\bchromium\b)",
    re.IGNORECASE,
)


def is_browser_test(command: str) -> bool:
    return bool(_BROWSER_TEST_RE.search(command or ""))


#: Prints four lines in the Rails container: cgroup current, cgroup max,
#: inactive_file (reclaimable page cache), and MemAvailable in kB. Handles
#: cgroup v2 and v1; a missing value prints an empty line.
MEMORY_PROBE_SCRIPT = (
    "if [ -f /sys/fs/cgroup/memory.max ]; then "
    "cat /sys/fs/cgroup/memory.current; cat /sys/fs/cgroup/memory.max; "
    "awk '/^inactive_file /{print $2}' /sys/fs/cgroup/memory.stat; "
    "else cat /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null || echo; "
    "cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo; "
    "awk '/^total_inactive_file /{print $2}' /sys/fs/cgroup/memory/memory.stat 2>/dev/null || echo; fi; "
    "awk '/^MemAvailable:/{print $2}' /proc/meminfo"
)

# cgroup v1 reports "no limit" as a huge number rather than "max".
_UNLIMITED = 1 << 60


def _int(value: str) -> Optional[int]:
    try:
        return int(value.strip())
    except (ValueError, AttributeError):
        return None


def parse_memory_probe(output: str) -> Optional[dict]:
    """``{used, limit, free}`` in bytes, or None if nothing usable came back."""
    lines = [line.strip() for line in (output or "").replace("\r", "").split("\n")]
    lines += [""] * (4 - len(lines))
    current, limit, inactive, avail_kb = (_int(v) for v in lines[:4])
    if current is not None and limit is not None and 0 < limit < _UNLIMITED:
        used = max(current - (inactive or 0), 0)
        return {"used": used, "limit": limit, "free": max(limit - used, 0)}
    if avail_kb is not None:
        free = avail_kb * 1024
        return {"used": None, "limit": None, "free": free}
    return None


def describe_memory(mem: Optional[dict]) -> str:
    if not mem:
        return "box memory unknown"
    gib = 1024 * MIB
    if mem.get("limit"):
        return f"box memory {mem['used'] / gib:.2f}/{mem['limit'] / gib:.2f} GiB used"
    return f"{mem['free'] / MIB:.0f} MiB free"


def low_memory_refusal(mem: dict) -> str:
    return (
        f"NOT RUN: browser tests need headless Chrome, and this box has only "
        f"{mem['free'] / MIB:.0f} MiB free ({describe_memory(mem)}; Chrome needs about "
        f"{BROWSER_MIN_FREE_BYTES // MIB} MiB). It would crash or time out. Run request "
        "specs or model specs instead (e.g. `bundle exec rspec spec/requests spec/models`), "
        "and tell the user browser tests need a bigger box. Saved to box memory so later "
        "turns know."
    )


def save_box_memory_note(mem: dict) -> None:
    """Persist the finding in Leo's per-box memory (MEMORY.md index). Never raises."""
    try:
        from app.agents.leonardo.memory import write_memory_file

        today = datetime.now(timezone.utc).date().isoformat()
        write_memory_file(
            "box-environment-browser-tests",
            "Browser/system specs cannot run on this box (not enough memory)",
            "project",
            f"Checked {today}: {describe_memory(mem)}, {mem['free'] / MIB:.0f} MiB free. "
            "Headless Chrome needs ~600 MiB, so spec/system, spec/features, Ferrum and "
            "Grover crash here. Use request and model specs instead.",
        )
    except Exception as e:  # noqa: BLE001
        logger.warning("Could not save the box memory note: %s", e)


_ENV_FAILURE_RE = re.compile(
    r"(Ferrum::\w*(Timeout|Dead|Process)\w*|Chrome failed to start|DevToolsActivePort|"
    r"Cannot allocate memory|out of memory|\bOOM\b|ENOMEM|Selenium::WebDriver::Error::"
    r"(SessionNotCreated|WebDriver)Error)",
)


def env_failure_reason(output: str) -> Optional[str]:
    """A short reason if the output shows the box, not the code, was the problem."""
    match = _ENV_FAILURE_RE.search(output or "")
    if not match:
        return None
    text = match.group(0)
    if "Ferrum" in text or "Chrome" in text or "DevTools" in text or "Selenium" in text:
        return f"headless Chrome did not start ({text})"
    return f"the box ran out of memory ({text})"
