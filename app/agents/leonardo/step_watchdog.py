"""Model-call watchdog (LP-58 Fix A): no model step waits forever.

The 25s ``stream_chunk_timeout`` in llm_factory only exists on OpenAI-compatible
clients, and only once a stream is open. Everything else — Anthropic/Gemini
clients, a request that never gets its response headers, a stuck connection
pool — had no bound at all. On 2026-11-25 (leo-zale) one model step sat silent
for 12 minutes until the customer gave up.

This is the backstop around the whole call, measured from what the user sees:

* **first token** — nothing has streamed ``first_token_s`` after the call began;
* **idle** — something streamed, then nothing for ``idle_s``.

It measures silence, not wall time, so a long healthy answer that keeps
streaming is never cut off. Both values come from the mothership's model policy
(``step_timeouts.first_token_s`` / ``step_timeouts.idle_s``) and are read on
every call, so an operator can change them — or set 0 to switch one off —
without an image release. What happens after a timeout (retry once, then the
LP-21 backup model) is DynamicModelMiddleware's job; this module only detects.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from typing import Optional

from langchain_core.callbacks import BaseCallbackHandler

logger = logging.getLogger(__name__)

DEFAULT_FIRST_TOKEN_S = 90.0
DEFAULT_IDLE_S = 120.0
POLICY_KEY = "step_timeouts"

# How often the watchdog looks. Detection is late by at most this much.
_POLL_S = 1.0


class ModelStepTimeout(TimeoutError):
    """A model step went silent for longer than the policy allows.

    A ``TimeoutError`` so every existing classifier still treats it as a stall.
    Deliberately no ``chunks_received`` attribute: that one routes through the
    mid-stream branch of the ladder, and this one has its own (retry once).
    """

    def __init__(self, phase: str, seconds: float, tokens_received: int):
        self.phase = phase
        self.seconds = seconds
        self.tokens_received = tokens_received
        what = "no first token" if phase == "first_token" else "no new token"
        super().__init__(f"Model step watchdog: {what} for {seconds:.0f}s")


def _seconds(value, default: float) -> float:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        return default
    return float(value)


def clean_step_timeouts(raw) -> Optional[dict]:
    """Validate the policy block. Unknown keys and bad values are dropped."""
    if not isinstance(raw, dict):
        return None
    clean = {}
    for key in ("first_token_s", "idle_s"):
        value = raw.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0:
            clean[key] = float(value)
        elif value is not None:
            logger.warning("Remote model policy: ignoring %s.%s=%r", POLICY_KEY, key, value)
    return clean or None


def step_timeouts() -> tuple[float, float]:
    """``(first_token_s, idle_s)`` right now. 0 means that check is off."""
    try:
        from app.agents.leonardo.model_policy import remote_policy

        block = remote_policy().get(POLICY_KEY) or {}
    except Exception as e:  # noqa: BLE001 - a broken policy read keeps the defaults
        logger.debug("step_timeouts: policy unreadable (%s); using defaults", e)
        block = {}
    return (
        _seconds(block.get("first_token_s"), DEFAULT_FIRST_TOKEN_S),
        _seconds(block.get("idle_s"), DEFAULT_IDLE_S),
    )


class _Activity(BaseCallbackHandler):
    """Counts streamed tokens and remembers when the last one arrived."""

    def __init__(self, clock):
        self._clock = clock
        self.tokens = 0
        self.last = None

    def on_llm_new_token(self, *args, **kwargs) -> None:
        self.tokens += 1
        self.last = self._clock()


async def watch(request, handler, *, timeouts=None, clock=time.monotonic, poll=_POLL_S):
    """Run ``handler(request)``; cancel it and raise ModelStepTimeout on silence."""
    first_s, idle_s = timeouts if timeouts is not None else step_timeouts()
    if not first_s and not idle_s:
        return await handler(request)

    activity = _Activity(clock)
    try:
        watched = request.override(model=request.model.with_config({"callbacks": [activity]}))
    except Exception as e:  # noqa: BLE001 - an unwatchable model still runs
        logger.debug("step_watchdog: could not attach to the model: %s", e)
        return await handler(request)

    started = clock()
    task = asyncio.ensure_future(handler(watched))
    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=poll)
            if task in done:
                return task.result()
            now = clock()
            if activity.tokens == 0:
                if first_s and now - started >= first_s:
                    raise ModelStepTimeout("first_token", now - started, 0)
            elif idle_s and now - activity.last >= idle_s:
                raise ModelStepTimeout("idle", now - activity.last, activity.tokens)
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(BaseException):
                await task
