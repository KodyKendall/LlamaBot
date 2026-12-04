"""What is Leo doing right now, how long has it been, and can the user stop it (LP-58).

One record per thread for the step currently running — a model call or a tool
call. Three things read it:

* the chat's status pill (``step_status`` frames: label + start time, the browser
  ticks the timer itself);
* the websocket handler, when a user message arrives mid-step ("Leo is running
  bash_command for 4m 12s. Stop it and read your message?") and when the user
  presses Stop on a running tool;
* the mothership stall report (Fix G): ONE ``chat_stall`` event per stalled step,
  sent when the step ends, carrying names and seconds only.

The step registry is process-wide (not a ContextVar) on purpose: Stop arrives on
the websocket handler's task, which shares no context with the run executing the
tool. Keyed by thread id, so two chats never see each other's steps.

Nothing here may fail a turn. Every public function swallows its own errors.
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable, Optional

logger = logging.getLogger(__name__)

#: A step this long with nothing to show is a stall: the pill turns amber, Stop
#: appears, and the step is reported when it ends.
STALL_AFTER_S = 120.0

#: A message sent this early into a step is ordinary chatting, not a nudge. The
#: 1,319 "mid-step" messages in LP-58's evidence were sent 5 min to 3 h in.
NUDGE_AFTER_S = 30.0

#: The outcomes the mothership receives, most specific first. When more than one
#: happened to the same step, the earliest in this tuple wins.
OUTCOMES = ("user_stop", "watchdog", "user_nudge", "finished_late")

STALL_KIND = "chat_stall"
STALL_SOURCE = "agent_friction"
STALL_ERROR_CLASS = "AgentFriction.chat_stall"


@dataclass
class Step:
    thread_id: str
    kind: str                 # "model" | "tool"
    name: str                 # model id or tool name — never arguments
    started_at: float = field(default_factory=time.monotonic)
    started_wall: float = field(default_factory=time.time)
    kill: Optional[Callable[[], object]] = None
    outcomes: set = field(default_factory=set)
    reported: bool = False

    def elapsed(self) -> float:
        return time.monotonic() - self.started_at

    def outcome(self) -> Optional[str]:
        for name in OUTCOMES:
            if name in self.outcomes:
                return name
        return None


_lock = threading.Lock()
_steps: dict[str, Step] = {}

# The step this task is inside, so code deep in the model call (the resilience
# ladder) can tag it without knowing the thread id.
_current: ContextVar[Optional[Step]] = ContextVar("leo_chat_stall_step", default=None)


def _key(thread_id) -> Optional[str]:
    return str(thread_id) if thread_id not in (None, "") else None


def step_label(kind: str, name: str) -> str:
    """What the pill says. Plain words, never a raw tool id when we know better."""
    if kind == "model":
        return "Waiting for the AI model"
    labels = {
        "bash_command": "Running a command",
        "browser_inspect": "Checking the page",
        "check_page": "Checking the page",
        "write_file": "Editing files",
        "edit_file": "Editing files",
        "read_file": "Reading files",
        "delegate_task": "Running a coding task",
    }
    return labels.get(name, f"Running {name}")


def status_frame(step: Optional[Step], *, thread_id=None) -> dict:
    """The ``step_status`` frame for the pill. ``step=None`` clears it."""
    if step is None:
        return {"type": "step_status", "state": "idle", "thread_id": thread_id}
    return {
        "type": "step_status",
        "state": "running",
        "thread_id": step.thread_id,
        "kind": step.kind,
        "name": step.name,
        "label": step_label(step.kind, step.name),
        # Wall-clock start so a reattaching browser shows the true elapsed time.
        "started_at": step.started_wall,
        "stoppable": step.kind == "tool",
        "stall_after_s": STALL_AFTER_S,
    }


# --- the registry -----------------------------------------------------------

def begin_step(thread_id, kind: str, name: str) -> Optional[Step]:
    key = _key(thread_id)
    if key is None:
        return None
    step = Step(thread_id=key, kind=kind, name=name or "unknown")
    with _lock:
        _steps[key] = step
    _current.set(step)
    return step


def current_step(thread_id) -> Optional[Step]:
    key = _key(thread_id)
    if key is None:
        return None
    with _lock:
        return _steps.get(key)


def attach_kill(thread_id, kill: Callable[[], object]) -> bool:
    """Let Stop reach the process behind the current tool step."""
    step = current_step(thread_id)
    if step is None or step.kind != "tool":
        return False
    step.kill = kill
    return True


def mark(thread_id, outcome: str) -> None:
    step = current_step(thread_id)
    if step is not None and outcome in OUTCOMES:
        step.outcomes.add(outcome)


def mark_current(outcome: str) -> None:
    step = _current.get()
    if step is not None and outcome in OUTCOMES:
        step.outcomes.add(outcome)


def end_step(step: Optional[Step]) -> Optional[dict]:
    """Close a step. Returns the stall report it sent, if it was one."""
    if step is None:
        return None
    with _lock:
        if _steps.get(step.thread_id) is step:
            del _steps[step.thread_id]
    if _current.get() is step:
        _current.set(None)
    try:
        return maybe_report(step)
    except Exception as e:  # noqa: BLE001 - telemetry never fails a turn
        logger.debug("chat_stall: report skipped: %s", e)
        return None


def note_user_message(thread_id) -> Optional[Step]:
    """A message arrived. Returns the running step if this counts as a nudge."""
    step = current_step(thread_id)
    if step is None or step.elapsed() < NUDGE_AFTER_S:
        return None
    step.outcomes.add("user_nudge")
    return step


def stop_step(thread_id) -> Optional[Step]:
    """User pressed Stop on a running tool. Kills it off the event loop.

    Returns the step it stopped, or None when there was no stoppable tool. The
    kill (SIGTERM, wait, SIGKILL) blocks for up to several seconds, so it runs on
    a daemon thread; the tool itself then returns "stopped by the user".
    """
    step = current_step(thread_id)
    if step is None or step.kind != "tool" or step.kill is None:
        return None
    step.outcomes.add("user_stop")
    kill = step.kill

    def _run():
        try:
            kill()
        except Exception as e:  # noqa: BLE001
            logger.warning("chat_stall: stopping %s failed: %s", step.name, e)

    threading.Thread(target=_run, name="leo-stop-tool", daemon=True).start()
    return step


def reset() -> None:
    """Tests only."""
    with _lock:
        _steps.clear()


# --- Fix G: the mothership report -----------------------------------------

def build_report(step: Step, outcome: str) -> dict:
    """The payload. Names, seconds and an outcome — no text, args or paths."""
    return {
        "kind": STALL_KIND,
        "thread_id": step.thread_id,
        "step_type": step.kind,
        "step_name": step.name,
        "seconds_stalled": int(round(step.elapsed())),
        "outcome": outcome,
    }


def maybe_report(step: Step) -> Optional[dict]:
    """Send one ``chat_stall`` event if this step was a stall. Idempotent."""
    if step.reported:
        return None
    outcome = step.outcome()
    if outcome is None:
        if step.elapsed() < STALL_AFTER_S:
            return None
        outcome = "finished_late"
    step.reported = True
    report = build_report(step, outcome)
    dispatch(report)
    return report


def telemetry_allowed() -> bool:
    """Off on ZDR boxes (LP-28) — and off if ZDR state cannot be read."""
    try:
        from app.services.mothership_client import _zdr_enforced

        return not _zdr_enforced()
    except Exception:  # noqa: BLE001 - fail closed
        return False


async def send_report(report: dict, mothership=None) -> bool:
    if not telemetry_allowed():
        return False
    try:
        if mothership is None:
            from app.services.mothership_client import MothershipClient

            mothership = MothershipClient()
        if not mothership.reporting_enabled:
            return False
        import json

        await mothership.report_error(
            thread_id=report["thread_id"],
            error_class=STALL_ERROR_CLASS,
            error_message=(
                f"{report['step_type']} {report['step_name']} stalled "
                f"{report['seconds_stalled']}s ({report['outcome']})"
            ),
            traceback_str=json.dumps(report, sort_keys=True),
            occurred_at=datetime.now(timezone.utc).isoformat(),
            fingerprint=f"chat_stall:{report['step_type']}:{report['step_name']}:{report['outcome']}",
            recovered=report["outcome"] != "user_stop",
            source=STALL_SOURCE,
        )
        return True
    except Exception as e:  # noqa: BLE001
        logger.warning("chat_stall report failed (non-fatal): %s", e)
        return False


def dispatch(report: dict) -> None:
    """Fire and forget. Callers are on the loop, in worker threads, or in tests."""
    logger.info("chat_stall: %s", report)
    if not telemetry_allowed():
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    if loop is not None:
        loop.create_task(send_report(report))
        return

    def _run():
        try:
            asyncio.run(send_report(report))
        except Exception as e:  # noqa: BLE001
            logger.debug("chat_stall thread failed: %s", e)

    threading.Thread(target=_run, name="chat-stall-report", daemon=True).start()
