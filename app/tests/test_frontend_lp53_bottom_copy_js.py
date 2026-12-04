"""Run the Node tests for LP-53's bottom Copy button (0.7.25).

The pipeline only runs node through these pytest shims; the
--experimental-default-type=module flag is load-bearing on the container's node 18.
"""

import subprocess
from pathlib import Path


def test_lp53_bottom_copy_button_node_suite():
    app_root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [
            "node",
            "--experimental-default-type=module",
            "--test",
            "tests/js/lp53_bottom_copy_button.test.mjs",
        ],
        cwd=app_root,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )

    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
