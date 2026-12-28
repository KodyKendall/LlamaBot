"""LP-73 / LP-76: what Leo is told about spreadsheets it could not read."""
import httpx
import pytest
from fastapi import FastAPI, HTTPException

from app.lib.llamapress_api import _format_upload
from app.routers import api
from app.websocket.request_handler import RequestHandler


@pytest.mark.parametrize("name,mime", [
    ("leads.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ("LEADS.CSV", "text/csv"),
])
def test_a_spreadsheet_from_an_old_page_is_reported_as_not_received(name, mime):
    content = RequestHandler(FastAPI())._build_message_content({
        "message": "total this", "llm_model": "gemini-3-flash",
        "attachments": [{"filename": name, "mime_type": mime, "data": "QUJD"}],
    })
    text = content if isinstance(content, str) else " ".join(b.get("text", "") for b in content)
    assert name in text and "Upload file" in text
    assert "Gemini" not in text, "no model choice helps"


def test_password_and_damage_are_only_claimed_when_the_gem_says_so():
    def note(**extra):
        return _format_upload({"name": "a.xlsx", "status": "failed", "total_chars": 0, **extra}, 0)

    assert "password" in note(reason="password_protected")
    assert "damaged" in note(reason="damaged")
    for payload in ({}, {"reason": "reader_error"}, {"reason": "something_new"}):
        assert "password" not in note(**payload) and "is damaged" not in note(**payload)


class _Client:
    def __init__(self, **_):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    async def get(self, url):
        return httpx.Response(200, content=b"PK", request=httpx.Request("GET", url))


@pytest.mark.asyncio
async def test_signup_import_accepts_xlsm_and_still_refuses_other_types(tmp_path, monkeypatch):
    monkeypatch.setattr(api, "IMPORTS_DIR", str(tmp_path))
    monkeypatch.setattr(httpx, "AsyncClient", _Client)
    user = type("U", (), {"username": "admin"})()

    body = api.ImportFromS3Request(url="https://example.com/x", filename="book.xlsm")
    assert (await api.api_import_excel_from_s3(body, user))["filename"] == "book.xlsm"
    assert (tmp_path / "book.xlsm").read_bytes() == b"PK"

    with pytest.raises(HTTPException) as refused:
        await api.api_import_excel_from_s3(api.ImportFromS3Request(url="https://example.com/x", filename="a.exe"), user)
    assert refused.value.status_code == 400
