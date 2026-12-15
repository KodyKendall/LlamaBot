"""LP-66 (inbox item 7): auto-save never commits the box's runtime state under .leonardo/.

U of U prod, 2026-12-14: the "Saved all earlier work" auto-save committed only
`.leonardo/zdr_lock.json`, a server-only commit that blocked every production deploy.
Files LlamaBot or the server write about THIS box (ZDR lock, pushed policy, the
model registry file, instance.json, ChatGPT auth) are never user work. User content
that lives in .leonardo/ (LEONARDO.md, BOOTSTRAP.md, brand, skills) still saves.
"""
import pytest

from app.services import checkpoint_service as svc_mod
from app.tests.test_leo_autosave import _git, repo  # noqa: F401 - fixture

Service = svc_mod.CheckpointService

RUNTIME = [
    ".leonardo/zdr_lock.json",
    ".leonardo/model_policy.json",
    ".leonardo/models.json",
    ".leonardo/openrouter_models.json",
    ".leonardo/instance.json",
    ".leonardo/last_update.json",
    ".leonardo/update.log",
    ".leonardo/chatgpt-auth/1/auth.json",
]


@pytest.mark.parametrize("path", RUNTIME)
def test_box_runtime_state_is_never_saved(path):
    assert svc_mod.is_never_saved(path)


@pytest.mark.parametrize("path", [".leonardo/LEONARDO.md", ".leonardo/BOOTSTRAP.md",
                                  ".leonardo/brand.json", ".leonardo/skills/x/SKILL.md"])
def test_user_content_in_leonardo_still_saves(path):
    assert not svc_mod.is_never_saved(path)


def test_a_save_leaves_the_zdr_lock_out(repo):
    leo = repo / ".leonardo"
    leo.mkdir(exist_ok=True)
    (leo / "zdr_lock.json").write_text('{"enabled": true}\n')
    (leo / "LEONARDO.md").write_text("# memory\n")
    Service.create_checkpoint(thread_id="t", description="d")
    tracked = _git(repo, "ls-files").split()
    assert ".leonardo/zdr_lock.json" not in tracked
    assert ".leonardo/LEONARDO.md" in tracked
