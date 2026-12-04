"""LP-58: chat stall recovery — watchdog, Stop, no blind retry, preflight, telemetry.

Source incident: leo-zale, 2026-11-24/25 — a 12-minute silent model step, raw
"You have no credits remaining" in the chat, and a hung system spec that Leo
re-ran 3 seconds after it timed out and that nobody but an engineer could stop.

Structure and bounds only; never LLM text. Timers are driven to fractions of a
second so the mechanism is what is measured.
"""
import asyncio
import os
import subprocess
import time

import pytest

from app.agents.leonardo import step_watchdog, tool_guard
from app.agents.leonardo.rails_agent import middleware as mw
from app.lib import chat_stall


# ---------------------------------------------------------------------------
# Doubles
# ---------------------------------------------------------------------------

class _WatchedModel:
    """A model the watchdog can attach its token callback to."""

    def __init__(self, name="primary"):
        self.name = name
        self.callbacks = []

    def with_config(self, config):
        self.callbacks = list(config.get("callbacks") or [])
        return self

    def bind_tools(self, *a, **k):
        return self

    def token(self):
        for cb in self.callbacks:
            cb.on_llm_new_token("x")


class _Req:
    def __init__(self, model_name="primary"):
        self.state = {"llm_model": model_name}
        self.model = _WatchedModel(model_name)
        self.messages = []
        self.selected = []

    def override(self, **kw):
        if "model" in kw and kw["model"] is not None:
            self.model = kw["model"]
            self.selected.append(getattr(kw["model"], "name", None))
        return self


def _silent_handler(calls):
    async def handler(req):
        calls.append(req.model.name)
        await asyncio.sleep(30)
    return handler


# ---------------------------------------------------------------------------
# Fix A — the watchdog itself
# ---------------------------------------------------------------------------

def test_no_first_token_is_cancelled_at_the_limit():
    calls = []
    started = time.monotonic()
    with pytest.raises(step_watchdog.ModelStepTimeout) as err:
        asyncio.run(step_watchdog.watch(
            _Req(), _silent_handler(calls), timeouts=(0.2, 0.2), poll=0.02,
        ))
    assert err.value.phase == "first_token"
    assert time.monotonic() - started < 2


def test_a_stream_that_goes_quiet_trips_the_idle_limit():
    async def handler(req):
        req.model.token()
        await asyncio.sleep(30)

    with pytest.raises(step_watchdog.ModelStepTimeout) as err:
        asyncio.run(step_watchdog.watch(_Req(), handler, timeouts=(5, 0.2), poll=0.02))
    assert err.value.phase == "idle"
    assert err.value.tokens_received == 1


def test_a_long_answer_that_keeps_streaming_is_never_cut_off():
    """Idle detection, not wall time: 1s of steady tokens under a 0.3s idle limit."""
    async def handler(req):
        for _ in range(20):
            req.model.token()
            await asyncio.sleep(0.05)
        return "done"

    assert asyncio.run(step_watchdog.watch(
        _Req(), handler, timeouts=(0.3, 0.3), poll=0.02,
    )) == "done"


def test_zero_switches_the_watchdog_off():
    async def handler(req):
        await asyncio.sleep(0.2)
        return "late but fine"

    assert asyncio.run(step_watchdog.watch(
        _Req(), handler, timeouts=(0, 0), poll=0.02,
    )) == "late but fine"


def test_limits_come_from_the_mothership_policy(monkeypatch):
    from app.agents.leonardo import model_policy

    monkeypatch.setattr(model_policy, "remote_policy", lambda: {})
    assert step_watchdog.step_timeouts() == (90.0, 120.0)
    monkeypatch.setattr(
        model_policy, "remote_policy",
        lambda: {"step_timeouts": {"first_token_s": 0, "idle_s": 45}},
    )
    assert step_watchdog.step_timeouts() == (0.0, 45.0)


def test_policy_document_keeps_valid_step_timeouts_and_drops_junk():
    from app.agents.leonardo.model_policy import _clean_policy_document

    clean = _clean_policy_document({"step_timeouts": {"first_token_s": 60, "idle_s": "x"}})
    assert clean["step_timeouts"] == {"first_token_s": 60.0}
    assert "step_timeouts" not in _clean_policy_document({"step_timeouts": "nope"})


# ---------------------------------------------------------------------------
# Fix A — what the ladder does with a watchdog timeout
# ---------------------------------------------------------------------------

@pytest.fixture
def fast_watchdog(monkeypatch):
    real_watch = step_watchdog.watch

    async def watch(req, handler):
        return await real_watch(req, handler, timeouts=(0.15, 0.15), poll=0.02)

    monkeypatch.setattr(mw.step_watchdog, "watch", watch)
    monkeypatch.setattr(mw, "get_llm", lambda name: _WatchedModel(name))
    monkeypatch.setattr(mw, "_model_retry_delay", lambda attempt: 0)
    announced = []

    async def _announce(primary, fallback, *, sync, exc=None):
        announced.append((primary, fallback, type(exc).__name__))

    monkeypatch.setattr(mw, "_announce_fallback", _announce)
    return announced


def test_hung_model_is_retried_once_then_the_backup_answers(monkeypatch, fast_watchdog):
    monkeypatch.setattr(mw, "fallback_model", lambda *a, **k: "backup")
    calls = []

    async def handler(req):
        calls.append(req.model.name)
        if req.model.name == "backup":
            req.model.token()
            return "answered by backup"
        await asyncio.sleep(30)

    result = asyncio.run(mw.DynamicModelMiddleware().awrap_model_call(_Req(), handler))
    assert result == "answered by backup"
    assert calls == ["primary", "primary", "backup"]
    assert fast_watchdog == [("primary", "backup", "ModelStepTimeout")]


def test_hung_model_with_no_backup_surfaces_the_timeout(monkeypatch, fast_watchdog):
    monkeypatch.setattr(mw, "fallback_model", lambda *a, **k: None)
    calls = []
    with pytest.raises(step_watchdog.ModelStepTimeout):
        asyncio.run(mw.DynamicModelMiddleware().awrap_model_call(_Req(), _silent_handler(calls)))
    assert calls == ["primary", "primary"]


# ---------------------------------------------------------------------------
# Fix E — provider billing text never reaches the chat
# ---------------------------------------------------------------------------

class _ProviderError(Exception):
    def __init__(self, message, status_code=None, body=None):
        super().__init__(message)
        self.status_code = status_code
        self.body = body


NO_CREDITS = [
    _ProviderError("You have no credits remaining", status_code=429),
    _ProviderError("Payment Required", status_code=402),
    _ProviderError("err", status_code=400, body={"error": {"message": "Insufficient credits"}}),
    _ProviderError("You exceeded your current quota", status_code=429,
                   body={"error": {"code": "insufficient_quota"}}),
]


@pytest.mark.parametrize("exc", NO_CREDITS)
def test_out_of_credit_fails_over_like_a_dead_key(exc):
    from app.agents.leonardo import resilience

    assert resilience.is_dead_credential(exc)


def test_out_of_credit_is_described_as_no_credits():
    from app.agents.leonardo.resilience import describe_failure

    assert describe_failure(NO_CREDITS[0])["code"] == "no_credits"


@pytest.mark.parametrize("exc", NO_CREDITS)
def test_chat_never_shows_raw_billing_text(exc):
    from app.websocket.error_text import OUR_SIDE_MESSAGE, chat_error_content, user_facing_error

    for text in (chat_error_content("Error processing request", exc), user_facing_error(exc)):
        assert "credits remaining" not in text.lower()
        assert "quota" not in text.lower()
        assert "payment" not in text.lower()
        assert OUR_SIDE_MESSAGE in text


@pytest.mark.parametrize("status,category", [
    (401, "auth"), (429, "rate_limit"), (503, "provider_5xx"), (408, "timeout"),
])
def test_provider_errors_are_classified(status, category):
    from app.websocket.error_text import provider_error_category

    assert provider_error_category(_ProviderError("raw vendor text", status_code=status)) == category


def test_a_rate_limit_is_never_mistaken_for_no_credits():
    from app.agents.leonardo.resilience import is_no_credits

    assert not is_no_credits(_ProviderError("Rate limit reached, slow down", status_code=429))


# ---------------------------------------------------------------------------
# Fix C — no blind retry
# ---------------------------------------------------------------------------

@pytest.fixture(autouse=True)
def _fresh_state():
    tool_guard.reset()
    chat_stall.reset()
    yield
    tool_guard.reset()
    chat_stall.reset()


SPEC = "bundle exec rspec spec/system/bookings_spec.rb"


@pytest.mark.parametrize("outcome", ["timed_out", "env_error", "stopped", "skipped_low_memory"])
def test_identical_command_is_refused_after_a_failure(outcome):
    tool_guard.record_outcome("t1", SPEC, outcome, "headless Chrome did not start")
    refusal = tool_guard.refuse_repeat("t1", "  bundle exec rspec   spec/system/bookings_spec.rb ")
    assert refusal and refusal.startswith("NOT RUN")
    assert "headless Chrome did not start" in refusal


def test_a_changed_command_and_a_success_are_not_refused():
    tool_guard.record_outcome("t1", SPEC, "timed_out")
    assert tool_guard.refuse_repeat("t1", "bundle exec rspec spec/requests") is None
    tool_guard.record_outcome("t1", "ls", "ok")
    assert tool_guard.refuse_repeat("t1", "ls") is None
    assert tool_guard.refuse_repeat("other-thread", SPEC) is None


def test_history_is_per_turn(monkeypatch):
    from app.lib import turn_metrics

    class Turn:
        pass

    first, second = Turn(), Turn()
    monkeypatch.setattr(turn_metrics, "current_turn", lambda: first)
    tool_guard.record_outcome("t1", SPEC, "timed_out")
    assert tool_guard.refuse_repeat("t1", SPEC)
    monkeypatch.setattr(turn_metrics, "current_turn", lambda: second)
    assert tool_guard.refuse_repeat("t1", SPEC) is None


class _Runtime:
    tool_call_id = "call_1"
    config = {"configurable": {"thread_id": "t1"}}


def _bash(monkeypatch, command, *, sh_result="ok", probe=""):
    from app.agents.leonardo.rails_agent import tools

    ran = []
    monkeypatch.setattr(
        tools, "rails_api_sh", lambda snippet, *a, **k: ran.append(snippet) or sh_result,
    )
    monkeypatch.setattr(tools, "rails_exec_quick", lambda script, *a, **k: probe)
    content = tools.bash_command.func(command=command, runtime=_Runtime()).update["messages"][0].content
    return ran, content


GIB = 1024 ** 3
LOW_MEMORY_PROBE = f"{int(1.91 * GIB)}\n{2 * GIB}\n0\n9999999\n"
PLENTY_PROBE = f"{1 * GIB}\n{8 * GIB}\n0\n9999999\n"


def test_bash_refuses_the_retry_without_spawning(monkeypatch):
    ran, content = _bash(
        monkeypatch, "bin/rails test", sh_result="Command timed out after 300 s.\npartial",
        probe=LOW_MEMORY_PROBE,
    )
    assert len(ran) == 1
    assert "timed out after 300 s" in content
    assert "1.91/2.00 GiB" in content
    ran, content = _bash(monkeypatch, "bin/rails test")
    assert ran == []
    assert content.startswith("NOT RUN")


def test_environment_failure_in_output_is_named(monkeypatch):
    ran, content = _bash(
        monkeypatch, "bin/rails test", sh_result="Ferrum::ProcessTimeoutError: Browser did not produce websocket url",
        probe=PLENTY_PROBE,
    )
    assert "headless Chrome did not start" in content
    assert _bash(monkeypatch, "bin/rails test")[0] == []


# ---------------------------------------------------------------------------
# Fix D — memory preflight for browser tests
# ---------------------------------------------------------------------------

def test_memory_probe_cgroup_v2():
    mem = tool_guard.parse_memory_probe(f"{2000 * 1024 * 1024}\n{2 * GIB}\n{100 * 1024 * 1024}\n123\n")
    assert mem["limit"] == 2 * GIB
    assert mem["free"] == 2 * GIB - 1900 * 1024 * 1024


def test_memory_probe_without_a_limit_uses_memavailable():
    mem = tool_guard.parse_memory_probe(f"{GIB}\nmax\n0\n4096000\n")
    assert mem["limit"] is None and mem["free"] == 4096000 * 1024
    v1_unlimited = tool_guard.parse_memory_probe(f"{GIB}\n9223372036854771712\n0\n2048\n")
    assert v1_unlimited["free"] == 2048 * 1024


def test_unreadable_probe_is_not_a_reason_to_refuse():
    assert tool_guard.parse_memory_probe("") is None
    assert tool_guard.parse_memory_probe("CREATE-EXEC ERROR: boom") is None


@pytest.mark.parametrize("command,expected", [
    ("bundle exec rspec spec/system", True),
    ("bundle exec rspec spec/features/login_spec.rb", True),
    ("bin/rails test:system", True),
    ("ruby -e 'require \"grover\"'", True),
    ("bundle exec rspec spec/requests spec/models", False),
    ("bin/rails db:migrate", False),
])
def test_browser_test_detection(command, expected):
    assert tool_guard.is_browser_test(command) is expected


def test_low_memory_box_skips_browser_tests_and_saves_a_note(monkeypatch):
    notes = []
    monkeypatch.setattr(tool_guard, "save_box_memory_note", lambda mem: notes.append(mem))
    ran, content = _bash(monkeypatch, "bundle exec rspec spec/system", probe=LOW_MEMORY_PROBE)
    assert ran == []
    assert content.startswith("NOT RUN")
    assert "spec/requests" in content
    assert len(notes) == 1


def test_roomy_box_runs_browser_tests(monkeypatch):
    ran, _ = _bash(monkeypatch, "bundle exec rspec spec/system", probe=PLENTY_PROBE)
    assert ran == ["bundle exec rspec spec/system"]


def test_box_note_lands_in_leo_memory(monkeypatch, tmp_path):
    from app.agents.leonardo import memory

    monkeypatch.setattr(memory, "MEMORY_DIR", str(tmp_path / "memory"))
    monkeypatch.setattr(memory, "MEMORY_MD_PATH", str(tmp_path / "MEMORY.md"))
    tool_guard.save_box_memory_note(tool_guard.parse_memory_probe(LOW_MEMORY_PROBE))
    files = list((tmp_path / "memory").glob("*.md"))
    assert len(files) == 1
    assert "request and model specs" in files[0].read_text()


# ---------------------------------------------------------------------------
# Fix B — Stop ends the command's whole session, children included
# ---------------------------------------------------------------------------

def _alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A zombie is dead for our purposes.
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().split(")")[-1].split()[0] != "Z"
    except FileNotFoundError:
        return False


@pytest.mark.skipif(not os.path.exists("/usr/bin/setsid"), reason="needs setsid")
def test_kill_script_ends_the_session_including_a_child_in_its_own_group(tmp_path):
    """The Ferrum shape: Chrome is spawned in its own process GROUP, same session."""
    from app.agents.leonardo.rails_agent.tools import kill_exec_session_script

    sid_file = tmp_path / "x.sid"
    pids_file = tmp_path / "pids"
    # Session leader -> a plain child (rspec) and a child that is its own group (Chrome).
    leader = subprocess.Popen([
        "setsid", "sh", "-c",
        f"echo $$ > {sid_file}; sleep 300 & a=$!; "
        f"python3 -c 'import os,time; os.setpgid(0,0); time.sleep(300)' & b=$!; "
        f"echo $a $b > {pids_file}; wait",
    ])
    for _ in range(100):
        if pids_file.exists() and pids_file.read_text().strip():
            break
        time.sleep(0.05)
    children = [int(p) for p in pids_file.read_text().split()]
    assert all(_alive(p) for p in children)

    started = time.monotonic()
    subprocess.run(["sh", "-c", kill_exec_session_script(str(sid_file), grace_seconds=5)], timeout=20)
    leader.wait(timeout=10)
    assert time.monotonic() - started < 10
    for _ in range(20):
        if not any(_alive(p) for p in children):
            break
        time.sleep(0.1)
    assert not any(_alive(p) for p in children)
    assert not sid_file.exists()


def test_kill_script_ignores_a_missing_or_bogus_sid_file(tmp_path):
    from app.agents.leonardo.rails_agent.tools import kill_exec_session_script

    (tmp_path / "bad.sid").write_text("1; rm -rf /")
    for name in ("missing.sid", "bad.sid"):
        result = subprocess.run(
            ["sh", "-c", kill_exec_session_script(str(tmp_path / name), grace_seconds=1)],
            timeout=10,
        )
        assert result.returncode == 0


def test_stop_reaches_the_running_tool_and_marks_the_outcome():
    killed = []
    step = chat_stall.begin_step("t1", "tool", "bash_command")
    assert chat_stall.attach_kill("t1", lambda: killed.append(True))
    assert chat_stall.stop_step("t1") is step
    for _ in range(50):
        if killed:
            break
        time.sleep(0.01)
    assert killed == [True]
    assert step.outcome() == "user_stop"


def test_stop_with_nothing_running_does_nothing():
    assert chat_stall.stop_step("t1") is None
    chat_stall.begin_step("t1", "model", "deepseek")
    assert chat_stall.stop_step("t1") is None


def test_stopped_command_result_tells_leo_to_read_the_user(monkeypatch):
    ran, content = _bash(monkeypatch, "bin/rails test", sh_result="Stopped by the user after 252 s.\nout")
    assert content.startswith("Command output:\nStopped by the user after 252 s.")
    assert _bash(monkeypatch, "bin/rails test")[0] == []


# ---------------------------------------------------------------------------
# Fix G — one privacy-safe chat_stall event per stall, nothing on ZDR
# ---------------------------------------------------------------------------

@pytest.fixture
def sent(monkeypatch):
    reports = []
    monkeypatch.setattr(chat_stall, "dispatch", lambda report: reports.append(report))
    return reports


def _aged(step, seconds):
    step.started_at -= seconds
    return step


def test_a_stalled_step_reports_exactly_once(sent):
    step = _aged(chat_stall.begin_step("t1", "tool", "bash_command"), 130)
    chat_stall.end_step(step)
    chat_stall.end_step(step)
    assert len(sent) == 1
    report = sent[0]
    assert report["kind"] == "chat_stall"
    assert report["outcome"] == "finished_late"
    assert report["step_type"] == "tool" and report["step_name"] == "bash_command"
    assert report["seconds_stalled"] >= 130
    assert set(report) == {"kind", "thread_id", "step_type", "step_name", "seconds_stalled", "outcome"}


def test_a_quick_step_reports_nothing(sent):
    chat_stall.end_step(chat_stall.begin_step("t1", "model", "deepseek"))
    assert sent == []


def test_outcomes_are_reported_most_specific_first(sent):
    step = _aged(chat_stall.begin_step("t1", "model", "deepseek"), 40)
    assert chat_stall.note_user_message("t1") is step
    chat_stall.mark_current("watchdog")
    chat_stall.end_step(step)
    assert [r["outcome"] for r in sent] == ["watchdog"]


def test_an_early_message_is_not_a_nudge(sent):
    step = chat_stall.begin_step("t1", "model", "deepseek")
    assert chat_stall.note_user_message("t1") is None
    chat_stall.end_step(step)
    assert sent == []


def test_zdr_box_sends_nothing(monkeypatch):
    from app.services import mothership_client

    monkeypatch.setattr(mothership_client, "_zdr_enforced", lambda: True)

    class Mothership:
        reporting_enabled = True
        calls = []

        async def report_error(self, **kw):
            self.calls.append(kw)

    m = Mothership()
    assert asyncio.run(chat_stall.send_report({"thread_id": "t"}, mothership=m)) is False
    assert m.calls == []


def test_non_zdr_box_posts_to_agent_friction(monkeypatch):
    from app.services import mothership_client

    monkeypatch.setattr(mothership_client, "_zdr_enforced", lambda: False)
    calls = []

    class Mothership:
        reporting_enabled = True

        async def report_error(self, **kw):
            calls.append(kw)

    step = _aged(chat_stall.begin_step("t1", "tool", "bash_command"), 200)
    report = chat_stall.build_report(step, "user_stop")
    assert asyncio.run(chat_stall.send_report(report, mothership=Mothership())) is True
    assert calls[0]["source"] == "agent_friction"
    assert calls[0]["error_class"] == "AgentFriction.chat_stall"
    assert calls[0]["thread_id"] == "t1"


def test_status_frame_shape():
    step = chat_stall.begin_step("t1", "tool", "bash_command")
    frame = chat_stall.status_frame(step)
    assert frame["type"] == "step_status" and frame["state"] == "running"
    assert frame["stoppable"] is True and frame["label"] == "Running a command"
    assert chat_stall.status_frame(None, thread_id="t1")["state"] == "idle"
