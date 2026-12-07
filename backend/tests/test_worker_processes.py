"""The worker process starts the way the compose file starts it.

Unit tests call the workers' functions directly, so a module that no longer
runs its loop when started as a program (``python -m src.workers.tracker``)
passes all of them while the deployed process exits at once, and no Track,
Detect or TotalSegmentator run is ever taken up.
"""

import os
import subprocess
import sys
import time

from tests.database import BACKEND_ROOT, TEST_SA_URL

# Long enough for the process to import everything and enter its loop.
STARTUP_SECONDS = 5


async def test_the_tracker_process_keeps_running_when_started_as_a_module(db_session):
    env = {**os.environ, "ANNOTATEHQ_DATABASE_URL": TEST_SA_URL}
    proc = subprocess.Popen(
        [sys.executable, "-m", "src.workers.tracker"],
        cwd=BACKEND_ROOT,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    try:
        time.sleep(STARTUP_SECONDS)
        assert proc.poll() is None, (proc.stderr.read() if proc.stderr else b"").decode()[-2000:]
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
