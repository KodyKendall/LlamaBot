"""LP-54: one ignored path must never block every save, and a stuck save is reported.

leo-sepe, 2026-11-17..19: `.git/info/exclude` held an unanchored `backups/`, which
also matched the TRACKED `bin/backups/`. A platform sync modified files there, and
`git add -A` aborts the whole command when any explicit path sits under an ignored
directory — so 100 saves in a row failed over ~33 hours, the panel kept saying
"try again", and LlamaPress heard nothing.

Every test runs against a throwaway repo (the `repo` fixture from LP-46's tests).
"""
import json
import logging
import subprocess
from datetime import datetime, timedelta, timezone

import pytest

from app.services import checkpoint_service as svc_mod
from app.tests.test_leo_autosave import _commits, _files_in, _git, repo  # noqa: F401 - fixture

Service = svc_mod.CheckpointService


@pytest.fixture(autouse=True)
def _fresh_failure_state(monkeypatch):
    monkeypatch.setattr(svc_mod, "_last_skipped", [])
    monkeypatch.setattr(svc_mod, "_failure", None)
    sent = []
    monkeypatch.setattr(svc_mod, "_dispatch_failure_report", lambda report: sent.append(report))
    return sent


@pytest.fixture
def sent(_fresh_failure_state):
    return _fresh_failure_state


def _leo_sepe_repo(repo):
    """Tracked bin/backups/ + the unanchored exclude rule that matched it."""
    backups = repo / "bin" / "backups"
    backups.mkdir(parents=True)
    (backups / "backup.sh").write_text("echo 1\n")
    (backups / "old.sh").write_text("echo old\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "platform files")
    (repo / ".git" / "info" / "exclude").write_text("backups/\n")
    return backups


# --- F1 ----------------------------------------------------------------------

def test_tracked_file_under_an_ignored_directory_is_saved(repo):
    backups = _leo_sepe_repo(repo)
    (backups / "backup.sh").write_text("echo 2\n")
    (repo / "rails" / "app" / "models" / "widget.rb").write_text("class Widget; def a; end; end\n")
    before = _commits(repo)

    result = svc_mod.autosave_after_turn("fix the widget")

    assert result is not None and not result.get("skipped")
    assert _commits(repo) == before + 1
    assert {"bin/backups/backup.sh", "rails/app/models/widget.rb"} <= _files_in(repo)
    assert _git(repo, "status", "--porcelain") == ""
    assert svc_mod.save_status()["last_save_error"] is None


def test_deleting_a_tracked_file_under_an_ignored_directory_is_saved(repo):
    backups = _leo_sepe_repo(repo)
    (backups / "old.sh").unlink()
    Service.create_checkpoint(thread_id="t", description="d")
    assert "bin/backups/old.sh" not in _git(repo, "ls-files").split()


def test_ignored_untracked_file_is_skipped_logged_and_reported(repo, caplog):
    """Reachable when a caller hands us a path status would hide (or a race adds one)."""
    _leo_sepe_repo(repo)
    (repo / "bin" / "backups" / "dump.sql").write_text("secret-ish\n")
    (repo / "rails" / "app" / "models" / "new.rb").write_text("class New; end\n")
    real_changed = svc_mod._changed_paths
    svc_mod_paths = lambda: real_changed() + ["bin/backups/dump.sql"]  # noqa: E731

    with caplog.at_level(logging.WARNING):
        import unittest.mock as m
        with m.patch.object(svc_mod, "_changed_paths", svc_mod_paths):
            Service.create_checkpoint(thread_id="t", description="d")

    files = _files_in(repo)
    assert "rails/app/models/new.rb" in files
    assert "bin/backups/dump.sql" not in _git(repo, "ls-files").split()
    assert "Save left out bin/backups/dump.sql (ignored)" in caplog.text
    status = svc_mod.save_status()
    assert status["last_save_skipped"] == ["bin/backups/dump.sql"]
    assert status["last_save_error"] is None


def test_env_is_never_saved_even_alongside_the_fix(repo):
    _leo_sepe_repo(repo)
    (repo / ".env").write_text("SECRET=1\n")
    (repo / "bin" / "backups" / "backup.sh").write_text("echo 3\n")
    Service.create_checkpoint(thread_id="t", description="d")
    assert ".env" not in _git(repo, "ls-files").split()


def test_no_git_call_during_a_save_forces_an_add(repo, monkeypatch):
    _leo_sepe_repo(repo)
    (repo / "bin" / "backups" / "backup.sh").write_text("echo 4\n")
    (repo / "rails" / "app" / "models" / "y.rb").write_text("class Y; end\n")
    real, calls = svc_mod._git_run, []
    monkeypatch.setattr(svc_mod, "_git_run", lambda *a, **k: calls.append(a) or real(*a, **k))
    Service.create_checkpoint(thread_id="t", description="d")
    adds = [a for a in calls if "add" in a]
    assert adds and not any("--force" in a or "-f" in a for a in adds)


# --- F3 / F4 -----------------------------------------------------------------

def _break_git_add(monkeypatch, stderr="fatal: Unable to create '/x/.git/index.lock': File exists."):
    real = svc_mod._git_run

    def fake(*args, **kw):
        if "add" in args:
            return subprocess.CompletedProcess(args, 128, "", stderr)
        return real(*args, **kw)

    monkeypatch.setattr(svc_mod, "_git_run", fake)
    monkeypatch.setattr(svc_mod, "INDEX_LOCK_WAIT_SECONDS", 0)


def test_three_identical_failures_switch_to_the_honest_message(repo, monkeypatch, sent):
    _break_git_add(monkeypatch, stderr="fatal: some repository problem")
    (repo / "rails" / "app" / "models" / "x.rb").write_text("class X; end\n")

    for _ in range(2):
        svc_mod.autosave_after_turn("t")
        assert svc_mod.save_status()["last_save_error"] == svc_mod.SAVE_FAILED_SENTENCE
    svc_mod.autosave_after_turn("t")
    status = svc_mod.save_status()
    assert status["last_save_error"] == svc_mod.SAVE_STUCK_SENTENCE
    assert status["save_failure_count"] == 3
    assert "repository problem" not in json.dumps(status)  # stderr stays in the log


def test_manual_save_failure_is_recorded_too(repo, monkeypatch):
    _break_git_add(monkeypatch)
    (repo / "rails" / "app" / "models" / "x.rb").write_text("class X; end\n")
    with pytest.raises(Exception):
        Service.create_checkpoint(thread_id="t", description="d")
    assert svc_mod.save_status()["last_save_error"] == svc_mod.SAVE_FAILED_SENTENCE


def test_a_success_resets_the_failure_streak(repo, monkeypatch):
    real = svc_mod._git_run
    _break_git_add(monkeypatch)
    (repo / "rails" / "app" / "models" / "x.rb").write_text("class X; end\n")
    for _ in range(3):
        svc_mod.autosave_after_turn("t")
    monkeypatch.setattr(svc_mod, "_git_run", real)
    svc_mod.autosave_after_turn("t")
    status = svc_mod.save_status()
    assert status["last_save_error"] is None and status["save_failure_count"] == 0


def test_failures_are_reported_once_per_six_hours(repo, monkeypatch, sent):
    _break_git_add(monkeypatch)
    (repo / "rails" / "app" / "models" / "x.rb").write_text("class X; end\n")
    clock = [datetime(2026, 11, 18, 4, 34, tzinfo=timezone.utc)]
    monkeypatch.setattr(svc_mod, "_utcnow", lambda: clock[0])

    for _ in range(50):
        svc_mod.autosave_after_turn("t")
        clock[0] += timedelta(minutes=5)          # ~4h10m of failing
    assert len(sent) == 1
    clock[0] += timedelta(hours=2)                # past 6h since the first report
    svc_mod.autosave_after_turn("t")
    assert len(sent) == 2
    svc_mod.autosave_after_turn("t")
    assert len(sent) == 2


def test_the_throttle_survives_a_restart(repo, monkeypatch, sent):
    _break_git_add(monkeypatch)
    (repo / "rails" / "app" / "models" / "x.rb").write_text("class X; end\n")
    svc_mod.autosave_after_turn("t")
    assert len(sent) == 1
    monkeypatch.setattr(svc_mod, "_failure", None)   # a fresh process
    svc_mod.autosave_after_turn("t")
    assert len(sent) == 1


def test_report_carries_names_and_counts_never_stderr(repo, monkeypatch, sent):
    _break_git_add(
        monkeypatch,
        stderr="The following paths are ignored by one of your .gitignore files:\nbin/backups\nhint: Use -f",
    )
    (repo / "rails" / "app" / "models" / "x.rb").write_text("class X; end\n")
    svc_mod.autosave_after_turn("t")
    report = sent[0]
    assert report["fingerprint"] == "checkpoint_save_failed:ignored_path"
    assert report["paths"] == ["bin/backups"]
    assert report["failure_count"] == 1
    assert "hint" not in json.dumps(report)


def test_reporting_goes_through_report_error(monkeypatch):
    calls = []

    class Mothership:
        reporting_enabled = True

        async def report_error(self, **kw):
            calls.append(kw)

    import asyncio

    report = {"error_class": "CheckpointSaveFailed.other", "fingerprint": "checkpoint_save_failed:other",
              "failure_count": 1, "paths": [], "box": "leo-x"}
    assert asyncio.run(svc_mod._send_failure_report(report, mothership=Mothership())) is True
    assert calls[0]["error_class"] == "CheckpointSaveFailed.other"
    assert calls[0]["recovered"] is False


# --- F6 ----------------------------------------------------------------------

def test_discard_backups_say_how_old_they_are(repo):
    (repo / "rails" / "app" / "models" / "x.rb").write_text("class X; end\n")
    Service.discard_uncommitted_changes()
    backup = Service.list_discard_backups()[0]
    assert backup["pending"] is True
    assert backup["age_days"] == 0
