"""Which training the service is running now (jobs.current_job), SAM2 or
detector. Both use one training slot, so the training views can show which
job is using it."""

import time

import pytest

import jobs


@pytest.fixture(autouse=True)
def no_jobs(monkeypatch):
    monkeypatch.setattr(jobs.sam2_jobs, "jobs", {})
    monkeypatch.setattr(jobs.detector_jobs, "jobs", {})


def _job(status: str, at: float, **extra) -> dict:
    return {"status": status, "created_at": at, "workspace_id": "w1", **extra}


def test_with_nothing_training_there_is_none():
    assert jobs.current_job() is None


def test_ended_runs_are_not_current():
    now = time.time()
    jobs.sam2_jobs.jobs["old"] = _job("done", now - 600, name="Done before")
    jobs.sam2_jobs.jobs["gone"] = _job("cancelled", now - 300, name="Stopped before")
    assert jobs.current_job() is None


def test_the_earliest_running_training_is_current_with_its_private_fields_left_out():
    now = time.time()
    jobs.detector_jobs.jobs["d1"] = _job(
        "training",
        now - 120,
        kind="detector",
        name="Car detector",
        created_by="someone@example.com",
        cancel=False,
    )
    current = jobs.current_job()
    assert current is not None
    assert current["name"] == "Car detector"
    assert current["kind"] == "detector"
    assert current["created_by"] == "someone@example.com"
    assert "cancel" not in current

    jobs.sam2_jobs.jobs["s1"] = _job("building", now - 30, name="Wound SAM2", traceback="secret")
    assert jobs.current_job()["name"] == "Car detector"
    jobs.detector_jobs.jobs["d1"]["status"] = "done"
    current = jobs.current_job()
    assert current["name"] == "Wound SAM2"
    assert current["kind"] == "sam2"
    assert "traceback" not in current
    assert "traceback" in jobs.sam2_jobs.jobs["s1"]
