import asyncio
from asyncio import Lock, CancelledError

from fastapi import FastAPI, WebSocket
from starlette.websockets import WebSocketState

from app.websocket.web_socket_request_context import WebSocketRequestContext
from app.lib.token_usage import extract_token_usage
from app.lib.turn_metrics import start_turn
from app.lib.rails_error_watch import resume_error_watch, start_error_watch
from app.lib.turn_notices import start_turn_notices
from app.agents.leonardo.model_policy import start_turn_backup_model
from app.agents.leonardo import tool_limits
from app.lib.turn_inbox import start_turn_inbox
from app.lib.background_tasks import start_background_launcher, start_writer_gate
from typing import Dict, Optional

from langchain_core.messages import HumanMessage
from langgraph.graph import MessagesState
from langgraph.checkpoint.memory import MemorySaver
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from langchain_core.load import dumpd
from psycopg_pool import AsyncConnectionPool
from datetime import datetime, timezone

from pathlib import Path

from dotenv import load_dotenv
import json
import importlib
import os
import logging

logger = logging.getLogger(__name__)


#: Content block types that are the assistant's actual reply. Everything else in
#: a provider content list — reasoning, and every Responses-API item type — is
#: either shown through its own channel or is not for the user at all.
_UI_TEXT_BLOCK_TYPES = ("text", "text_delta")


def ui_text_content(msg):
    """The content to put in a chat bubble for ``msg``.

    The streaming branch already reduced list content to text blocks; the three
    ``updates``-stream branches shipped ``msg.content`` verbatim, so a provider
    item could reach the browser as a bubble. That is how raw ``function_call``
    JSON showed up in the chat on the ChatGPT/Codex path (0.7.9) — the root
    cause was in ``message_invariants``, but this is the path it travelled.

    String content — the overwhelmingly common case — is returned untouched.
    """
    if not hasattr(msg, "content"):
        return str(msg)

    content = msg.content
    if not isinstance(content, list):
        return content

    return [
        b for b in content
        if isinstance(b, dict)
        and b.get("type") in _UI_TEXT_BLOCK_TYPES
        and not b.get("thought")
    ]


def plain_text_for_report(content) -> str:
    """Flatten UI content to readable text for ``report_message``.

    The report call was ``str(content)``, which on a list stored the Python repr
    — ``"[{'type': 'text', 'text': 'hi'}]"`` — making assistant content
    unreadable in /admin/message_annotations and in the eval miners. The UI
    payload stays a block list because the frontend expects that shape; only
    what we report is flattened.
    """
    if isinstance(content, list):
        return "\n\n".join(
            b["text"] for b in content
            if isinstance(b, dict) and isinstance(b.get("text"), str) and b["text"]
        )
    return content if isinstance(content, str) else str(content)

load_dotenv()

from typing import Any, Dict, TypedDict

# Model capabilities for multimodal content live in a shared module so the
# history-scrubbing middleware and this handler never drift apart.
from app.agents.leonardo.model_capabilities import (
    MODEL_CAPABILITIES,
    get_model_capabilities,
    get_file_category,
)
from app.agents.leonardo.model_policy import enabled_default_model, vision_allowed
from app.lib import app_images
# Byte caps for inbound frames. Without these, anything a client sends becomes
# unbounded LangGraph state — and therefore unbounded checkpoints and an
# uncompactable thread (SupportIncident #246).
from app.websocket.payload_limits import cap_message_text, cap_state_value
from app.websocket.error_text import chat_error_content, describe_exception

# Per-message ceiling applied by the `/compact` repair. A message bigger than a
# tenth of the whole context budget cannot be kept whatever we do with the rest.
MAX_TOKENS_PER_MESSAGE_ON_COMPACT = 15000

# Support contact surfaced to users when vision is disabled by the operator.
SUPPORT_EMAIL = "support@llamapress.ai"

# Shown when an answer arrives for a question the thread is no longer paused on
# (a stale card from an earlier turn, a second answer to an already-answered
# batch, a browser_command result that came back after the turn moved on). There
# is no interrupt left to hand the answer to, so resuming would run the graph
# with no input at all — which is the 400 this message replaces.
QUESTION_ALREADY_ANSWERED_MESSAGE = (
    "That question isn't waiting on an answer any more — the assistant has "
    "already moved on. Send your message in the chat box to continue."
)

# Attachment categories that require a vision model; gated by VISION_MODEL_ALLOWED.
_VISION_CATEGORIES = ("images", "video")
_IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".gif", ".webp")
_SPREADSHEET_EXTENSIONS = (".xlsx", ".xls", ".csv", ".xlsm", ".xlsb", ".xltx", ".xltm")

async def _report_tool_messages(*, messages, mothership, thread_id: str, agent_depth: int) -> None:
    """Report ToolMessage observations to the mothership.

    Called from the update-stream branch for every node update. Iterates the
    messages list and fires one report_message call per ToolMessage so the
    mothership can reconstruct full agent trajectories (action → observation).
    Sub-agent tool outputs are included (unlike assistant turns) but tagged
    with agent_depth so they can be filtered downstream.
    """
    from langchain_core.messages import ToolMessage as LCToolMessage
    for msg in messages:
        if not isinstance(msg, LCToolMessage):
            continue
        tool_call_id = getattr(msg, "tool_call_id", None)
        tool_name = getattr(msg, "name", None)
        await mothership.report_message(
            thread_id=thread_id,
            role="tool",
            content=str(msg.content),
            sent_at=datetime.now(timezone.utc).isoformat(),
            model=None,
            tool_call_id=tool_call_id,
            tool_calls=[{
                "name": tool_name,
                "tool_call_id": tool_call_id,
                "agent_depth": agent_depth,
            }],
        )


def _prepend_request_shape(exc: Exception, traceback_str: str) -> str:
    """Put the rejected request's SHAPE at the top of the reported traceback.

    A provider 400 arrives with ``'param': None`` and nothing else — 32
    occurrences on 7 boxes in 7 days for our own default model, and the
    mothership had no way to tell what was wrong with the request we sent.
    The shape is attached to the exception by
    ``message_invariants.log_bad_request_shape`` at the model-call boundary.

    It goes FIRST because ``report_error`` truncates the traceback at 5000
    characters, and it carries no message content — roles, content kinds, block
    types, tool-call pairing and sizes only.
    """
    shape = getattr(exc, "llamabot_request_shape", None)
    if not shape:
        return traceback_str
    try:
        import json as _json
        rendered = _json.dumps(shape, default=str)[:3000]
    except Exception:  # noqa: BLE001
        return traceback_str
    return f"[llamabot request shape]\n{rendered}\n\n{traceback_str}"


def _without_view_image_tail(messages):
    """Drop the picture message view_image appends after its ToolMessage (LP-44).

    The stream skips an update that ends in a human message (a queued user message,
    already on screen). view_image's picture is a human message too, and without
    this its tool row vanished from the live chat.
    """
    messages = list(messages or [])
    while messages and getattr(messages[-1], "type", None) == "human" \
            and (getattr(messages[-1], "additional_kwargs", None) or {}).get("view_image"):
        messages.pop()
    return messages


def _is_human_message_chunk(chunk) -> bool:
    """A user message re-emitted on the "messages" stream (added mid-turn by
    QueuedMessagesMiddleware). The browser already shows it; don't send it back."""
    try:
        return getattr(chunk[2][0], "type", None) == "human"
    except (IndexError, TypeError, KeyError):
        return False


class RequestHandler:
    def __init__(self, app: FastAPI):
        self.locks: Dict[int, Lock] = {}
        self.app = app
    
    @staticmethod
    def _repair_as_node(app):
        """A real graph node to attribute the repair write to.

        Without this, `aupdate_state` defaults `as_node` to whatever wrote the
        last checkpoint — and when that was summarization, the name it finds is
        `RailsSummarizationMiddleware.before_model`, a middleware HOOK, not a
        node. LangGraph raises `KeyError` looking it up and the repair is
        rejected. It is caught as non-fatal, so a thread whose last write came
        from summarization has silently never been repairable: in 24 hours of
        mothership logs the repair fired 5 times in one 20-minute window and
        succeeded exactly once.

        `tools` is the right attribution: the repair's whole job is to answer
        dangling tool_calls, so the model should run next, which is precisely the
        edge out of the tools node. Every agent shape here has one (`create_agent`
        builds `model`/`tools`; the raw graphs build `<agent>`/`tools`). Falling
        back to any real node still beats a hook name, and `None` restores the old
        default behavior rather than inventing an error.
        """
        try:
            nodes = list(app.get_graph().nodes)
        except Exception as e:
            logger.warning(f"Could not read graph nodes for repair attribution: {e}")
            return None
        if "tools" in nodes:
            return "tools"
        real = [n for n in nodes if not str(n).startswith("__")]
        return real[0] if real else None

    WEDGED_THREAD_MESSAGE = (
        "⚠️ This conversation has gotten too large to work in — I had to compact "
        "it several times during that turn, so some earlier context is gone and "
        "answers will keep getting thinner. Please start a new chat. If you need "
        "to carry something over, ask me to summarize where we got to first."
    )

    async def _warn_if_model_substituted(self, message: dict, websocket: WebSocket) -> None:
        """Tell the user when their turn will not run on the model they picked.

        ``get_llm`` swaps a policy-disabled model for the box default, and until
        now did it silently: the dropdown went on showing the user's choice while
        every turn ran on something else, and the only trace was a WARNING in the
        container log. That is indistinguishable from "the model I picked is
        answering me" — a user chose a newly-added model, got answers from the
        fleet default, and had no way to see why.

        Sent before the run starts, through the same sink as every other frame,
        so it inherits thread_id/seq stamping and replay-on-reattach.

        Best-effort: a notice is never worth failing the turn it describes.
        """
        try:
            requested = (message or {}).get("llm_model")
            if not requested:
                return
            # The offline e2e model bypasses the policy gate inside get_llm, so
            # the policy's opinion about it is not what actually happens.
            if requested == "fake-llm" and os.getenv(
                "LLAMABOT_ENABLE_FAKE_LLM", ""
            ).lower() == "true":
                return

            from app.agents.leonardo.model_policy import (
                canonical_model_name,
                effective_model,
            )

            actual = effective_model(requested)
            # A renamed id (an old saved pick) running on its replacement is not
            # a substitution the user needs warning about.
            if actual in (requested, canonical_model_name(requested)):
                return
            if not self._is_websocket_open(websocket):
                return
            logger.info(
                "Telling the user their turn runs on %r, not the %r they selected.",
                actual, requested,
            )
            await websocket.send_json({
                "type": "model_substituted",
                "requested": requested,
                "effective": actual,
                # Same frame now also carries a mid-turn failure fallback (see
                # DynamicModelMiddleware). The banner words the two differently,
                # so it has to be told which one it is rather than guessing.
                "reason": "policy",
            })
        except Exception as e:
            logger.warning("Could not report a model substitution to the user: %s", e)

    async def _warn_if_thread_is_wedged(self, turn, websocket: WebSocket) -> None:
        """Tell the user in chat when a turn spent itself compacting.

        Before this, the customer's only signal was that nothing happened: the
        2026-08-13 incident ran 18 minutes and 22 compactions with no text, no
        tool calls and no log line, and the only escape from a wedged thread is
        starting a new one — which we never told them.

        Best-effort: a warning is never worth failing a turn that otherwise
        succeeded.
        """
        try:
            if turn is None or not turn.thread_is_wedged():
                return
            if not self._is_websocket_open(websocket):
                return
            logger.error(
                "Thread %s compacted %d times in one turn — warning the user that the "
                "conversation has outgrown its context.",
                turn.thread_id, turn.compaction_count,
            )
            await websocket.send_json({
                "type": "system_message",
                "content": self.WEDGED_THREAD_MESSAGE,
                "thread_id": turn.thread_id,
            })
        except Exception as e:
            logger.warning("Could not warn the user about a wedged thread: %s", e)

    def _report_turn_metrics(self, turn, started_at: float, message: dict) -> None:
        """Fire-and-forget the end-of-turn performance rollup.

        Called from a ``finally`` so errored and cancelled turns are reported
        too — those are exactly the slow ones users complain about, and a
        rollup that only covered clean turns would show the fleet at its best.

        Synchronous and non-awaiting by design: the user already has their
        answer, so this must add nothing to the turn's wall clock.
        """
        try:
            mothership = getattr(self.app.state, "mothership_client", None)
            if mothership is None:
                return

            import time as _time

            metrics = turn.snapshot(total_ms=(_time.monotonic() - started_at) * 1000.0)
            try:
                from app.routers.api import get_container_version
                version = get_container_version()
            except Exception:
                version = None

            asyncio.create_task(mothership.report_turn_metrics(
                thread_id=str((message or {}).get("thread_id", "")),
                metrics=metrics,
                agent_mode=(message or {}).get("agent_name"),
                model=(message or {}).get("llm_model"),
                llamabot_version=version,
                occurred_at=datetime.now(timezone.utc).isoformat(),
            ))
            logger.info(
                "turn metrics: total=%sms ttft=%sms model=%sms tool=%sms overhead=%sms "
                "tok/s=%s input_tokens=%s",
                metrics.get("total_ms"), metrics.get("ttft_ms"), metrics.get("model_ms"),
                metrics.get("tool_ms"), metrics.get("overhead_ms"),
                metrics.get("tokens_per_second"), metrics.get("input_tokens"),
            )
        except Exception as e:  # noqa: BLE001 - telemetry must never mask the turn's own outcome
            logger.debug(f"turn metrics reporting failed (non-fatal): {e}")

    async def _report_error_to_mothership(self, exc: Exception, message: dict, *, recovered: bool = False) -> None:
        """Best-effort: surface an end-user-facing error to the mothership.

        Fire-and-forget telemetry (see docs/dev/error_telemetry.md). This closes
        the visibility gap — the LlamaPress team learns an end user hit an error,
        with the model / agent_mode / version needed to triage it, instead of the
        trace dying in one instance's stdout. Never raises: a reporting failure
        must never worsen the error the user already saw. ``recovered`` marks
        whether a later rung (the graceful floor) still answered the user.
        """
        try:
            mothership = getattr(self.app.state, "mothership_client", None)
            if not mothership:
                return
            import traceback as _tb
            import hashlib
            from datetime import datetime, timezone

            error_class = type(exc).__name__
            agent_mode = (message or {}).get("agent_name")
            first_line = (str(exc).splitlines() or [""])[0]
            fingerprint = hashlib.md5(
                f"{error_class}|{first_line[:160]}|{agent_mode}".encode("utf-8", "replace")
            ).hexdigest()
            try:
                from app.routers.api import get_container_version
                version = get_container_version()
            except Exception:
                version = None

            await mothership.report_error(
                thread_id=(message or {}).get("thread_id"),
                error_class=error_class,
                # A message-less exception (httpx.ReadError) lands in the
                # dashboard's "Sample message" column as an empty cell, which
                # reads as "no information" rather than "this error has no text".
                # The fingerprint above deliberately still hashes the RAW first
                # line — changing that input would re-fingerprint every existing
                # incident and split its history in two.
                error_message=describe_exception(exc),
                traceback_str=_prepend_request_shape(exc, _tb.format_exc()),
                agent_mode=agent_mode,
                model=(message or {}).get("llm_model"),
                llamabot_version=version,
                occurred_at=datetime.now(timezone.utc).isoformat(),
                fingerprint=fingerprint,
                recovered=recovered,
            )
        except Exception as report_exc:
            logger.warning(f"Failed to report error to mothership (non-fatal): {report_exc}")

    def _get_lock(self, websocket) -> Lock:
        """Get or create a lock for a run.

        A background run is driven through a RunSink (which carries a
        ``thread_id``), so key the lock by thread there — this serializes turns
        for the same thread regardless of which connection drove them. For a raw
        websocket (legacy / direct calls) fall back to per-connection keying.
        """
        thread_id = getattr(websocket, "thread_id", None)
        key = ("thread", str(thread_id)) if thread_id is not None else id(websocket)
        if key not in self.locks:
            self.locks[key] = Lock()
        return self.locks[key]

    def _run_manager(self):
        """The shared app-level RunManager (lazily created)."""
        rm = getattr(self.app.state, "run_manager", None)
        if rm is None:
            from app.websocket.run_manager import RunManager
            rm = RunManager()
            self.app.state.run_manager = rm
        return rm

    async def start_chat_run(self, message: dict, websocket: WebSocket):
        """Start a chat turn as a background run, decoupled from the live socket.

        The run is owned by the per-thread RunManager, not the connection, so it
        survives a disconnect; the socket is attached as a live subscriber. A
        message sent while the thread is mid-turn is QUEUED, never a cancel: the
        running agent reads it before its next model call (QueuedMessagesMiddleware),
        or it starts the next turn. Only Stop cancels.
        """
        from app.websocket.run_manager import QueuedMessage

        thread_id = str(message.get("thread_id"))
        status = await self._run_manager().submit(
            thread_id, QueuedMessage(dict(message)), self._queued_run_factory, websocket,
        )
        if status == "queued":
            logger.info(f"Queued mid-turn message on thread {thread_id} (run left running)")
            await self._offer_to_stop_running_tool(thread_id, websocket)

    async def _offer_to_stop_running_tool(self, thread_id: str, websocket) -> None:
        """LP-58: a message arrived while a step runs — say so, and offer Stop.

        Before this the message just queued behind the tool, and a hung test
        suite meant it waited forever. Counts as a nudge for the stall report.
        """
        from app.lib import chat_stall

        try:
            chat_stall.note_user_message(thread_id)
            step = chat_stall.current_step(thread_id)
            if step is None or step.kind != "tool" or step.elapsed() < 10:
                return
            frame = chat_stall.status_frame(step)
            frame.update({"type": "step_busy", "elapsed_s": int(step.elapsed())})
            await websocket.send_json(frame)
        except Exception as e:  # noqa: BLE001 - a notice never fails a message
            logger.debug("could not offer to stop the running tool: %s", e)

    def _queued_run_factory(self, items: list):
        """Build the run for queued messages: one turn carrying all of them.

        The newest frame supplies agent/model/settings; the texts are joined in
        the order sent and attachments carried over. Research results queued
        alone run as a notification turn (no paywall, not reported as typed).
        """
        frames = [item.frame for item in items]
        message = dict(frames[-1])
        if len(frames) > 1:
            message["message"] = "\n\n".join(
                str(f.get("message", "")) for f in frames if f.get("message")
            )
            attachments = [a for f in frames for a in (f.get("attachments") or [])]
            if attachments:
                message["attachments"] = attachments
        task_notification = all(item.notification for item in items)

        async def factory(sink):
            await self.handle_request(message, sink, task_notification=task_notification)

        return factory

    def _install_turn_channels(self, frame: dict) -> None:
        """Per-turn: the inbox (mid-turn messages), the background launcher, and
        the writer gate (file edits wait for a running coding task)."""
        thread_id = str(frame.get("thread_id", ""))
        # The backup model picked in the chat (LP-21); absent = Automatic.
        start_turn_backup_model(frame.get("backup_model"))
        start_turn_inbox(lambda: self._drain_queued_messages(thread_id))
        start_background_launcher(self._background_launcher(frame))
        start_writer_gate(self._run_manager().wait_for_writers)

    def _drain_queued_messages(self, thread_id: str) -> list:
        """Turn the thread's queued frames into HumanMessages for the running agent."""
        messages = []
        for item in self._run_manager().drain(thread_id):
            kwargs = {"task_notification": True} if item.notification else {}
            messages.append(HumanMessage(
                content=self._build_message_content(item.frame), additional_kwargs=kwargs,
            ))
            if not item.notification:
                self._report_user_message(item.frame)
        return messages

    def _background_launcher(self, origin: dict):
        """The launcher delegate_research / delegate_task use to run in the background.

        ``work`` is ``async () -> str``. When it finishes, its text is pushed back
        to the thread as a task-notification message — a new turn, or queued
        behind the running one. Returns the task id, or None at the thread's cap
        (the tool then runs inline).
        """
        from app.websocket.run_manager import QueuedMessage

        thread_id = str(origin.get("thread_id"))
        run_manager = self._run_manager()
        # The turn that delivers results runs on the same agent/model/settings
        # as the one that asked; the user's text and attachments do not carry.
        base = {k: v for k, v in origin.items()
                if k not in ("message", "attachments", "client_message_id", "debug_info")}

        def launch(*, kind: str, label: str, work):
            task_id = None

            async def job():
                try:
                    findings = await work()
                except asyncio.CancelledError:
                    raise
                except Exception as e:  # noqa: BLE001 - the agent still hears back
                    logger.exception(f"Background {kind} {task_id} failed")
                    findings = f"[{kind.upper()} FAILED]\n\nError: {describe_exception(e)}"
                what = ("This is its report of what it changed — tell the user."
                        if kind == "coding" else
                        "These are its findings — use them to answer the user.")
                note = (
                    f"<task-notification>\n{label} {task_id} finished. {what}\n\n"
                    f"{findings}\n</task-notification>"
                )
                await run_manager.submit(
                    thread_id, QueuedMessage({**base, "message": note}, notification=True),
                    self._queued_run_factory,
                )

            task_id = run_manager.start_background(thread_id, job, kind=kind, label=label)
            return task_id

        return launch

    def _report_user_message(self, incoming_message: dict) -> None:
        """Report a user message to the mothership (counts + history). Fire and forget."""
        mothership = getattr(self.app.state, "mothership_client", None)
        if mothership is None:
            return

        async def _report_user_and_cache_paywall():
            result = await mothership.report_message(
                thread_id=str(incoming_message.get("thread_id", "")),
                role="user",
                content=str(incoming_message.get("message", "")),
                sent_at=datetime.now(timezone.utc).isoformat(),
                # So the mothership can leave customer-paid (own ChatGPT)
                # turns out of the daily message count.
                model=self._reported_user_model(incoming_message),
            )
            # Only role="user" responses carry paywall fields. plan/resets_at
            # come back on ALLOWED turns too, so the card already knows which
            # plan it is talking to by the time the block lands.
            if result and "allowed_next" in result:
                self.app.state.paywall_credits = {
                    "allowed_next": result.get("allowed_next"),
                    "messages_remaining": result.get("messages_remaining"),
                    **self._paywall_context(result),
                }
                logger.info(f"paywall cache updated: {self.app.state.paywall_credits}")

        try:
            asyncio.get_running_loop().create_task(_report_user_and_cache_paywall())
        except RuntimeError:
            logger.debug("No running loop; user message not reported")

    async def start_resume_run(self, response_message: dict, websocket: WebSocket, kind: str):
        """Resume after an approval/question answer as a background run."""
        thread_id = str(response_message.get("thread_id"))

        if kind == "approval":
            async def factory(sink):
                await self.handle_approval_response(response_message, sink)
        else:
            async def factory(sink):
                await self.handle_question_response(response_message, sink)

        await self._run_manager().start(thread_id, factory, websocket)

    def _is_websocket_open(self, websocket: WebSocket) -> bool:
        """Check if the WebSocket connection is still open"""
        return websocket.client_state == WebSocketState.CONNECTED

    async def _forward_custom_stream_chunk(self, chunk, websocket: WebSocket) -> bool:
        """Forward supported LangGraph custom events to the browser.

        Returns True when ``chunk`` was a custom stream item, even if its payload
        was intentionally ignored. This keeps custom events out of message/update
        handling while limiting the browser protocol to known event types.
        """
        is_custom = isinstance(chunk, tuple) and len(chunk) == 3 and chunk[1] == "custom"
        if not is_custom:
            return False

        payload = chunk[2]
        if (
            isinstance(payload, dict)
            and payload.get("type") == "delegation_progress"
            and self._is_websocket_open(websocket)
        ):
            await websocket.send_json(payload)
        return True

    # Interrupt types raised by "ask the user" tools whose interrupt() expects a plain
    # text answer (which the tool wraps into a ToolMessage). A normal chat message sent
    # while one of these is pending should resume the interrupt with that text — NOT be
    # appended as a new HumanMessage ahead of the unanswered tool call.
    #
    # "browser_command" is deliberately NOT listed: its interrupt is answered by the
    # frontend programmatically, so user chat text must never be fed in as a fake
    # browser result. A user message while one is pending instead goes through
    # _repair_thread_state_if_needed, which cancels the dangling tool call cleanly.
    _QUESTION_INTERRUPT_TYPES = ("user_question", "uiux_question")

    async def _pending_question_interrupt(self, app, config):
        """Return the interrupt payload if the thread is paused on a question-type
        interrupt (ask_user_question / ask_user_uiux_question), else None.

        Used to detect the "user typed in the main chat box instead of answering the
        inline ask_user_question control" case so we can route their text in as the
        tool answer. Approval (HITL) interrupts expect structured decisions, not free
        text, so they are intentionally excluded. Never raises — a state-read failure
        falls through to the normal request path.
        """
        try:
            state_snapshot = await app.aget_state(config)
        except Exception as e:
            logger.warning(f"Could not read state for pending-interrupt check: {e}")
            return None

        for task in getattr(state_snapshot, "tasks", None) or []:
            for intr in getattr(task, "interrupts", None) or []:
                value = getattr(intr, "value", None)
                if isinstance(value, dict) and value.get("type") in self._QUESTION_INTERRUPT_TYPES:
                    return value
        return None

    @staticmethod
    def _snapshot_has_pending_interrupt(state_snapshot) -> bool:
        """True if the graph is paused inside an `interrupt()` on this snapshot.

        Same source `_pending_question_interrupt` reads, but for ANY interrupt
        type — a paused graph is a paused graph regardless of what it is waiting
        for.
        """
        for task in getattr(state_snapshot, "tasks", None) or []:
            if getattr(task, "interrupts", None):
                return True
        return False

    async def _thread_is_still_paused(self, app, config) -> bool:
        """Is there an interrupt on this thread for `Command(resume=...)` to answer?

        `Command(resume=...)` only means something while the graph is paused. Send
        one to a thread that has moved on and LangGraph re-enters the graph with
        no input, which reaches the provider as an empty history and comes back as
        `400 ... "messages" must contain at least one message with role "user" or
        "tool"` — the error the user sees as "Error resuming after question"
        (feedback #52 on leo-rozeze, 14 Sep 2026: two questions in one turn, the
        second answered 75s later against a thread with no interrupt left).

        A failed read is NOT evidence that the thread moved on, so it answers True
        and lets the resume go ahead exactly as it did before this check existed.
        """
        try:
            state_snapshot = await app.aget_state(config)
        except Exception as e:  # noqa: BLE001
            logger.warning(f"Could not read state before resuming; resuming anyway: {e}")
            return True
        return self._snapshot_has_pending_interrupt(state_snapshot)

    async def _replace_stale_question_answer(self, app, config, answer) -> None:
        """Make sure a question card is resumed with THIS answer, not an old one.

        When `interrupt()` takes an answer, LangGraph saves it against the paused
        task at once. If the run is then cancelled before the tool step is saved
        (RunManager cancels the running turn when a new message arrives), the
        thread stays paused on the same card with the old answer attached, and
        every later `Command(resume=...)` gets the OLD answer back — a resume keyed
        by interrupt id doesn't help, LangGraph appends it after the saved one.
        Seen on leo-lanupa (0.7.12): one card answered three times with the same
        stale text, the last in reply to a different message typed minutes later.

        So overwrite the saved answer on every paused question task before
        resuming. Never raises — on failure the resume goes ahead as before.
        """
        from langgraph._internal._constants import NULL_TASK_ID, RESUME

        try:
            state_snapshot = await app.aget_state(config)
            question_task_ids = {
                task.id
                for task in state_snapshot.tasks or []
                for intr in task.interrupts or []
                if isinstance(intr.value, dict)
                and intr.value.get("type") in self._QUESTION_INTERRUPT_TYPES
            }
            if not question_task_ids:
                return
            checkpoint = await app.checkpointer.aget_tuple(state_snapshot.config)
            stale_task_ids = {
                task_id
                for task_id, channel, _ in (checkpoint.pending_writes or [])
                if channel == RESUME and task_id != NULL_TASK_ID
            } & question_task_ids
            for task_id in stale_task_ids:
                logger.warning(
                    "Question on thread %s still holds an answer from a cancelled run; "
                    "replacing it with the new answer before resuming.",
                    config["configurable"].get("thread_id"),
                )
                await app.checkpointer.aput_writes(
                    state_snapshot.config, [(RESUME, [answer])], task_id,
                )
        except Exception as e:  # noqa: BLE001
            logger.warning(f"Could not check for a stale question answer: {e}")

    @staticmethod
    def _normalize_messages(raw):
        """Return a plain message list from a possibly DeltaChannel-wrapped value.

        DeltaChannel-backed `messages` can surface as a `_DeltaSnapshot` whose
        actual list lives at `.value` (seen on production thread c77fce95,
        SupportIncident #106) instead of a resolved list. Scanning that object
        directly would silently see zero messages and skip a needed repair, or
        crash. Unwrap `.value` when present; otherwise pass the list through.
        """
        if raw is None:
            return []
        # `_DeltaSnapshot` is a NamedTuple (a `tuple` subclass) whose real message
        # list lives at `.value`, so this check MUST come before the list/tuple
        # coercion below — `isinstance(snapshot, tuple)` is True and would
        # otherwise wrap the whole snapshot into a one-element list.
        if not isinstance(raw, list) and hasattr(raw, "value"):
            return list(raw.value) if raw.value is not None else []
        return list(raw) if isinstance(raw, (list, tuple)) else raw

    async def _repair_thread_state_if_needed(
        self, app, config, *, preserve_pending_interrupts: bool = True,
    ):
        """
        Detect and repair two shapes of corrupted thread state that violate
        the LLM contract `every tool message must follow an assistant message
        with matching tool_calls`:

        (A) Orphan ToolMessage — a ToolMessage with no preceding AIMessage
            whose tool_calls include its tool_call_id. Cause: prior repair
            or summarization dropped the anchoring AIMessage but left the
            ToolMessage. Fix: RemoveMessage the orphan.

        (B) Dangling tool_calls — an AIMessage with tool_calls that have no
            corresponding following ToolMessage. Cause: task cancelled
            mid-tool-execution, or the model emitted a call whose arguments JSON
            did not parse (`invalid_tool_calls`) — no executor ever runs it, so
            nothing ever answers it. Fix: append synthetic "[Cancelled]"
            ToolMessages, and ONLY when the dangling AIMessage is the trailing
            one (see below).

        This layer is a backstop, not the primary defence. The primary one is
        `repair_orphaned_tool_calls_in_messages` /
        `RepairOrphanedToolCallsMiddleware`, which rebuilds the outgoing message
        list on EVERY model call for all 11 Leonardo graphs and persists nothing.

        Why this layer must stay narrow: state updates go through `add_messages`,
        which can only APPEND. So a state write can only produce a correctly
        positioned ToolMessage when the dangling AIMessage is at the END of the
        thread. It used to buy that adjacency everywhere else by deleting every
        message after the offending AIMessage — which silently destroyed the rest
        of the user's conversation over a single stale tool_call. It no longer
        does: a dangling call with live history after it is left to the
        request-time layer, which places the placeholder correctly and throws
        nothing away.

        Both passes scan `emitted_tool_calls` — what the serializer actually puts
        on the wire (tool_calls + invalid_tool_calls) — not just the executable
        `tool_calls`. Using the latter would both miss shape B for a malformed
        call AND make pass A delete the synthetic ToolMessage that answers it,
        re-bricking the thread on the next turn.

        Both fixes are applied in a single aupdate_state call.

        `preserve_pending_interrupts` (default True) is the safety guard: when
        the graph is paused inside an `interrupt()`, the waiting tool_call has no
        ToolMessage yet BY DESIGN — that is the pause, not corruption. Repairing
        it writes state that supersedes the pending interrupt, so the
        `Command(resume=...)` that follows lands on a thread with no interrupt
        and the user's answer is silently discarded (0.7.1 fleet-wide bug: every
        ask_user_question card click lost its answer and the agent re-asked).
        A paused graph is not corrupted, so we do nothing and let the resume run.

        Pass False only where abandoning the pause is the intent — the main-chat
        path, where a user message arriving during a `browser_command` interrupt
        must cancel that tool_call cleanly (its answer can only come from the
        frontend, never from chat text). See the `_QUESTION_INTERRUPT_TYPES`
        comment above.
        """
        from langchain_core.messages import AIMessage, ToolMessage as LCToolMessage
        from langchain_core.messages import RemoveMessage
        from app.agents.leonardo.agent_factory import emitted_tool_calls

        try:
            state_snapshot = await app.aget_state(config)
            if not state_snapshot or not state_snapshot.values:
                return

            # A graph paused on an interrupt is waiting, not broken. Any write
            # here would supersede that interrupt and throw away the resume value
            # the caller is about to deliver.
            if preserve_pending_interrupts and self._snapshot_has_pending_interrupt(state_snapshot):
                logger.info(
                    "Skipping thread state repair: graph is paused on a pending "
                    "interrupt (its unanswered tool_call is the pause, not corruption)."
                )
                return

            messages = self._normalize_messages(state_snapshot.values.get("messages", []))
            if not messages:
                return

            # Pass 1 (shape A): find orphan ToolMessages. Walk left-to-right
            # tracking the "open" set of tool_call_ids from the most recent
            # AIMessage. A ToolMessage whose tool_call_id is not in that set
            # has no anchor.
            orphan_msgs = []
            open_ids: set = set()
            for msg in messages:
                if isinstance(msg, AIMessage):
                    open_ids = {tc["id"] for tc in emitted_tool_calls(msg) if tc.get("id")}
                elif isinstance(msg, LCToolMessage):
                    tcid = getattr(msg, "tool_call_id", None)
                    if tcid in open_ids:
                        open_ids.discard(tcid)
                    else:
                        orphan_msgs.append(msg)

            # Pass 2 (shape B): find first AIMessage with dangling tool_calls.
            corrupted_index = None
            for i, msg in enumerate(messages):
                if not isinstance(msg, AIMessage):
                    continue
                tool_calls = emitted_tool_calls(msg)
                if not tool_calls:
                    continue
                # An id-less call cannot be answered by a ToolMessage at all, so
                # it is never "expected" here — the request-time repair strips it
                # from the outgoing payload instead.
                expected_ids = {tc["id"] for tc in tool_calls if tc.get("id")}
                if not expected_ids:
                    continue
                found_ids = set()
                for j in range(i + 1, len(messages)):
                    if isinstance(messages[j], LCToolMessage):
                        found_ids.add(getattr(messages[j], "tool_call_id", None))
                    elif isinstance(messages[j], AIMessage):
                        break
                if not expected_ids.issubset(found_ids):
                    corrupted_index = i
                    break

            # An append only lands adjacent to its AIMessage if nothing but that
            # call's own ToolMessages follows. Anything else (a later AIMessage,
            # a HumanMessage — i.e. the conversation moved on) is not repairable
            # from here without deleting it, so hand it to the request-time layer.
            if corrupted_index is not None and not all(
                isinstance(m, LCToolMessage) for m in messages[corrupted_index + 1:]
            ):
                logger.info(
                    f"Dangling tool_call at index {corrupted_index} has live history "
                    f"after it; leaving it to the request-time repair rather than "
                    f"deleting {len(messages) - corrupted_index - 1} message(s)."
                )
                corrupted_index = None

            if not orphan_msgs and corrupted_index is None:
                return

            remove_ops = []
            repair_messages = []

            # Shape A: RemoveMessage each orphan ToolMessage. This is a targeted
            # delete of a message that answers nothing — never a real result, and
            # never the surrounding conversation. The request-time layer also
            # drops these from the outgoing payload, so this is belt-and-braces
            # rather than the thing standing between the user and a 400.
            if orphan_msgs:
                logger.warning(
                    f"Corrupted thread state detected: {len(orphan_msgs)} orphan ToolMessage(s) "
                    f"with no anchoring AIMessage. Repairing..."
                )
                for m in orphan_msgs:
                    mid = getattr(m, "id", None)
                    if mid:
                        remove_ops.append(RemoveMessage(id=mid))

            # Shape B: append synthetic ToolMessages for the trailing AIMessage's
            # unanswered tool_calls. Nothing is deleted — the calls already
            # answered keep their real results, and the appended placeholders
            # complete the block.
            if corrupted_index is not None:
                corrupted_msg = messages[corrupted_index]
                answered_ids = {
                    getattr(m, "tool_call_id", None)
                    for m in messages[corrupted_index + 1:]
                }
                tool_calls = [
                    tc for tc in emitted_tool_calls(corrupted_msg)
                    if tc.get("id") and tc["id"] not in answered_ids
                ]
                logger.warning(
                    f"Corrupted thread state detected at message index {corrupted_index}: "
                    f"AIMessage with {len(tool_calls)} dangling tool_call(s). Repairing..."
                )
                for tc in tool_calls:
                    is_invalid = bool(tc.get("error")) or tc.get("type") == "invalid_tool_call"
                    repair_messages.append(LCToolMessage(
                        content=(
                            "[Cancelled] Tool call was not executed — its arguments "
                            "were not valid JSON (often a response cut off at the "
                            "token limit mid-call)."
                        ) if is_invalid else
                        "[Cancelled] Tool execution was interrupted before completion.",
                        tool_call_id=tc["id"],
                        name=tc.get("name", "unknown"),
                    ))

            update_messages = remove_ops + repair_messages
            await app.aupdate_state(
                config, {"messages": update_messages}, as_node=self._repair_as_node(app),
            )
            logger.info(
                f"Thread state repaired: removed {len(remove_ops)} message(s) "
                f"({len(orphan_msgs)} orphan(s) + others), "
                f"injected {len(repair_messages)} synthetic ToolMessage(s)"
            )

        except Exception as e:
            logger.warning(f"Thread state repair check failed (non-fatal): {e}")

    async def _check_instance_lock_or_block(self, websocket: WebSocket) -> bool:
        """Sleep-lock gate. Returns True if the message should be dropped.

        Reads the auth DB directly (one tiny query per user message, next to an
        LLM turn) so there is no cache to go stale between the mothership's POST
        and the next message. Fails OPEN: a down auth DB must never lock a paying
        user out of their own Leo.
        """
        try:
            from sqlmodel import Session

            from app.db import engine
            from app.services.instance_lock import get_lock_state

            with Session(engine) as session:
                state = get_lock_state(session)
        except Exception as e:
            logger.warning(f"instance lock check failed, allowing message: {e}")
            return False

        if not state.get("locked"):
            return False

        logger.info("instance lock: message BLOCKED (instance is sleeping)")
        if self._is_websocket_open(websocket):
            await websocket.send_json({"type": "instance_locked", **state})
        return True

    @staticmethod
    def _paywall_context(*sources: dict) -> dict:
        """The paywall fields that shape the card, from the first source that has them.

        ``block_reason`` (``message_limit`` | ``spend_limit``), ``plan``
        (``free``/``starter``/``pro``/``business``) and ``resets_at`` (ISO 8601
        carrying the customer's OWN UTC offset, so the box can render a local
        time without knowing their timezone).

        Every key is omitted when no source carries it — an older mothership
        sends none of them, and the browser's fallbacks are today's behaviour.
        Nothing here is inferred on the box: the per-plan caps are not published,
        and the daily window resets on the user's local day, which only the
        mothership can resolve.
        """
        out = {}
        for key in ("block_reason", "plan", "resets_at"):
            for source in sources:
                value = (source or {}).get(key)
                if value is not None:
                    out[key] = value
                    break
        return out

    @staticmethod
    def _chatgpt_is_a_way_out() -> bool:
        """True when policy lets this box run any ChatGPT-plan model. Never raises."""
        try:
            from app.agents.leonardo import customer_paid
            from app.agents.leonardo.model_policy import is_model_enabled

            return any(is_model_enabled(m) for m in customer_paid.chatgpt_models())
        except Exception as e:  # noqa: BLE001 - the card just loses one button
            logger.warning(f"Could not resolve ChatGPT availability for the paywall card: {e}")
            return False

    def _paywall_exempts(self, incoming_message: dict) -> bool:
        """A blocked customer may always keep going on their own ChatGPT plan.

        Darren, 2026-09-23. Only when the cache already says blocked (otherwise the
        gate lets the turn through anyway) and only for a ChatGPT model policy
        allows. The turn is then pinned to the customer's plan, so it cannot fall
        back to anything we pay for — see app/agents/leonardo/customer_paid.py.
        """
        if os.getenv("PAYWALL_ENABLED", "false").lower() != "true":
            return False
        credits = getattr(self.app.state, "paywall_credits", {}) or {}
        if credits.get("allowed_next") is not False:
            return False
        try:
            from app.agents.leonardo import customer_paid
            from app.agents.leonardo.model_policy import is_model_enabled

            requested = (incoming_message or {}).get("llm_model")
            return customer_paid.is_chatgpt_model(requested) and is_model_enabled(requested)
        except Exception as e:  # noqa: BLE001 - fall back to the normal gate
            logger.warning(f"paywall gate: could not evaluate the ChatGPT exemption: {e}")
            return False

    async def _paywall_blocks_turn(self, incoming_message: dict, websocket: WebSocket) -> bool:
        """The paywall gate for one turn, including the own-ChatGPT exemption."""
        if self._paywall_exempts(incoming_message):
            from app.agents.leonardo import customer_paid

            customer_paid.start_customer_paid_turn()
            logger.info("paywall gate: blocked, but the turn runs on the customer's own ChatGPT plan -> ALLOW")
            return False
        return await self._check_paywall_or_block(websocket)

    async def _check_paywall_or_block(self, websocket: WebSocket) -> bool:
        """
        Per-instance paywall gate. Returns True if the message should be blocked
        (a paywall_hit was sent to the websocket); False if it should proceed.

        Fast path: cached state says allowed (or cache empty) -> return False, no network.
        Slow path: cached state says blocked -> recheck mothership (the "user just paid"
        recovery path). Fail-open on any mothership error.
        """
        paywall_enabled = os.getenv("PAYWALL_ENABLED", "false").lower() == "true"
        logger.info(f"paywall gate: PAYWALL_ENABLED={paywall_enabled}")
        if not paywall_enabled:
            return False

        credits = getattr(self.app.state, "paywall_credits", {}) or {}
        logger.info(f"paywall gate: cache state={credits}")

        # Cold start (no cache yet) or cached allowed -> fast path, allow.
        if credits.get("allowed_next") is not False:
            logger.info("paywall gate: cache allows (or empty), fast path -> ALLOW")
            return False

        # Cached blocked -> recheck mothership.
        mothership = getattr(self.app.state, "mothership_client", None)
        if mothership is None:
            logger.info("paywall gate: no mothership client -> ALLOW (fail-open)")
            return False

        logger.info("paywall gate: cache blocked, calling check_paywall...")
        recheck = await mothership.check_paywall()
        logger.info(f"paywall gate: recheck returned {recheck}")
        if recheck is None:
            logger.info("paywall gate: recheck failed -> ALLOW (fail-open)")
            return False

        if recheck.get("allowed"):
            self.app.state.paywall_credits = {
                "allowed_next": True,
                "messages_remaining": recheck.get("messages_remaining"),
                **self._paywall_context(recheck, credits),
            }
            logger.info(f"paywall gate: recheck says allowed -> ALLOW, cache updated to {self.app.state.paywall_credits}")
            return False

        # Still blocked — refresh cache and notify frontend.
        messages_remaining = recheck.get("messages_remaining", 0)
        # Why the turn was blocked, and on which plan. The card's copy depends on
        # both: a spend ceiling is not a message count, and only a genuinely free
        # account may be told it is out of "free" messages.
        context = self._paywall_context(recheck, credits)
        self.app.state.paywall_credits = {
            "allowed_next": False,
            "messages_remaining": messages_remaining,
            **context,
        }
        logger.info(f"paywall gate: recheck confirms BLOCKED, sending paywall_hit (messages_remaining={messages_remaining}, {context})")
        if self._is_websocket_open(websocket):
            await websocket.send_json({
                "type": "paywall_hit",
                "messages_remaining": messages_remaining,
                # The card offers "Use your ChatGPT account" only when it would work.
                "chatgpt_available": self._chatgpt_is_a_way_out(),
                **context,
            })
        return True

    @staticmethod
    def _error_action(exc: BaseException) -> dict:
        """A button the chat can offer beside an error. Empty for ordinary errors."""
        from app.agents.leonardo.customer_paid import ChatGPTNotConnected

        if isinstance(exc, ChatGPTNotConnected):
            return {"action": "connect_chatgpt"}
        return {}

    @staticmethod
    def _reported_user_model(incoming_message: dict):
        """The model this user message will actually run on, or None. Never raises."""
        try:
            from app.agents.leonardo.model_policy import effective_model, enabled_default_model

            requested = (incoming_message or {}).get("llm_model")
            return effective_model(requested) if requested else enabled_default_model()
        except Exception:  # noqa: BLE001 - reporting must never fail the turn
            return None

    async def _handle_compact_command(self, message: dict, websocket: WebSocket) -> None:
        """Stream a context-window compaction through the same WS pipeline as a normal turn.

        Summarises everything older than the last 15 messages using the same model and
        prompt that SummarizationMiddleware uses automatically.  The summary streams back
        as AIMessageChunk events so the frontend shows a thinking shimmer and live text —
        identical to what the user sees when auto-summarization triggers in the middleware.
        After the checkpoint is updated the new (smaller) token count is sent so the
        context wheel refreshes immediately.
        """
        from app.agents.leonardo.llm_factory import make_summarization_model
        from app.agents.leonardo.rails_agent.nodes import SUMMARIZATION_PROMPT
        from app.agents.leonardo.summarization import truncate_oversized_messages
        from langchain.agents.middleware import SummarizationMiddleware
        from langchain_core.messages import RemoveMessage
        from langgraph.graph.message import REMOVE_ALL_MESSAGES
        from langchain_core.messages.utils import get_buffer_string

        thread_id = message.get('thread_id')
        agent_name = message.get('agent_name', 'rails_agent')

        async def _send(data: dict) -> None:
            if self._is_websocket_open(websocket):
                await websocket.send_json(data)

        try:
            graph = (
                self.app.state.compiled_graphs.get(agent_name)
                or self.app.state.compiled_graphs.get('rails_agent')
                or self.app.state.compiled_graphs.get('llamabot')
            )
            if not graph:
                await _send({"type": "AIMessageChunk", "content": "⚠️ No compiled graph available — try again after the server finishes starting."})
                await _send({"type": "end"})
                return

            config = {"configurable": {"thread_id": thread_id}}
            state_snapshot = await graph.aget_state(config=config)
            messages = list(state_snapshot.values.get("messages", []))
            keep_count = 15

            # Kick off the thinking shimmer immediately
            await _send({
                "type": "AIMessageChunk",
                "content": "",
                "thinking": [{"type": "thinking", "thinking": f"Compacting conversation… analysing {len(messages)} messages, keeping the last {keep_count}."}],
            })

            if len(messages) <= keep_count:
                await _send({"type": "AIMessageChunk", "content": f"Nothing to compact — only {len(messages)} messages in context (need more than {keep_count})."})
                await _send({"type": "end"})
                return

            model, token_counter, trim_tokens_to_summarize = make_summarization_model()

            middleware = SummarizationMiddleware(
                model=model,
                trigger=("tokens", 1),
                keep=("messages", keep_count),
                token_counter=token_counter,
                trim_tokens_to_summarize=trim_tokens_to_summarize,
                summary_prompt=SUMMARIZATION_PROMPT,
            )

            middleware._ensure_message_ids(messages)
            cutoff_index = middleware._determine_cutoff_index(messages)

            if cutoff_index <= 0:
                await _send({"type": "AIMessageChunk", "content": "Context is already compact — nothing to summarise."})
                await _send({"type": "end"})
                return

            messages_to_summarize, preserved_messages = middleware._partition_messages(messages, cutoff_index)

            # Build the prompt the same way SummarizationMiddleware does internally
            trimmed = middleware._trim_messages_for_summary(messages_to_summarize)
            formatted = get_buffer_string(trimmed, format="xml")
            prompt = middleware.summary_prompt.format(messages=formatted).rstrip()

            # Stream the summary as AIMessageChunk events
            full_summary = ""
            async for chunk in model.astream(prompt, config={"metadata": {"lc_source": "compact_command"}}):
                raw = chunk.content
                if isinstance(raw, str):
                    text = raw
                elif isinstance(raw, list):
                    text = "".join(
                        b.get("text", "") for b in raw
                        if isinstance(b, dict) and b.get("type") == "text"
                    )
                else:
                    text = ""
                if text:
                    full_summary += text
                    await _send({"type": "AIMessageChunk", "content": text})

            # Repair, not just compact: a single oversized message (a picked page
            # element, a pasted file) survives every summarization because it is
            # always in the preserved tail — which is exactly how a thread ends up
            # unable to get back under the trigger (SupportIncident #246). /compact
            # is the user's rescue lever, so it truncates those in place instead of
            # handing back a state that is still wedged.
            preserved_messages, repaired = truncate_oversized_messages(
                preserved_messages, MAX_TOKENS_PER_MESSAGE_ON_COMPACT, token_counter,
            )
            if repaired:
                await _send({
                    "type": "AIMessageChunk",
                    "content": (
                        f"\n\n_Also truncated {repaired} oversized message(s) that were too "
                        f"large to keep in context._"
                    ),
                })

            # Persist compacted state to the checkpoint
            new_messages = middleware._build_new_messages(full_summary)
            await graph.aupdate_state(config, {
                "messages": [
                    RemoveMessage(id=REMOVE_ALL_MESSAGES),
                    *new_messages,
                    *preserved_messages,
                ]
            })

            # Recount tokens so the context wheel updates without the user needing to send a message
            try:
                refreshed = await graph.aget_state(config=config)
                new_count = token_counter(list(refreshed.values.get("messages", [])))
            except Exception:
                new_count = 0

            logger.info(
                f"/compact: thread={thread_id} summarised={len(messages_to_summarize)} "
                f"kept={len(preserved_messages)} new_tokens≈{new_count}"
            )

            # Empty content chunk carrying the updated token count — updates the wheel
            await _send({
                "type": "AIMessageChunk",
                "content": "",
                "token_usage": {"input_tokens": new_count, "output_tokens": 0, "total_tokens": new_count},
            })
            await _send({"type": "end"})

        except Exception as e:
            logger.error(f"/compact failed: {e}", exc_info=True)
            await _send({"type": "AIMessageChunk", "content": f"\n\n⚠️ Compact failed: {e}"})
            await _send({"type": "end"})

    # This is a the main function that handles incoming WebSocket requests. This will build the LangGraph workflow, and invoke it from a checkpointed state.
    async def _end_turn_for_safety(self, stop: Exception, websocket: WebSocket) -> None:
        """A ZDR safety limit ended this turn. Tell the user plainly and finish normally."""
        logger.warning("Turn stopped by a safety limit")
        if self._is_websocket_open(websocket):
            await websocket.send_json({"type": "system_message", "content": str(stop)})
            await websocket.send_json({"type": "end"})

    async def _notify_if_tool_cap_hit(self, websocket: WebSocket) -> None:
        """A sub-agent can hit the cap and the parent still finish, so the turn never raises."""
        if tool_limits.cap_was_hit() and self._is_websocket_open(websocket):
            await websocket.send_json({"type": "system_message", "content": tool_limits.cap_message()})

    async def handle_request(self, incoming_message: dict, websocket: WebSocket, task_notification: bool = False):
        """Handle incoming WebSocket requests with proper locking and cancellation"""
        ws_id = id(websocket)
        lock = self._get_lock(websocket)

        self.app.state.timestamp = datetime.now(timezone.utc) # keep timestamp updated

        # Sleep lock — a locked instance accepts no new turns. Checked before the
        # paywall so a locked message never burns quota, and enforced here (not
        # just in the modal) so hiding the overlay in devtools buys nothing.
        if await self._check_instance_lock_or_block(websocket):
            return

        # Research results pushed back by the server are not something the user
        # typed: no paywall check, not counted, not reported as a user message.
        if not task_notification:
            # Paywall gate — must run before report_message so blocked messages
            # don't get counted against the user's quota. A blocked customer on their
            # own ChatGPT plan gets through, pinned to that plan for this turn.
            if await self._paywall_blocks_turn(incoming_message, websocket):
                return
            self._report_user_message(incoming_message)

        # /compact is a system operation — skip paywall and mothership reporting,
        # acquire the lock so it can't race with an active agent run.
        if incoming_message.get('message', '').strip() == '/compact':
            async with lock:
                await self._handle_compact_command(incoming_message, websocket)
            return

        tool_limits.start_turn()  # one budget per user input (LP-33)
        async with lock:
            # Say so up front if policy is about to run this turn on a different
            # model than the one selected in the dropdown.
            await self._warn_if_model_substituted(incoming_message, websocket)

            # Start performance accounting for this turn. Installed in the
            # async context BEFORE astream so the timing middleware inside
            # LangGraph's node tasks resolves to this same recorder (tasks
            # inherit a copy of the context). See app/lib/turn_metrics.py.
            import time as _time
            turn = start_turn(
                thread_id=str(incoming_message.get("thread_id", "")),
                agent_mode=incoming_message.get("agent_name"),
            )

            # Arm mid-turn Rails auto-recovery for this turn. Installed in the
            # same async context and for the same reason as start_turn above:
            # RailsErrorWatchMiddleware runs inside LangGraph's node tasks,
            # which inherit a copy of this context. A new user message always
            # gets a fresh repair budget. See docs/dev/rails_auto_recovery.md.
            start_error_watch(
                thread_id=str(incoming_message.get("thread_id", "")),
                agent_name=incoming_message.get("agent_name"),
                api_token=incoming_message.get("api_token"),
            )

            # Give the resilience ladder a way to speak. It runs inside
            # DynamicModelMiddleware, several layers below this socket, and was
            # completely silent: when a provider accepted requests and streamed
            # nothing (2026-08-26), the browser showed a spinning shimmer for ten
            # minutes and the customer's report was "no changes". Installed in
            # the same async context and for the same reason as the two above.
            # `websocket` here is the run's sink, so notices inherit thread_id
            # stamping and replay-on-reattach. See app/lib/turn_notices.py.
            start_turn_notices(websocket.send_json)

            # Messages the user sends while this turn runs are queued on the
            # thread; QueuedMessagesMiddleware drains them before each model
            # call. delegate_research hands its work to the thread's RunManager
            # through the launcher so this turn can end while research runs.
            # Same ContextVar pattern as the three above.
            self._install_turn_channels(incoming_message)
            turn_started_at = _time.monotonic()
            try:
                app, state, agent_config = self.get_langgraph_app_and_state(incoming_message)
                if task_notification and isinstance(state, dict):
                    # Saved flagged so history shows "Research finished", not
                    # the raw findings as if the user had typed them.
                    for msg in state.get("messages") or []:
                        if isinstance(msg, HumanMessage):
                            msg.additional_kwargs["task_notification"] = True

                if app is None:
                    # No agent_name on the frame (or a graph that did not build).
                    # This used to fall all the way through to app.astream and
                    # surface as `AttributeError: 'NoneType' object has no
                    # attribute 'astream'` — a stack trace where a message
                    # belongs. An *unknown* agent_name already raises a named
                    # KeyError from the registry lookup; a missing one did not.
                    logger.error(
                        "No graph to run: agent_name="
                        f"{incoming_message.get('agent_name')!r} thread="
                        f"{incoming_message.get('thread_id')!r}"
                    )
                    if self._is_websocket_open(websocket):
                        await websocket.send_json({
                            "type": "error",
                            "content": (
                                "No agent selected for this request "
                                "(missing 'agent_name'), so there was nothing to run."
                            ),
                        })
                    return

                # Default limits (can be overridden per-agent in langgraph.json)
                DEFAULT_RECURSION_LIMIT = 900

                # Get agent-specific limits or use defaults
                recursion_limit = agent_config.get("recursion_limit", DEFAULT_RECURSION_LIMIT)

                # Note: Message history management is now handled by SummarizationMiddleware
                # in each agent's middleware stack, which provides intelligent summarization
                # instead of naive message trimming.

                config = {
                    "configurable": {
                        "thread_id": f"{incoming_message.get('thread_id')}",
                        "origin": incoming_message.get('origin', ''),
                        "recursion_limit": recursion_limit
                    },
                    "recursion_limit": recursion_limit
                }

                # If the graph is paused on an ask_user_question / ask_user_uiux_question
                # interrupt and the user typed into the main chat box instead of using the
                # inline control, route their message in as the tool answer (resume). Appending
                # a normal HumanMessage ahead of the unanswered tool call violates the tool-call
                # protocol (assistant tool_calls must be followed by tool messages) and 400s the
                # next model call. See SupportIncident #106.
                from langgraph.types import Command
                pending_question = await self._pending_question_interrupt(app, config)
                if pending_question is not None and task_notification:
                    # Research results are not the answer to the card Leo is
                    # waiting on. Hold them; the turn that resumes after the
                    # user answers drains them before its next model call.
                    from app.websocket.run_manager import QueuedMessage
                    self._run_manager().requeue(
                        str(incoming_message.get("thread_id")),
                        QueuedMessage(dict(incoming_message), notification=True),
                    )
                    await websocket.send_json({"type": "end"})
                    return
                if pending_question is not None:
                    resume_value = incoming_message.get('message', '')
                    logger.info(
                        f"Main-chat message received while '{pending_question.get('type')}' interrupt "
                        f"pending on thread {incoming_message.get('thread_id')}; routing it as the tool answer."
                    )
                    await self._replace_stale_question_answer(app, config, resume_value)
                    stream_input = Command(resume=resume_value)
                else:
                    # Auto-repair corrupted thread state (dangling tool_calls without ToolMessages)
                    # This can happen when a previous task was cancelled mid-tool-execution.
                    #
                    # preserve_pending_interrupts=False: we already know no QUESTION
                    # interrupt is pending here, and a still-pending browser_command
                    # one must be cancelled — the user typed instead of letting the
                    # frontend answer it, so we abandon the pause deliberately and
                    # send their message as a normal turn.
                    await self._repair_thread_state_if_needed(
                        app, config, preserve_pending_interrupts=False,
                    )
                    stream_input = state

                async for chunk in app.astream(stream_input, config=config, stream_mode=["updates", "messages", "custom"], subgraphs=True):

                    # Layer 2: this loop runs inside a background run (RunManager)
                    # writing to a RunSink, NOT bound to the live socket. We do
                    # NOT abort when the browser drops — the run is the observer
                    # that drives the graph to completion (so no orphan
                    # ToolMessages) and every chunk is logged for replay when the
                    # client reconnects. `websocket` here is the sink, whose
                    # client_state is always CONNECTED. See run_manager.py.

                    # NOTE: In LangGraph 0.5, they introduced this "subgraphs" parameter, that changes the datashape if you set it to True.
                    # if subgraph=True, it returns a tuple with 3 elements, instead of 2 elements.
                    # the first element is the subgraph name, the second element is the streaming data type ["updates", "messages", "values"], and the third element is the actual metadata.

                    if await self._forward_custom_stream_chunk(chunk, websocket):
                        continue

                    is_this_chunk_an_llm_message = isinstance(chunk, tuple) and len(chunk) == 3 and chunk[1] == 'messages' and not _is_human_message_chunk(chunk)
                    is_this_chunk_an_update_stream_type = isinstance(chunk, tuple) and len(chunk) == 3 and chunk[1] == 'updates'
                    if logger.isEnabledFor(logging.DEBUG):
                        logger.debug(f"🍅🍅🍅 Chunk: {chunk}")
                    
                    # Extract agent depth from subgraph tuple
                    # chunk[0] is a tuple like () for main agent or ('tools:xxx',) for sub-agent
                    subgraph_tuple = chunk[0] if isinstance(chunk, tuple) and len(chunk) >= 1 else ()
                    agent_depth = len(subgraph_tuple)  # 0 = main agent, 1 = sub-agent, 2 = nested sub-agent
                    is_subagent = agent_depth > 0

                    if is_this_chunk_an_llm_message:
                        message_chunk_from_llm = chunk[2][0] #AIMessageChunk object -> https://python.langchain.com/api_reference/core/messages/langchain_core.messages.ai.AIMessageChunk.html
                        data_type = "AIMessageChunk"
                        base_message_as_dict = dumpd(chunk[2][0])["kwargs"]

                        # Content format varies by LLM provider:
                        # - OpenAI: content is a string ("Hello world")
                        # - Anthropic/Claude: content is a list of content blocks [{type: "text", text: "..."}]
                        # - Gemini: content is a list of content blocks [{type: "text", text: "..."}, {type: "image_url", ...}]
                        # - Thinking/Reasoning blocks: [{type: "thinking"/"reasoning", text/thinking: "..."}]
                        # - DeepSeek: reasoning_content in additional_kwargs (separate from content)
                        content = base_message_as_dict["content"]
                        if logger.isEnabledFor(logging.DEBUG):
                            True
                            # logger.debug(f"🍅 Content type: {type(content)}, Content: {content}")

                        # Separate thinking/reasoning content from regular text content
                        # This allows the frontend to display thinking in a dedicated area
                        thinking_content = None
                        text_content = content

                        # Check for DeepSeek reasoning_content in additional_kwargs
                        # DeepSeek returns reasoning as a separate field, not in content blocks
                        additional_kwargs = base_message_as_dict.get("additional_kwargs", {})
                        deepseek_reasoning = additional_kwargs.get("reasoning_content")
                        if deepseek_reasoning:
                            thinking_content = [{"type": "thinking", "thinking": deepseek_reasoning}]
                            # logger.info(f"🧠 DeepSeek reasoning_content: {deepseek_reasoning[:100]}...")

                        if isinstance(content, list):
                            # Extract thinking/reasoning blocks (varies by provider)
                            # - Claude: {type: "thinking", thinking: "..."}
                            # - OpenAI: {type: "reasoning", summary: [...]} or {type: "reasoning_summary", text: "..."}
                            # - Gemini (langchain-google-genai): {type: "thinking", thinking: "...", signature: "..."}
                            thinking_blocks = [
                                b for b in content
                                if isinstance(b, dict) and (
                                    b.get("type") == "reasoning" or
                                    b.get("type") == "reasoning_summary" or
                                    b.get("type") == "thinking" or
                                    b.get("thought") == True
                                )
                            ]

                            # Extract regular text blocks
                            text_blocks = [
                                b for b in content
                                if isinstance(b, dict) and (
                                    b.get("type") in ("text", "text_delta") and
                                    not b.get("thought")
                                )
                            ]

                            if thinking_blocks:
                                thinking_content = thinking_blocks
                            # Always use text_blocks if we found any, otherwise use empty list
                            # This prevents thinking content from appearing in text_content
                            text_content = text_blocks if text_blocks else []

                        # Token usage is typically only available on the final chunk or update message
                        # For streaming chunks, we skip token extraction (Anthropic doesn't send it mid-stream)
                        token_usage = None

                        # # Only send if WebSocket is still open
                        if self._is_websocket_open(websocket):
                            ws_message = {
                                "type": base_message_as_dict["type"],
                                "content": text_content,  # Text content only (thinking separated)
                                "thinking": thinking_content,  # Thinking/reasoning content (may be None)
                                "tool_calls": [],
                                "base_message": base_message_as_dict,
                                "agent_depth": agent_depth,  # 0 = main agent, 1+ = sub-agent depth
                                "is_subagent": is_subagent,  # True if this is from a delegated sub-agent
                            }
                            if token_usage:
                                ws_message["token_usage"] = token_usage

                            # Time-to-first-token, measured where the user
                            # actually experiences it: the first content frame
                            # leaving for the browser. Thinking-only frames do
                            # not count — the user is still staring at a spinner.
                            if text_content:
                                turn.mark_first_token(
                                    elapsed_ms=(_time.monotonic() - turn_started_at) * 1000.0
                                )

                            await websocket.send_json(ws_message)

                    elif is_this_chunk_an_update_stream_type: # This means that LangGraph has given us a state update. This will often include a new message from the AI.
                        state_object = chunk[2]
                        # logger.info(f"🧠🧠🧠 LangGraph Output (State Update): {state_object}")

                        # Handle dynamic agent key - look for messages in any nested dict
                        messages = None
                        for agent_key, agent_data in state_object.items():
                            did_agent_have_a_message_for_us = isinstance(agent_data, dict) and 'messages' in agent_data

                            if did_agent_have_a_message_for_us:

                                #agent_data is a just the state dictionary. 
                                # We can access state objects by using agent_data['key']. 

                                messages = _without_view_image_tail(agent_data['messages'])
                                # A user message added mid-turn (QueuedMessagesMiddleware) shows up
                                # here as a state update. The browser already rendered it when it
                                # was sent; echoing it back drew it again (3x, seen live 2026-10-22).
                                if messages and getattr(messages[-1], 'type', None) == 'human':
                                    continue

                                # Safe check for tool calls with better error handling
                                did_agent_evoke_a_tool = False
                                tool_calls = []
                                
                                if messages and len(messages) > 0:
                                    message = messages[-1] # get the latest message (the last one in the list. Sometimes we have a human message and an AI message, so we want the AI message, depending on if we're using the create_react_agent tool or not)
                                    if hasattr(message, 'additional_kwargs') and message.additional_kwargs:
                                        tool_calls_data = message.additional_kwargs.get('tool_calls')
                                        if tool_calls_data:
                                            did_agent_evoke_a_tool = True
                                            tool_calls = tool_calls_data
                                            
                                            # Log tool call details
                                            if len(tool_calls) > 0:
                                                tool_call_object = tool_calls[0]
                                                tool_call_name = tool_call_object.get("name")
                                                tool_call_args = tool_call_object.get("args")
                                                # logger.info(f"🔨🔨🔨 Tool Call Name: {tool_call_name}")
                                                # logger.info(f"🔨🔨🔨 Tool Call Args: {tool_call_args}")

                                    # AIMessage is not serializable to JSON, so we need to convert it to a string.
                                    messages_as_string = [ui_text_content(msg) for msg in messages]

                                    #NOTE: I found we're able to serialize AIMessage into dict using dumpd.
                                    try:
                                        base_message_as_dict = dumpd(message)["kwargs"]
                                    except Exception as e:
                                        logger.warning(f"Failed to serialize message: {e}")
                                        base_message_as_dict = {"content": str(message), "type": "ai"}

                                    # Extract token usage metadata if available (for context window tracking).
                                    # Includes prompt-cache fields (cache_read/cache_creation) so the
                                    # mothership can measure cache-hit rate. Anthropic sends usage_metadata
                                    # on the final AIMessage (not during streaming).
                                    token_usage = extract_token_usage(message)
                                    # logger.info(f"📊 Token usage: {token_usage}")

                                    # Only send if WebSocket is still open
                                    if self._is_websocket_open(websocket):

                                        # NOTE: This JSON object is a standardized format that we've been using for all our front-ends.
                                        # Eventually, we might want to just rely on the base_message data shape as the source of truth for all front-ends.
                                        llamapress_user_interface_json = { # we're forcing this shape to match a BaseMessage type.
                                            "type": message.type if hasattr(message, 'type') else "ai",
                                            "content": messages_as_string[-1] if messages_as_string else "",
                                            "tool_calls": tool_calls,
                                            "base_message": base_message_as_dict,
                                            "agent_depth": agent_depth,  # 0 = main agent, 1+ = sub-agent depth
                                            "is_subagent": is_subagent,  # True if this is from a delegated sub-agent
                                        }
                                        if token_usage:
                                            llamapress_user_interface_json["token_usage"] = token_usage

                                        await websocket.send_json(llamapress_user_interface_json)

                                        if not is_subagent and llamapress_user_interface_json.get("type") == "ai":
                                            mothership = getattr(self.app.state, "mothership_client", None)
                                            if mothership is not None:
                                                model_name = (base_message_as_dict.get("response_metadata") or {}).get("model_name")
                                                # Use message.tool_calls (LangChain normalized {name, args, id} shape)
                                                # rather than additional_kwargs.tool_calls (raw OpenAI shape) so the
                                                # mothership's InstanceMessage#tool_call_names helper can read tc["name"].
                                                normalized_tool_calls = (
                                                    list(message.tool_calls)
                                                    if hasattr(message, "tool_calls") and message.tool_calls
                                                    else None
                                                )
                                                asyncio.create_task(mothership.report_message(
                                                    thread_id=str(incoming_message.get("thread_id", "")),
                                                    role="assistant",
                                                    content=plain_text_for_report(llamapress_user_interface_json.get("content", "")),
                                                    sent_at=datetime.now(timezone.utc).isoformat(),
                                                    model=model_name,
                                                    token_usage=token_usage,
                                                    tool_calls=normalized_tool_calls,
                                                    # Timing of the model call that produced THIS
                                                    # reply, so the mothership gets a per-message
                                                    # tokens/sec series next to the token counts.
                                                    timings=turn.last_model_call(),
                                                    # Stable identity for this reply. Feedback used to be
                                                    # matched by comparing message TEXT, so a stream cut
                                                    # short by a dropped socket matched nothing and the
                                                    # mothership fabricated a placeholder row from the
                                                    # fragment (annotation #688). The browser echoes this
                                                    # same id back when the user rates the message.
                                                    message_key=str(getattr(message, "id", "") or "") or None,
                                                ))

                                        # Report ToolMessage observations (tool outputs/observations).
                                        # Unlike assistant turns, sub-agent tool outputs ARE reported
                                        # (agent_depth tag lets mothership filter them). No truncation —
                                        # the mothership receives the raw content verbatim.
                                        mothership = getattr(self.app.state, "mothership_client", None)
                                        if mothership is not None:
                                            asyncio.create_task(_report_tool_messages(
                                                messages=messages,
                                                mothership=mothership,
                                                thread_id=str(incoming_message.get("thread_id", "")),
                                                agent_depth=agent_depth,
                                            ))

                        # logger.info(f"LangGraph Output (State Update): {chunk}")

                        # chunk will look like this:
                        # {'llamabot': {'messages': [AIMessage(content='Hello! I hear you loud and clear. I'm LlamaBot, your full-stack Rails developer assistant. How can I help you today?', additional_kwargs={}, response_metadata={'finish_reason': 'stop', 'model_name': 'o4-mini-2025-04-16', 'service_tier': 'default'}, id='run--ce385bc4-fecb-4127-81d2-1da5814874f8')]}}

                    else:
                        True
                        # logger.info(f"Workflow output: {chunk}")

                print("🎏🎏🎏 LangGraph astream is finished!")

                # Check if graph was interrupted (HITL approval, plan mode question, or mode switch)
                interrupted = await self._check_and_send_interrupts(app, config, incoming_message, websocket)

                if not interrupted:
                    # Update thread metadata after successful message processing
                    await self._update_thread_metadata(incoming_message)

                    # Clean up intermediate checkpoints for THIS thread only after successful run.
                    # SAFETY: this aggressive per-thread trim is only valid for non-DeltaChannel
                    # agents (every checkpoint is a full snapshot). For DeltaChannel agents it would
                    # destroy the delta chain (snapshot + ancestor writes) and corrupt the thread, so
                    # we skip it — DeltaChannel already keeps per-checkpoint storage tiny.
                    if hasattr(self.app.state, 'checkpointer_pool') and self.app.state.checkpointer_pool is not None:
                        try:
                            from app.services.checkpoint_cleanup import (
                                cleanup_thread_checkpoints_except_latest,
                                graph_uses_delta_channel,
                            )
                            thread_id = incoming_message.get('thread_id')
                            if thread_id and not graph_uses_delta_channel(app):
                                await cleanup_thread_checkpoints_except_latest(
                                    self.app.state.checkpointer_pool,
                                    thread_id
                                )
                        except Exception as e:
                            # Non-fatal - don't fail the request if cleanup fails
                            logger.warning(f"Post-run checkpoint cleanup failed (non-fatal): {e}")

                    # A turn that spent itself compacting is a thread that has
                    # outgrown its context. Say so, in chat, before "end" — the
                    # loop-breaker keeps the thread moving but nothing else tells
                    # the customer why their answers got thin, and there is no
                    # in-chat recovery except starting over (2026-08-13).
                    await self._warn_if_thread_is_wedged(turn, websocket)
                    await self._notify_if_tool_cap_hit(websocket)

                    if self._is_websocket_open(websocket):
                        await websocket.send_json({
                            "type": "end"
                        })

            except tool_limits.TurnSafetyStop as stop:
                await self._end_turn_for_safety(stop, websocket)
            except CancelledError as e:
                logger.info("handle_request was cancelled")
                # Only send queued message if WebSocket is still open
                if self._is_websocket_open(websocket):
                    await websocket.send_json({
                        "type": "queued",
                        "content": "Message queued!"
                    })
                raise e
            except Exception as e:
                logger.error(f"Error handling request: {str(e)}", exc_info=True)
                await self._report_error_to_mothership(e, incoming_message)
                # Only send error message if WebSocket is still open
                if self._is_websocket_open(websocket):
                    await websocket.send_json({
                        "type": "error",
                        # chat_error_content, not str(e): a mid-stream transport
                        # failure (httpx.ReadError) has an EMPTY message, so this
                        # frame used to reach the browser as a dangling colon — and
                        # an expired ChatGPT link needs an explanation, not a 401.
                        "content": chat_error_content("Error processing request", e),
                        **self._error_action(e),
                    })
                raise e
            finally:
                self._report_turn_metrics(turn, turn_started_at, incoming_message)

    async def handle_approval_response(self, response_message: dict, websocket: WebSocket):
        """Resume a graph after user approves/rejects a HITL request."""
        from langgraph.types import Command

        ws_id = id(websocket)
        lock = self._get_lock(websocket)

        tool_limits.start_turn()  # one budget per user input (LP-33)
        async with lock:
            try:
                # Re-resolve the graph (same agent, with HITL)
                app, _, agent_config = self.get_langgraph_app_and_state({
                    "agent_name": response_message.get("agent_name"),
                    "message": "",  # No new message, just resuming
                    "ask_before_edits": True,
                })

                DEFAULT_RECURSION_LIMIT = 900
                recursion_limit = agent_config.get("recursion_limit", DEFAULT_RECURSION_LIMIT)

                config = {
                    "configurable": {
                        "thread_id": f"{response_message.get('thread_id')}",
                        "recursion_limit": recursion_limit
                    },
                    "recursion_limit": recursion_limit
                }

                # Same turn, continued after an interrupt: put the turn's Rails
                # error watch back on this context so a crash caused by the work
                # either side of the pause is still noticed. Chiefly this is the
                # browser_command path — Leo navigating the preview to verify is
                # exactly when a 500 shows up. No-op if the turn never armed one.
                resume_error_watch(thread_id=str(response_message.get("thread_id", "")))
                # A resumed turn picks up queued messages and can start research too.
                self._install_turn_channels(response_message)

                # Auto-repair corrupted thread state (defensive - less likely in HITL flow).
                # No-ops while the graph is paused on the interrupt we are about to
                # resume — repairing there would discard the user's decision.
                await self._repair_thread_state_if_needed(app, config)

                # Build HITLResponse from user decisions
                decisions = response_message.get("decisions", [])
                hitl_response = {"decisions": decisions}

                # Resume the graph
                async for chunk in app.astream(Command(resume=hitl_response), config=config, stream_mode=["updates", "messages", "custom"], subgraphs=True):
                    if await self._forward_custom_stream_chunk(chunk, websocket):
                        continue

                    is_this_chunk_an_llm_message = isinstance(chunk, tuple) and len(chunk) == 3 and chunk[1] == 'messages' and not _is_human_message_chunk(chunk)
                    is_this_chunk_an_update_stream_type = isinstance(chunk, tuple) and len(chunk) == 3 and chunk[1] == 'updates'

                    subgraph_tuple = chunk[0] if isinstance(chunk, tuple) and len(chunk) >= 1 else ()
                    agent_depth = len(subgraph_tuple)
                    is_subagent = agent_depth > 0

                    if is_this_chunk_an_llm_message:
                        message_chunk_from_llm = chunk[2][0]
                        base_message_as_dict = dumpd(chunk[2][0])["kwargs"]
                        content = base_message_as_dict["content"]

                        thinking_content = None
                        text_content = content

                        additional_kwargs = base_message_as_dict.get("additional_kwargs", {})
                        deepseek_reasoning = additional_kwargs.get("reasoning_content")
                        if deepseek_reasoning:
                            thinking_content = [{"type": "thinking", "thinking": deepseek_reasoning}]

                        if isinstance(content, list):
                            thinking_blocks = [b for b in content if b.get("type") in ("thinking", "reasoning", "reasoning_summary")]
                            text_blocks = [b for b in content if b.get("type") not in ("thinking", "reasoning", "reasoning_summary")]
                            if thinking_blocks:
                                thinking_content = thinking_blocks
                            text_content = text_blocks if text_blocks else ""

                        if self._is_websocket_open(websocket):
                            ws_message = {
                                "type": "AIMessageChunk",
                                "content": text_content,
                                "thinking": thinking_content,
                                "tool_calls": [],
                                "base_message": base_message_as_dict,
                                "agent_depth": agent_depth,
                                "is_subagent": is_subagent,
                            }
                            await websocket.send_json(ws_message)

                    elif is_this_chunk_an_update_stream_type:
                        state_object = chunk[2]
                        for agent_key, agent_data in state_object.items():
                            if isinstance(agent_data, dict) and 'messages' in agent_data:
                                messages = _without_view_image_tail(agent_data['messages'])
                                # A user message added mid-turn (QueuedMessagesMiddleware) shows up
                                # here as a state update. The browser already rendered it when it
                                # was sent; echoing it back drew it again (3x, seen live 2026-10-22).
                                if messages and getattr(messages[-1], 'type', None) == 'human':
                                    continue
                                tool_calls = []
                                if messages and len(messages) > 0:
                                    message = messages[-1]
                                    if hasattr(message, 'additional_kwargs') and message.additional_kwargs:
                                        tool_calls_data = message.additional_kwargs.get('tool_calls')
                                        if tool_calls_data:
                                            tool_calls = tool_calls_data

                                    messages_as_string = [ui_text_content(msg) for msg in messages]
                                    try:
                                        base_message_as_dict = dumpd(message)["kwargs"]
                                    except Exception:
                                        base_message_as_dict = {"content": str(message), "type": "ai"}

                                    token_usage = extract_token_usage(message)

                                    await self._notify_if_tool_cap_hit(websocket)
                                    if self._is_websocket_open(websocket):
                                        ws_msg = {
                                            "type": message.type if hasattr(message, 'type') else "ai",
                                            "content": messages_as_string[-1] if messages_as_string else "",
                                            "tool_calls": tool_calls,
                                            "base_message": base_message_as_dict,
                                            "agent_depth": agent_depth,
                                            "is_subagent": is_subagent,
                                        }
                                        if token_usage:
                                            ws_msg["token_usage"] = token_usage
                                        await websocket.send_json(ws_msg)

                # Check for another interrupt (agent may call another destructive tool or ask another question)
                interrupted = await self._check_and_send_interrupts(app, config, response_message, websocket)

                if not interrupted and self._is_websocket_open(websocket):
                    await websocket.send_json({"type": "end"})

            except tool_limits.TurnSafetyStop as stop:
                await self._end_turn_for_safety(stop, websocket)
            except CancelledError as e:
                logger.info("handle_approval_response was cancelled")
                raise e
            except Exception as e:
                logger.error(f"Error handling approval response: {str(e)}", exc_info=True)
                await self._report_error_to_mothership(e, response_message)
                if self._is_websocket_open(websocket):
                    await websocket.send_json({
                        "type": "error",
                        "content": chat_error_content("Error resuming after approval", e)
                    })
                raise e

    async def _check_and_send_interrupts(self, app, config, message_data, websocket) -> bool:
        """Check for pending interrupts and send appropriate WebSocket messages.

        Returns True if an interrupt was found and sent to the frontend.
        Handles question interrupts, mode switch suggestions, and HITL approval requests.
        """
        try:
            state_snapshot = await app.aget_state(config)
            if not state_snapshot.tasks or not any(t.interrupts for t in state_snapshot.tasks):
                return False

            for task in state_snapshot.tasks:
                for intr in task.interrupts:
                    interrupt_value = intr.value
                    if not self._is_websocket_open(websocket):
                        continue

                    # Plan mode question interrupt
                    if isinstance(interrupt_value, dict) and interrupt_value.get("type") == "user_question":
                        # `questions` is the batch (1-4). The top-level question/options/
                        # ui_related mirror its first entry so a stale cached frontend
                        # still renders that question instead of an empty card.
                        questions = interrupt_value.get("questions", [])
                        await websocket.send_json({
                            "type": "question_request",
                            "questions": questions,
                            "question": interrupt_value.get("question", ""),
                            "options": interrupt_value.get("options", []),
                            "context": interrupt_value.get("context", ""),
                            "ui_related": interrupt_value.get("ui_related", False),
                            "thread_id": message_data.get('thread_id'),
                            "agent_name": message_data.get('agent_name'),
                        })
                        logger.info(
                            f"Graph interrupted for plan mode question ({len(questions) or 1} asked)"
                        )

                    # Plan mode visual (UI/UX) question interrupt — options carry HTML previews
                    elif isinstance(interrupt_value, dict) and interrupt_value.get("type") == "uiux_question":
                        await websocket.send_json({
                            "type": "uiux_question_request",
                            "question": interrupt_value.get("question", ""),
                            "options": interrupt_value.get("options", []),
                            "context": interrupt_value.get("context", ""),
                            "thread_id": message_data.get('thread_id'),
                            "agent_name": message_data.get('agent_name'),
                        })
                        logger.info("Graph interrupted for plan mode UI/UX question")

                    # Live-browser command interrupt — executed programmatically by the
                    # frontend against the Rails iframe; it auto-replies over the
                    # question_response channel (no card is shown to the user).
                    elif isinstance(interrupt_value, dict) and interrupt_value.get("type") == "browser_command":
                        await websocket.send_json({
                            "type": "browser_command",
                            "command": interrupt_value.get("command", ""),
                            "args": interrupt_value.get("args", {}) or {},
                            "thread_id": message_data.get('thread_id'),
                            "agent_name": message_data.get('agent_name'),
                        })
                        logger.info(f"Graph interrupted for browser command: {interrupt_value.get('command')}")

                    # Suggest plan mode interrupt
                    elif isinstance(interrupt_value, dict) and interrupt_value.get("type") == "suggest_mode_switch":
                        await websocket.send_json({
                            "type": "suggest_mode_switch",
                            "target_mode": interrupt_value.get("target_mode", "plan"),
                            "reason": interrupt_value.get("reason", ""),
                            "original_message": message_data.get('message', ''),
                            "thread_id": message_data.get('thread_id'),
                            "agent_name": message_data.get('agent_name'),
                        })
                        logger.info("Graph interrupted for mode switch suggestion")

                    # Implement ticket interrupt - offer to switch to engineer mode
                    elif isinstance(interrupt_value, dict) and interrupt_value.get("type") == "implement_ticket":
                        await websocket.send_json({
                            "type": "implement_ticket",
                            "ticket_id": interrupt_value.get("ticket_id"),
                            "ticket_title": interrupt_value.get("ticket_title", ""),
                            "ticket_content": interrupt_value.get("ticket_content", ""),
                            "thread_id": message_data.get('thread_id'),
                            "agent_name": message_data.get('agent_name'),
                        })
                        logger.info("Graph interrupted for implement ticket offer")

                    # HITL approval interrupt
                    elif isinstance(interrupt_value, dict) and "action_requests" in interrupt_value:
                        await websocket.send_json({
                            "type": "approval_request",
                            "action_requests": [
                                {"name": ar["name"], "args": ar["args"], "description": ar.get("description", "")}
                                for ar in interrupt_value["action_requests"]
                            ],
                            "thread_id": message_data.get('thread_id'),
                            "agent_name": message_data.get('agent_name'),
                        })
                        logger.info("Graph interrupted for HITL approval")

            return True
        except Exception as e:
            logger.warning(f"Failed to check for interrupts: {e}")
            return False

    async def handle_question_response(self, response_message: dict, websocket: WebSocket):
        """Resume a graph after user answers a plan mode question."""
        from langgraph.types import Command

        ws_id = id(websocket)
        lock = self._get_lock(websocket)

        tool_limits.start_turn()  # one budget per user input (LP-33)
        async with lock:
            try:
                # Re-resolve the graph (same agent, no HITL flag needed)
                app, _, agent_config = self.get_langgraph_app_and_state({
                    "agent_name": response_message.get("agent_name"),
                    "message": "",  # No new message, just resuming
                })

                DEFAULT_RECURSION_LIMIT = 900
                recursion_limit = agent_config.get("recursion_limit", DEFAULT_RECURSION_LIMIT)

                config = {
                    "configurable": {
                        "thread_id": f"{response_message.get('thread_id')}",
                        "recursion_limit": recursion_limit
                    },
                    "recursion_limit": recursion_limit
                }

                # Same turn, continued after an interrupt: put the turn's Rails
                # error watch back on this context so a crash caused by the work
                # either side of the pause is still noticed. Chiefly this is the
                # browser_command path — Leo navigating the preview to verify is
                # exactly when a 500 shows up. No-op if the turn never armed one.
                resume_error_watch(thread_id=str(response_message.get("thread_id", "")))
                # A resumed turn picks up queued messages and can start research too.
                self._install_turn_channels(response_message)

                # Auto-repair corrupted thread state. No-ops while the graph is
                # paused on the question interrupt we are about to resume —
                # repairing there would discard the user's answer (0.7.1 bug).
                await self._repair_thread_state_if_needed(app, config)

                # Nothing paused => nothing to resume. Say so and stop, instead of
                # re-entering the graph with no input and handing the user the
                # provider's 400 (see _thread_is_still_paused).
                if not await self._thread_is_still_paused(app, config):
                    logger.warning(
                        "question_response for thread %s has no pending interrupt to "
                        "resume; telling the user the question expired instead of "
                        "resuming into an empty-history request",
                        response_message.get("thread_id"),
                    )
                    if self._is_websocket_open(websocket):
                        await websocket.send_json({
                            "type": "system_message",
                            "content": QUESTION_ALREADY_ANSWERED_MESSAGE,
                        })
                    return

                # Resume the graph — interrupt() returns this answer string
                answer = response_message.get("answer", "")
                await self._replace_stale_question_answer(app, config, answer)

                async for chunk in app.astream(Command(resume=answer), config=config, stream_mode=["updates", "messages", "custom"], subgraphs=True):
                    if await self._forward_custom_stream_chunk(chunk, websocket):
                        continue

                    is_this_chunk_an_llm_message = isinstance(chunk, tuple) and len(chunk) == 3 and chunk[1] == 'messages' and not _is_human_message_chunk(chunk)
                    is_this_chunk_an_update_stream_type = isinstance(chunk, tuple) and len(chunk) == 3 and chunk[1] == 'updates'

                    subgraph_tuple = chunk[0] if isinstance(chunk, tuple) and len(chunk) >= 1 else ()
                    agent_depth = len(subgraph_tuple)
                    is_subagent = agent_depth > 0

                    if is_this_chunk_an_llm_message:
                        message_chunk_from_llm = chunk[2][0]
                        base_message_as_dict = dumpd(chunk[2][0])["kwargs"]
                        content = base_message_as_dict["content"]

                        thinking_content = None
                        text_content = content

                        additional_kwargs = base_message_as_dict.get("additional_kwargs", {})
                        deepseek_reasoning = additional_kwargs.get("reasoning_content")
                        if deepseek_reasoning:
                            thinking_content = [{"type": "thinking", "thinking": deepseek_reasoning}]

                        if isinstance(content, list):
                            thinking_blocks = [b for b in content if b.get("type") in ("thinking", "reasoning", "reasoning_summary")]
                            text_blocks = [b for b in content if b.get("type") not in ("thinking", "reasoning", "reasoning_summary")]
                            if thinking_blocks:
                                thinking_content = thinking_blocks
                            text_content = text_blocks if text_blocks else ""

                        if self._is_websocket_open(websocket):
                            ws_message = {
                                "type": "AIMessageChunk",
                                "content": text_content,
                                "thinking": thinking_content,
                                "tool_calls": [],
                                "base_message": base_message_as_dict,
                                "agent_depth": agent_depth,
                                "is_subagent": is_subagent,
                            }
                            await websocket.send_json(ws_message)

                    elif is_this_chunk_an_update_stream_type:
                        state_object = chunk[2]
                        for agent_key, agent_data in state_object.items():
                            if isinstance(agent_data, dict) and 'messages' in agent_data:
                                messages = _without_view_image_tail(agent_data['messages'])
                                # A user message added mid-turn (QueuedMessagesMiddleware) shows up
                                # here as a state update. The browser already rendered it when it
                                # was sent; echoing it back drew it again (3x, seen live 2026-10-22).
                                if messages and getattr(messages[-1], 'type', None) == 'human':
                                    continue
                                tool_calls = []
                                if messages and len(messages) > 0:
                                    message = messages[-1]
                                    if hasattr(message, 'additional_kwargs') and message.additional_kwargs:
                                        tool_calls_data = message.additional_kwargs.get('tool_calls')
                                        if tool_calls_data:
                                            tool_calls = tool_calls_data

                                    messages_as_string = [ui_text_content(msg) for msg in messages]
                                    try:
                                        base_message_as_dict = dumpd(message)["kwargs"]
                                    except Exception:
                                        base_message_as_dict = {"content": str(message), "type": "ai"}

                                    token_usage = extract_token_usage(message)

                                    await self._notify_if_tool_cap_hit(websocket)
                                    if self._is_websocket_open(websocket):
                                        ws_msg = {
                                            "type": message.type if hasattr(message, 'type') else "ai",
                                            "content": messages_as_string[-1] if messages_as_string else "",
                                            "tool_calls": tool_calls,
                                            "base_message": base_message_as_dict,
                                            "agent_depth": agent_depth,
                                            "is_subagent": is_subagent,
                                        }
                                        if token_usage:
                                            ws_msg["token_usage"] = token_usage
                                        await websocket.send_json(ws_msg)

                # Check for another interrupt (agent may ask another question)
                interrupted = await self._check_and_send_interrupts(app, config, response_message, websocket)

                if not interrupted and self._is_websocket_open(websocket):
                    await websocket.send_json({"type": "end"})

            except tool_limits.TurnSafetyStop as stop:
                await self._end_turn_for_safety(stop, websocket)
            except CancelledError as e:
                logger.info("handle_question_response was cancelled")
                raise e
            except Exception as e:
                logger.error(f"Error handling question response: {str(e)}", exc_info=True)
                await self._report_error_to_mothership(e, response_message)
                if self._is_websocket_open(websocket):
                    await websocket.send_json({
                        "type": "error",
                        "content": chat_error_content("Error resuming after question", e)
                    })
                raise e

    # 08/21/2025: Is this being used at all..?
    async def get_chat_history(self, thread_id: str):
        # For chat history, we don't need a specific agent, just get any workflow to access the checkpointer
        # This is a bit of a hack - we should refactor this to not need the workflow for just getting history
        try:
            app, _, _ = self.get_langgraph_app_and_state({"agent_name": "llamabot", "message": "", "api_token": "", "agent_prompt": ""})
            config = {"configurable": {"thread_id": thread_id}}
            state_history = await app.aget_state(config=config)
            return state_history[0] #gets the actual state.
        except Exception as e:
            logger.error(f"Error getting chat history: {e}")
            return None

    # 08/21/2025: Duplicated code from main.py. Is this getting used?
    # 02/24/2026: Fixed to use same fallback chain as main.py (AUTH_DB_URI > DB_URI)
    def get_or_create_checkpointer(self):
        """Get persistent checkpointer, creating once if needed.

        IMPORTANT: This should return the checkpointer from app.state that was
        created in main.py startup. Only creates a new one if app.state doesn't have one.
        """
        if self.app.state.async_checkpointer is not None:
            return self.app.state.async_checkpointer

        # Use same fallback chain as main.py (defaults to llamabot_production)
        db_uri = (
            os.getenv("CHECKPOINTER_DB_URI") or
            os.getenv("LEONARDO_DB_URI") or
            os.getenv("AUTH_DB_URI") or
            os.getenv("DB_URI")  # Legacy fallback
        )
        self.app.state.async_checkpointer = MemorySaver()  # save in RAM if postgres is not available
        if db_uri and db_uri.strip():
            try:
                # Create connection pool and PostgresSaver directly.
                # check= is required: without it (psycopg's default) a connection
                # whose backend died while idle in the pool is handed to the caller
                # and raises "server closed the connection unexpectedly" on first
                # use, aborting the agent turn with no retry anywhere above it.
                # See app/tests/test_checkpointer_dead_connection.py.
                pool = AsyncConnectionPool(
                    db_uri, check=AsyncConnectionPool.check_connection
                )
                self.app.state.async_checkpointer = AsyncPostgresSaver(pool)
                self.app.state.checkpointer_pool = pool  # Store pool for checkpoint cleanup service
                # NOTE: Don't call setup() here - tables are created by init_pg_checkpointer.py at startup
                logger.info(f"✅✅✅ Using PostgreSQL persistence (fallback creation)")
            except Exception as e:
                logger.warning(f"Failed to connect to PostgreSQL: {e}. Using MemorySaver.")
        else:
            logger.info("❌❌❌ No DB_URI found. Using MemorySaver for session-based persistence.")

        return self.app.state.async_checkpointer

    def cleanup_connection(self, websocket: WebSocket):
        """Clean up resources when a connection is closed"""
        ws_id = id(websocket)
        if ws_id in self.locks:
            del self.locks[ws_id]

    async def _update_thread_metadata(self, message: dict):
        """Create or update thread metadata after a successful message exchange.

        This tracks thread metadata for fast sidebar loading without loading
        full LangGraph checkpoint states.
        """
        try:
            from app.db import engine
            from sqlmodel import Session
            from app.models import ThreadMetadata
            from app.services.thread_service import (
                get_or_create_thread_metadata,
                update_thread_metadata,
                schedule_title_generation
            )

            if engine is None:
                logger.debug("Database engine not available, skipping thread metadata update")
                return

            thread_id = message.get('thread_id')
            if not thread_id:
                return

            first_message = message.get('message', '')
            agent_name = message.get('agent_name')

            with Session(engine) as db_session:
                existing = db_session.get(ThreadMetadata, thread_id)
                if existing:
                    # Existing thread: increment message count by 2 (user + AI message)
                    update_thread_metadata(db_session, thread_id, increment_messages=2)
                    logger.debug(f"Updated thread metadata for {thread_id}")
                else:
                    # New thread: create metadata entry with truncated title as placeholder
                    # Owner comes from the authenticated socket, never the frame.
                    from app.lib.request_context import current_user_id
                    get_or_create_thread_metadata(
                        db_session,
                        thread_id=thread_id,
                        first_message_content=first_message,
                        user_id=current_user_id(),
                        agent_name=agent_name
                    )
                    logger.info(f"Created thread metadata for {thread_id}")

                    # Schedule async LLM title generation in background (fire-and-forget)
                    # This is completely optional - if it fails, truncated title is already saved
                    if first_message:
                        try:
                            import asyncio
                            task = asyncio.create_task(schedule_title_generation(thread_id, first_message))
                            # Add a callback to log any unexpected errors (should never happen)
                            task.add_done_callback(
                                lambda t: logger.debug(f"Title generation task completed: {t.exception() if t.exception() else 'success'}")
                                if t.done() else None
                            )
                        except Exception as task_error:
                            # Even task creation failure should not affect the main flow
                            logger.debug(f"Failed to schedule title generation (non-critical): {task_error}")
        except Exception as e:
            # Don't fail the request if metadata update fails
            logger.warning(f"Failed to update thread metadata: {e}")

    def get_workflow_from_langgraph_json(self, message: dict) -> tuple[str, dict]:
        """
        Return (workflow_path, agent_config) for `message["agent_name"]`.

        workflow_path: e.g. "./agents/llamapress/nodes.py:build_workflow"
        agent_config: dict with optional keys like 'recursion_limit', 'max_messages'
                      Empty dict if no custom config specified.

        Raises FileNotFoundError if the JSON itself can't be located.
        Raises KeyError if the agent isn't present in the JSON.
        """

        agent_name = message.get("agent_name")
        if not agent_name:
            raise KeyError("agent_name missing from message")

        # Merge the platform base (langgraph.json) with the client overlay
        # (langgraph.local.json / langgraph.d/*.json). The helper handles the
        # LANGGRAPH_CONFIG override and the walk-up search for the base file, so an
        # agent registered by the client — including ones the AI-builder writes to the
        # overlay — resolves here without ever editing the platform base.
        from app.lib.langgraph_registry import load_graphs
        graphs = load_graphs()
        if not graphs:
            raise FileNotFoundError("langgraph.json not found in any expected location")

        return self._parse_graph_entry(graphs, agent_name)


    def _parse_graph_entry(self, graphs: dict, agent_name: str) -> tuple[str, dict]:
        """
        Return (workflow_path, agent_config) for agent_name from a merged graphs map.

        Supports two entry formats:
        1. Simple string (backwards compatible):
           "llamabot": "./agents/llamabot/nodes.py:build_workflow"

        2. Object with config (new format):
           "leo": {
               "workflow": "./user_agents/leo/nodes.py:build_workflow",
               "recursion_limit": 200,
               "max_messages": 50
           }

        Returns:
            tuple: (workflow_path, agent_config) where agent_config contains any
                   custom settings like recursion_limit, max_messages, etc.
                   If using simple string format, agent_config will be empty dict.
        """
        if agent_name not in graphs:
            raise KeyError(f"Agent '{agent_name}' not found in langgraph registry")

        graph_entry = graphs[agent_name]

        # Handle both formats: simple string or object with config
        if isinstance(graph_entry, str):
            # Simple string format (backwards compatible)
            return graph_entry, {}
        elif isinstance(graph_entry, dict):
            # Object format with config
            workflow_path = graph_entry.get("workflow")
            if not workflow_path:
                raise KeyError(f"Agent '{agent_name}' config missing 'workflow' key")

            # Extract config (everything except 'workflow')
            agent_config = {k: v for k, v in graph_entry.items() if k != "workflow"}
            return workflow_path, agent_config
        else:
            raise ValueError(f"Invalid format for agent '{agent_name}'. Expected string or object.")
    
    def _build_message_content(self, message: dict) -> list | str:
        """
        Build multimodal content array for HumanMessage.

        Now model-aware: checks if the selected LLM supports each file type.
        - Gemini: Supports images, video, PDFs
        - Claude: Supports images and PDFs only (no video)
        - GPT: Supports images only
        - DeepSeek: Text only

        If there are no attachments, returns the plain text string for backwards compatibility.
        If there are attachments, returns a list of content blocks in LangChain format.
        For unsupported file types, adds a text note instead of the binary content.
        """
        # The element picker inlines a whole outerHTML into the message body; a
        # 375 KB block is ~95k tokens in one HumanMessage and always sits in the
        # preserved recent tail, so compaction can never get back under the
        # trigger. Cap it here, before it is ever a message.
        text = cap_message_text(message.get("message", ""))
        attachments = message.get("attachments", [])
        # The model that will actually run the turn, so the capability check
        # below matches it. A frame without an explicit llm_model gets the box's
        # resolved default (the same one get_llm would pick) — a hardcoded id
        # here decided attachment support for a model we were not going to use.
        llm_model = message.get("llm_model") or enabled_default_model()

        # If no attachments, return plain string for backwards compatibility
        if not attachments:
            return text

        # Get model capabilities
        capabilities = get_model_capabilities(llm_model)

        # Authoritative vision gate: when the operator disables vision, image and
        # video attachments never reach any LLM regardless of the model's own
        # capabilities. The frontend blocks the send too (UX), but this is the
        # real chokepoint since llm_model/attachments are unvalidated user input.
        vision_ok = vision_allowed()

        # Build multimodal content array
        content = []
        unsupported_files = []
        unreceived_sheets = []
        vision_blocked_files = []
        unseen_images = 0       # images the model can't see (text-only model): FR-4 note
        zdr_blocked_images = 0  # images held back on a ZDR box for a non-ZDR model

        # Add text content first
        if text:
            content.append({"type": "text", "text": text})

        # Add file attachments based on model capabilities
        for attachment in attachments:
            mime_type = attachment.get("mime_type")
            data = attachment.get("data")
            filename = attachment.get("filename", "unknown")
            path = attachment.get("path")

            # LP-44: an image from the Uploaded files browser arrives as a path with
            # no data. Read it here, behind the same gates, instead of dropping it.
            if not data and path and self._is_image_reference(mime_type, path):
                reason = app_images.image_gate(llm_model)
                if reason:
                    app_images.log_skipped(path, llm_model, reason)
                    if reason == "vision off":
                        vision_blocked_files.append(f"{filename} (image)")
                    elif reason == "zdr":
                        zdr_blocked_images += 1
                    else:
                        unseen_images += 1
                    continue
                try:
                    image = app_images.load_app_image(path, model=llm_model)
                except app_images.ImageRefused:
                    continue  # logged with the reason; the <UPLOADED_FILES> text stays
                content.append({
                    "type": "image_url",
                    "image_url": {"url": f"data:{image['mime_type']};base64,{image['data']}"},
                })
                continue

            if not mime_type or not data:
                continue

            file_category = get_file_category(mime_type)

            # Vision disabled by operator: refuse visual media outright.
            if file_category in _VISION_CATEGORIES and not vision_ok:
                vision_blocked_files.append(f"{filename} ({mime_type})")
                logger.warning(
                    "Vision disabled (VISION_MODEL_ALLOWED off); dropping %s (%s)",
                    filename, mime_type,
                )
                continue

            if file_category == "images":
                reason = app_images.image_gate(llm_model)
                if reason == "zdr":
                    app_images.log_skipped(filename, llm_model, reason)
                    zdr_blocked_images += 1
                    continue
                if reason == "text-only":
                    app_images.log_skipped(filename, llm_model, reason)
                    unseen_images += 1
                    continue

            # Check if model supports this file type
            if capabilities.get(file_category, False):
                # Model supports this type - add the content block
                if mime_type.startswith('image/'):
                    # Use image_url format for images (widely supported)
                    content.append({
                        "type": "image_url",
                        "image_url": {
                            "url": f"data:{mime_type};base64,{data}"
                        }
                    })
                else:
                    # Use file format for PDFs, videos
                    content.append({
                        "type": "file",
                        "source_type": "base64",
                        "mime_type": mime_type,
                        "data": data
                    })
                logger.info(f"Added file attachment: {filename} ({mime_type})")
            else:
                # No model reads a spreadsheet as an attachment (LP-73).
                if str(filename).lower().endswith(_SPREADSHEET_EXTENSIONS):
                    unreceived_sheets.append(str(filename))
                    logger.warning("Spreadsheet arrived as an attachment, not an upload: %s", filename)
                    continue
                # Model doesn't support this type - track for user notification
                unsupported_files.append(f"{filename} ({mime_type})")
                logger.warning(f"Model {llm_model} doesn't support {mime_type}, skipping: {filename}")

        # If there were unsupported files, add a note to the text content
        if unsupported_files:
            note = f"\n\n[Note: The following attachments were not sent because {llm_model} doesn't support them: {', '.join(unsupported_files)}. Consider using Gemini for video support.]"
            if content and content[0].get("type") == "text":
                content[0]["text"] += note
            else:
                content.insert(0, {"type": "text", "text": note.strip()})

        # Never drop an image silently (LP-44 FR-4).
        notes = []
        if unreceived_sheets:
            notes.append(
                f"[Note: You did not receive {', '.join(unreceived_sheets)}. Spreadsheets cannot be read "
                "as chat attachments with any model. Tell the user to reload the page, then add the file "
                "with the paperclip and \"Upload file\".]"
            )
        if unseen_images:
            notes.append(app_images.cannot_see_note(llm_model))
        if zdr_blocked_images:
            notes.append(
                f"[Note: {zdr_blocked_images} image(s) were not sent because {llm_model} is not "
                "approved under this workspace's zero data retention rules. Tell the user to "
                "pick an approved model to share images.]"
            )
        for note in notes:
            if content and content[0].get("type") == "text":
                content[0]["text"] += "\n\n" + note
            else:
                content.insert(0, {"type": "text", "text": note})

        # Vision disabled: tell the model (and, via it, the user) that image
        # understanding is gated behind an operator opt-in, so it responds with
        # the support hand-off instead of pretending it saw the image.
        if vision_blocked_files:
            note = (
                f"\n\n[Note: {len(vision_blocked_files)} image/video attachment(s) "
                f"were not sent because image understanding is not enabled on this "
                f"instance. Tell the user to reach out to {SUPPORT_EMAIL} to enable "
                f"Leo to view and understand images.]"
            )
            if content and content[0].get("type") == "text":
                content[0]["text"] += note
            else:
                content.insert(0, {"type": "text", "text": note.strip()})

        return content

    @staticmethod
    def _is_image_reference(mime_type, path) -> bool:
        """An attachment that points at an image (the client's type is only a hint)."""
        return (mime_type or "").startswith("image/") or str(path).lower().endswith(_IMAGE_EXTENSIONS)

    # Frame fields consumed by the transport itself; they never become state.
    _SYSTEM_ROUTING_FIELDS = frozenset({
        "message",      # transformed into `messages`
        "agent_name",   # workflow routing only
        "thread_id",    # LangGraph config only
        "attachments",  # transformed into message content blocks
    })

    def _bounded_state_fields(self, message: dict) -> dict:
        """Every non-routing frame field, each one size-bounded.

        This used to be "pass everything else through naturally", which is how a
        10.6 MB `debug_info.full_html` ended up in LangGraph state — and so in
        every checkpoint — on every single turn (SupportIncident #246). The cap
        is applied by key-agnostic rule, not by an allowlist of known-bad fields,
        so the next content-heavy field nobody predicted is bounded too.
        """
        return {
            key: cap_state_value(key, value)
            for key, value in message.items()
            if key not in self._SYSTEM_ROUTING_FIELDS
        }

    def get_langgraph_app_and_state(self, message: dict):
        """
        Returns (app, state, agent_config) tuple.

        agent_config contains optional per-agent settings like:
        - recursion_limit: max graph execution cycles (default: 100)
        - max_messages: message history limit (default: 30)
        """
        app = None
        state = message
        agent_config = {}  # Default empty config

        if message.get("agent_name") is not None:
            langgraph_workflow, agent_config = self.get_workflow_from_langgraph_json(message)
            if langgraph_workflow is not None:
                ask_before_edits = message.get("ask_before_edits", False)
                app = self.get_app_from_workflow_string(langgraph_workflow, ask_before_edits=ask_before_edits)

                # Create messages from the message content (with optional multimodal attachments)
                # We removed this timestamp because we don't want to mess with prompt caching. If this date is different every time, it could cause a cache miss for the LLM provider.
                message_content = self._build_message_content(message)
                messages = [HumanMessage(content=message_content)]

                # Start with the transformed messages field
                state = {"messages": messages}

                # Pass everything else through — bounded (see _bounded_state_fields)
                state.update(self._bounded_state_fields(message))

                logger.info(f"Created state with keys: {list(state.keys())}")
                if agent_config:
                    logger.info(f"Agent config: {agent_config}")

            else:
                raise ValueError(f"Unknown workflow: {message.get('agent_name')}")

        return app, state, agent_config
    
    # This method resolves an agent name to a workflow with the checkpointer.
    # Super important for routing to the right agent workflow for websockets requests.
    def get_app_from_workflow_string(self, workflow_string: str, ask_before_edits: bool = False):
        """Get pre-compiled graph from cache (singleton pattern for memory efficiency)"""

        # Extract agent name from workflow_string
        # e.g., "./app/agents/llamabot/nodes.py:build_workflow" → "llamabot"
        # or "./agents/rails_agent/nodes.py:build_workflow" → "rails_agent"
        parts = workflow_string.split('/')
        # Find the agent name (typically second-to-last component)
        agent_name = parts[-2] if len(parts) >= 2 else None

        # Use separate cache key for HITL variant
        cache_key = f"{agent_name}:hitl" if ask_before_edits else agent_name

        # Try to get from cache first (compiled at startup)
        if cache_key and hasattr(self.app.state, 'compiled_graphs') and cache_key in self.app.state.compiled_graphs:
            logger.info(f"✅ Using cached compiled graph for agent: {cache_key}")
            return self.app.state.compiled_graphs[cache_key]

        # Fallback: compile on-demand (for backward compatibility or new agents)
        logger.warning(f"⚠️ Compiling graph on-demand for: {cache_key} (not found in cache). Consider adding to startup compilation.")

        # Split the path into module path and function name
        module_path, function_name = workflow_string.split(':')
        # Remove './' if present and convert path to module format
        if module_path.startswith('./'):
            module_path = module_path[2:]
        # Strip the .py extension as a suffix only — using replace('.py', '') would
        # also clobber it inside path segments like 'pyxl_agent' (-> 'xl_agent').
        if module_path.endswith('.py'):
            module_path = module_path[:-3]
        module_path = module_path.replace('/', '.')

        # Dynamically import the module and get the function
        module = importlib.import_module(module_path)
        workflow_builder = getattr(module, function_name)

        # Build the workflow, passing ask_before_edits if the builder supports it
        import inspect
        sig = inspect.signature(workflow_builder)
        if 'ask_before_edits' in sig.parameters:
            compiled = workflow_builder(checkpointer=self.get_or_create_checkpointer(), ask_before_edits=ask_before_edits)
        else:
            compiled = workflow_builder(checkpointer=self.get_or_create_checkpointer())

        # Cache the HITL variant for reuse
        if cache_key and hasattr(self.app.state, 'compiled_graphs'):
            self.app.state.compiled_graphs[cache_key] = compiled

        return compiled