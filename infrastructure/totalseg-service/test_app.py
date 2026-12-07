"""The web process of the TotalSegmentator service: reporting, stopping and
pruning runs. Stand-in processes replace run_job.py; no model is needed."""

import json
import subprocess
import time

import pytest

import app as service


class FakeProcess:
    """A run's process: running until it is given an exit code."""

    def __init__(self, code=None, stubborn=False):
        self.code = code
        self.stubborn = stubborn
        self.killed = False

    def poll(self):
        return self.code

    def kill(self):
        self.killed = True
        if not self.stubborn:
            self.code = -9

    def wait(self, timeout=None):
        if self.stubborn:
            raise subprocess.TimeoutExpired("run_job.py", timeout)
        return self.code


@pytest.fixture(autouse=True)
def no_jobs(monkeypatch):
    monkeypatch.setattr(service, "_jobs", {})


@pytest.fixture
def client():
    return service.app.test_client()


def _add(tmp_path, job_id, process, result=None):
    folder = tmp_path / job_id
    folder.mkdir()
    if result is not None:
        (folder / "result.json").write_text(json.dumps(result))
    service._jobs[job_id] = {"process": process, "folder": str(folder), "started": time.time() - 5}
    return folder


def test_a_finished_runs_result_is_sent_from_its_file(client, tmp_path):
    answer = {"shape": [2, 3, 4], "structures": {"liver": {"0": [[[0, 0], [1, 0], [1, 1]]]}}}
    _add(tmp_path, "done", FakeProcess(code=0), result=answer)
    resp = client.get("/jobs/done/result")
    assert resp.status_code == 200
    assert resp.mimetype == "application/json"
    assert resp.get_json() == answer
    resp.close()


def test_a_run_still_going_has_no_result_yet(client, tmp_path):
    _add(tmp_path, "going", FakeProcess())
    assert client.get("/jobs/going/result").status_code == 409
    assert client.get("/jobs/going").get_json()["status"] == "running"


def test_an_ended_run_nobody_asked_about_is_pruned(client, tmp_path, monkeypatch):
    monkeypatch.setattr(service, "KEEP_SECONDS", -1)
    forgotten = _add(tmp_path, "forgotten", FakeProcess(code=0), result={})
    _add(tmp_path, "going", FakeProcess())
    assert client.get("/jobs/going").status_code == 200
    assert "forgotten" not in service._jobs
    assert not forgotten.exists()
    assert "going" in service._jobs


def test_a_run_that_will_not_stop_is_answered_in_json_and_kept_listed(client, tmp_path):
    folder = _add(tmp_path, "stuck", FakeProcess(stubborn=True))
    resp = client.delete("/jobs/stuck")
    assert resp.status_code == 503
    assert resp.get_json() == {"stopped": False, "error": "The run did not stop in time."}
    assert "stuck" in service._jobs
    assert folder.exists()
    assert client.get("/health").get_json()["busy"] is True


def test_a_stopped_run_is_forgotten_with_its_folder(client, tmp_path):
    process = FakeProcess()
    folder = _add(tmp_path, "run", process)
    assert client.delete("/jobs/run").get_json() == {"stopped": True}
    assert process.killed
    assert "run" not in service._jobs
    assert not folder.exists()
    assert client.delete("/jobs/run").get_json() == {"stopped": False}


def test_an_unknown_route_answers_in_json(client):
    resp = client.get("/no/such/route")
    assert resp.status_code == 404
    assert "error" in resp.get_json()
