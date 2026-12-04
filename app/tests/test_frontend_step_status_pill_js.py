"""Run the dependency-free Node tests for the LP-58 step status pill."""

import subprocess
from pathlib import Path


def test_step_status_pill_node_suite():
    app_root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [
            "node",
            "--experimental-default-type=module",
            "--test",
            "tests/js/step_status_pill.test.mjs",
        ],
        cwd=app_root,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )

    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
