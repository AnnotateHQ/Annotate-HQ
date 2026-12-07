"""Who gets a pooled image predictor, and who keeps their embedding.

A predictor stores one image embedding. With it a click is answered at once;
without it the whole frame is embedded again, which takes tens of seconds on
a CPU. These tests drive the allocation rules with stand-in predictors, so
they need neither a checkpoint nor the sam2 package.
"""

import time
import types

import pytest

import memory as service_memory
import model_loading
import predictor_pool as pool
from image_utils import get_image_hash


@pytest.fixture(autouse=True)
def empty_pool(monkeypatch, fake_sam2_predictor):
    """An empty pool, and stand-ins for the loaded weights every predictor shares."""
    for size in model_loading.BASE_SIZES:
        monkeypatch.setitem(model_loading._loaded, ("image", size), types.SimpleNamespace())
    pool.predictor_pool.clear()
    pool.session_predictor_map.clear()
    yield
    pool.predictor_pool.clear()
    pool.session_predictor_map.clear()


@pytest.fixture
def memory(monkeypatch):
    """Set the result of the free-memory check, so the tests do not depend on
    the host."""

    def set_headroom(ok: bool) -> None:
        monkeypatch.setattr(service_memory, "has_memory_headroom", lambda: ok)

    return set_headroom


def _add_free(count: int, last_access: float | None = None) -> None:
    """Add predictors that no session has leased."""
    for _ in range(count):
        pool.predictor_pool.append(
            {
                "predictor": types.SimpleNamespace(),
                "lock": pool.Lock(),
                "image_hash": None,
                "timestamp": None,
                "session_id": None,
                "last_access": time.time() if last_access is None else last_access,
                "base_model": "large",
            }
        )


def _lease(session_id: str, wanted_hash: str | None = None):
    return pool.get_or_create_predictor_for_session(session_id, wanted_hash=wanted_hash)


def test_an_idle_predictor_is_reused_before_a_new_one_is_made(memory):
    _add_free(3, last_access=time.time() - pool.IMAGE_SESSION_TTL_SECONDS - 5)
    memory(True)
    idx, _ = _lease("sess-newframe", "other-frame")
    assert len(pool.predictor_pool) == 3
    assert idx in (0, 1, 2)


def test_a_recently_released_predictor_stays_warm_and_a_new_one_is_made(memory):
    _add_free(1)
    memory(True)
    _lease("sess-fresh", "frame-x")
    assert len(pool.predictor_pool) == 2


def test_the_pool_stops_growing_at_its_size(memory, monkeypatch):
    memory(True)
    monkeypatch.setattr(pool, "MAX_IMAGE_PREDICTORS", 2)
    _lease("cap-a")
    _lease("cap-b")
    idx, _ = _lease("cap-c")
    assert len(pool.predictor_pool) == 2
    # A new session is told the service is busy rather than given a leased predictor.
    assert idx is None
    for entry in pool.predictor_pool:
        entry["last_access"] = time.time() - pool.PREDICTOR_MIN_HOLD_SECONDS - 5
    idx, _ = _lease("cap-c")
    assert idx is not None
    assert len(pool.predictor_pool) == 2


def test_each_session_keeps_a_predictor_of_its_own(memory):
    memory(True)
    idx_a, _ = _lease("sess-a")
    idx_b, _ = _lease("sess-b")
    assert idx_a is not None
    assert idx_b is not None
    assert idx_a != idx_b
    assert pool.session_predictor_map == {"sess-a": idx_a, "sess-b": idx_b}
    assert _lease("sess-a")[0] == idx_a


def test_an_embedding_stays_valid_for_the_whole_lease():
    entry = {"image_hash": "abc", "timestamp": time.time() - 300}
    assert pool.is_predictor_cache_valid(entry, "abc") is True
    assert pool.is_predictor_cache_valid(entry, "different") is False
    assert pool.is_predictor_cache_valid({"image_hash": None, "timestamp": None}, "abc") is False
    assert pool.CACHE_TTL_SECONDS >= pool.IMAGE_SESSION_TTL_SECONDS


def test_under_memory_pressure_an_expired_lease_is_reclaimed(memory):
    memory(True)
    idx_old, _ = _lease("sess-idle")
    entry = pool.predictor_pool[idx_old]
    entry["image_hash"] = "someone-elses-frame"
    entry["timestamp"] = time.time()
    entry["last_access"] = time.time() - pool.PREDICTOR_MIN_HOLD_SECONDS - 60
    memory(False)
    idx_new, entry_new = _lease("sess-active")
    assert idx_new == idx_old
    assert entry_new is not None
    assert "sess-idle" not in pool.session_predictor_map
    assert pool.session_predictor_map.get("sess-active") == idx_new


def test_a_predictor_in_use_is_never_taken(memory):
    memory(True)
    idx_busy, _ = _lease("sess-busy")
    busy = pool.predictor_pool[idx_busy]
    busy["last_access"] = time.time() - pool.PREDICTOR_MIN_HOLD_SECONDS - 60
    busy["image_hash"] = "frame-being-worked-on"
    busy["lock"].acquire()  # its owner is inside the model right now
    memory(False)
    try:
        idx_other, _ = _lease("sess-newcomer")
        assert idx_other is None
        assert busy["image_hash"] == "frame-being-worked-on"
        assert idx_busy not in pool.session_predictor_map.values()
    finally:
        busy["lock"].release()
    # Once that request finishes, the same predictor can be reclaimed.
    idx_after, _ = _lease("sess-newcomer")
    assert idx_after == idx_busy


def test_an_expired_session_still_computing_keeps_its_predictor(memory):
    memory(True)
    idx_slow, _ = _lease("sess-slow")
    slow = pool.predictor_pool[idx_slow]
    slow["last_access"] = time.time() - (pool.IMAGE_SESSION_TTL_SECONDS + 60)
    slow["lock"].acquire()
    try:
        idx_next, _ = _lease("sess-next")
        assert idx_next != idx_slow
    finally:
        slow["lock"].release()


def test_a_session_keeps_its_predictor_for_the_whole_lease(memory):
    memory(True)
    idx_leased, _ = _lease("sess-thinking")
    pool.predictor_pool[idx_leased]["last_access"] = (
        time.time() - pool.IMAGE_SESSION_TTL_SECONDS + 30
    )
    memory(False)
    idx_other, entry_other = _lease("sess-other")
    assert idx_other is None
    assert entry_other is None
    assert pool.session_predictor_map.get("sess-thinking") == idx_leased


def test_a_free_predictor_keeps_its_embedding_for_the_next_session(memory):
    # The editor opens a session per object, so the next object on the same
    # frame is a new session that must still find the frame embedded.
    _add_free(1)
    warm = "hash-of-the-frame-on-screen"
    pool.predictor_pool[0]["image_hash"] = warm
    pool.predictor_pool[0]["timestamp"] = time.time()
    memory(False)
    idx, entry = _lease("sess-next-object")
    assert idx == 0
    assert entry["image_hash"] == warm
    assert pool.is_predictor_cache_valid(entry, warm) is True


def test_a_session_that_clicked_recently_is_never_robbed(memory):
    memory(True)
    idx_working, _ = _lease("sess-working")
    pool.predictor_pool[idx_working]["last_access"] = time.time() - 2
    memory(False)
    idx_third, entry_third = _lease("sess-third")
    assert idx_third is None
    assert entry_third is None
    assert pool.session_predictor_map.get("sess-working") == idx_working
    # Once it has been idle for longer than the minimum lease, it can be reclaimed.
    pool.predictor_pool[idx_working]["last_access"] = time.time() - (
        pool.PREDICTOR_MIN_HOLD_SECONDS + 30
    )
    assert _lease("sess-third")[0] == idx_working


def test_the_cache_key_covers_the_whole_frame():
    same_top = "A" * 200000
    first = same_top + "first-frame-tail"
    second = same_top + "second-frame-tail"
    assert get_image_hash(first) != get_image_hash(second)
    assert get_image_hash(first) == get_image_hash(first)


def test_an_embedding_and_the_record_of_its_frame_change_together(monkeypatch):
    _add_free(1)
    entry = pool.predictor_pool[0]
    calls = []
    entry["predictor"] = types.SimpleNamespace(set_image=calls.append)
    monkeypatch.setattr(pool, "decode_image", lambda data: f"decoded:{data}")

    assert pool.ensure_embedding(entry, "frame-one", "sess-x") is False
    assert len(calls) == 1
    assert entry["image_hash"] == get_image_hash("frame-one")
    assert pool.ensure_embedding(entry, "frame-one", "sess-x") is True
    assert len(calls) == 1
    assert pool.ensure_embedding(entry, "frame-two", "sess-x") is False
    assert len(calls) == 2
    assert entry["image_hash"] == get_image_hash("frame-two")


def test_work_by_someone_else_in_between_keeps_your_embedding(memory):
    memory(True)
    mine, theirs = "hash-my-frame", "hash-their-frame"
    first_idx, first = _lease("mine-obj-1", mine)
    first["image_hash"] = mine
    first["timestamp"] = time.time()
    del pool.session_predictor_map["mine-obj-1"]  # the object is confirmed: released

    other_idx, _ = _lease("theirs-obj-1", theirs)
    assert other_idx != first_idx
    assert pool.predictor_pool[first_idx]["image_hash"] == mine

    again_idx, again = _lease("mine-obj-2", mine)
    assert again_idx == first_idx
    assert pool.is_predictor_cache_valid(again, mine) is True


def test_the_predictor_with_the_wanted_frame_is_chosen(memory):
    _add_free(2)
    memory(True)
    pool.predictor_pool[0].update(image_hash="some-other-frame", timestamp=time.time())
    pool.predictor_pool[1].update(image_hash="the-frame-i-want", timestamp=time.time())
    idx, entry = _lease("sess-picky", "the-frame-i-want")
    assert idx == 1
    assert pool.is_predictor_cache_valid(entry, "the-frame-i-want") is True


def test_an_expired_match_is_not_reported_as_a_hit(memory):
    _add_free(1)
    memory(False)
    pool.predictor_pool[0].update(
        image_hash="stale-frame",
        timestamp=time.time() - pool.CACHE_TTL_SECONDS - 60,
        last_access=time.time() - 5,
    )
    idx, entry = _lease("sess-stale", "stale-frame")
    assert idx == 0
    assert pool.is_predictor_cache_valid(entry, "stale-frame") is False


def test_with_memory_to_spare_a_warm_predictor_is_left_alone(memory):
    memory(True)
    warm_idx, warm = _lease("sess-warm", "frame-w")
    warm["image_hash"] = "frame-w"
    warm["timestamp"] = time.time()
    del pool.session_predictor_map["sess-warm"]
    other_idx, _ = _lease("sess-other", "frame-z")
    assert other_idx != warm_idx
    assert pool.predictor_pool[warm_idx]["image_hash"] == "frame-w"


def test_with_no_memory_to_spare_the_coldest_free_predictor_is_taken(memory):
    _add_free(2)
    pool.predictor_pool[0]["last_access"] = time.time() - 10
    pool.predictor_pool[1]["last_access"] = time.time() - 400
    memory(False)
    assert _lease("sess-tight", "frame-none")[0] == 1


def test_with_nothing_to_take_the_answer_is_a_refusal(memory):
    memory(False)
    assert _lease("sess-only") == (None, None)


def test_a_session_never_reclaims_from_itself(memory):
    memory(True)
    idx, _ = _lease("sess-solo")
    memory(False)
    assert _lease("sess-solo")[0] == idx
    assert pool.session_predictor_map.get("sess-solo") == idx
