"""LP-68: LlamaBot's pages load the mothership's session recorder.

Which boxes record is decided on the mothership. The box itself only refuses on
ZDR / institutional boxes, and has a kill switch: LLAMABOT_SESSION_REPLAY=false.
"""
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.models import User

TAG = '<script src="https://llamapress.ai/replay/box.js" async></script>'

ENGINEER = User(id=7, username="leo-replay", email="ann@example.com", password_hash="h",
                role="engineer", is_admin=True, is_active=True)


@pytest.fixture(autouse=True)
def _replay_on(monkeypatch):
    monkeypatch.delenv("LLAMABOT_SESSION_REPLAY", raising=False)
    monkeypatch.delenv("INSTITUTIONAL", raising=False)
    with patch("app.agents.leonardo.zdr.enforced", return_value=False):
        yield


@pytest.fixture
def client():
    from app.dependencies import get_current_user
    from main import app

    patches = [
        patch("app.routers.ui.has_any_users", return_value=True),
        patch("app.routers.ui.try_authenticate", return_value=ENGINEER),
        patch("app.routers.api.get_site_setting", return_value="false"),
    ]
    for p in patches:
        p.start()
    app.dependency_overrides[get_current_user] = lambda: ENGINEER
    try:
        with TestClient(app, base_url="https://testserver") as c:
            yield c
    finally:
        app.dependency_overrides.clear()
        for p in patches:
            p.stop()


def head(html):
    return html[: html.index("</head>")]


@pytest.mark.parametrize("path", ["/", "/settings/environment", "/login"])
def test_page_loads_the_recorder_in_its_head(client, path):
    resp = client.get(path)
    assert resp.status_code == 200
    assert TAG in head(resp.text)


def test_register_page_loads_the_recorder():
    from main import app

    with patch("app.routers.ui.has_any_users", return_value=False), \
            TestClient(app, base_url="https://testserver") as c:
        resp = c.get("/register")
    assert resp.status_code == 200
    assert TAG in head(resp.text)


def test_chat_names_the_signed_in_user_before_the_recorder(client):
    html = head(client.get("/").text)
    assert 'window.LP_REPLAY_USER = "ann@example.com";' in html
    assert html.index("LP_REPLAY_USER") < html.index(TAG)


def test_login_page_names_nobody(client):
    assert "LP_REPLAY_USER" not in client.get("/login").text


def test_user_value_cannot_close_the_script():
    from app.services.session_replay import inject

    html = inject("<html><head></head><body></body></html>", user='x"</script><script>alert(1)')
    assert "</script><script>alert(1)" not in html


@pytest.mark.parametrize("path", ["/", "/settings/environment", "/login"])
def test_kill_switch_removes_it(client, monkeypatch, path):
    monkeypatch.setenv("LLAMABOT_SESSION_REPLAY", "false")
    body = client.get(path).text
    assert "replay/box.js" not in body
    assert "LP_REPLAY_USER" not in body


@pytest.mark.parametrize("path", ["/", "/settings/environment", "/login"])
def test_zdr_box_never_loads_it(client, path):
    with patch("app.agents.leonardo.zdr.enforced", return_value=True):
        body = client.get(path).text
    assert "replay/box.js" not in body


def test_institutional_box_never_loads_it(client, monkeypatch):
    monkeypatch.setenv("INSTITUTIONAL", "1")
    assert "replay/box.js" not in client.get("/").text


def test_unreadable_zdr_state_fails_closed():
    from app.services.session_replay import enabled

    with patch("app.agents.leonardo.zdr.enforced", side_effect=RuntimeError("boom")):
        assert enabled() is False
