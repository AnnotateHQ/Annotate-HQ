"""The training job registry shared by SAM2 fine-tunes and detectors."""

import time

import jobs


def test_an_ending_job_is_stamped_and_pruned_once_its_time_is_up():
    registry = jobs.JobRegistry("sam2")
    registry.add("a", {"status": "training", "created_at": time.time()})
    registry.set("a", status="done")
    assert registry.get("a")["finished_at"] <= time.time()
    registry.add("b", {"status": "queued", "created_at": time.time()})
    assert set(registry.jobs) == {"a", "b"}

    registry.jobs["a"]["finished_at"] = time.time() - jobs.KEEP_SECONDS - 1
    registry.add("c", {"status": "queued", "created_at": time.time()})
    assert set(registry.jobs) == {"b", "c"}


def test_running_jobs_are_never_pruned():
    registry = jobs.JobRegistry("detector")
    registry.jobs["old"] = {"status": "training", "created_at": 0}
    registry.add("new", {"status": "queued", "created_at": time.time()})
    assert set(registry.jobs) == {"old", "new"}
    assert [j["kind"] for j in registry.running()] == ["detector", "detector"]


def test_only_a_stoppable_job_can_be_cancelled_and_a_workspace_stops_its_own():
    registry = jobs.JobRegistry("sam2")
    registry.jobs.update(
        {
            "mine": {"status": "training", "workspace_id": "w1"},
            "other": {"status": "training", "workspace_id": "w2"},
            "ended": {"status": "done", "workspace_id": "w1"},
        }
    )
    assert registry.cancel("ended") is False
    assert registry.cancel("missing") is False
    assert registry.cancel_workspace("w1") == 1
    assert registry.flag("mine", "cancel")
    assert not registry.flag("other", "cancel")


def test_stop_and_keep_waits_for_a_scored_epoch():
    registry = jobs.JobRegistry("sam2")
    registry.jobs["t"] = {"status": "training"}
    assert registry.finish("t") is False
    assert "first epoch" in registry.why_not_finish("t")
    registry.jobs["t"]["history"] = [{"epoch": 1}]
    assert registry.why_not_finish("t") is None
    assert registry.finish("t") is True
    assert registry.flag("t", "finishing")
    assert "while the model is training" in jobs.why_not_finish({"status": "building"})
    assert "while the model is training" in jobs.why_not_finish(None)
