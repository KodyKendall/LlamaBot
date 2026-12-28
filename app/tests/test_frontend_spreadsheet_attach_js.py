"""Run the dependency-free Node tests for spreadsheets added as attachments (LP-73)."""

import subprocess
from pathlib import Path


def test_spreadsheet_attach_uploads_node_suite():
    app_root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        ["node", "--experimental-default-type=module", "--test",
         "tests/js/spreadsheet_attach_uploads.test.mjs"],
        cwd=app_root, capture_output=True, text=True, timeout=30, check=False,
    )
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"


def test_send_waits_for_uploads_before_it_reads_the_message():
    """index.js needs a whole page to run, so pin the order in sendMessage itself."""
    source = (Path(__file__).resolve().parents[1] / "frontend/chat/index.js").read_text()
    body = source.split("async sendMessage(", 1)[1]
    assert body.index("waitForUploads()") < body.index("input.value.trim()")
    assert body.index("waitForUploads()") < body.index("getAttachments()")
