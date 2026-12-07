"""How long Track runs take, and when one waiting gets its turn: the worker's
turns played out with each run's pace (tracking_eta)."""

import uuid
from datetime import UTC, datetime, timedelta

from src.models.detection import DetectionRun
from src.models.segment import SegmentRun
from src.models.tracking import TrackingPhase, TrackingRun, TrackingStatus
from src.services.tracking_eta import MIN_FRAMES, Seat, schedule, seat_of

NOW = datetime(2026, 11, 25, 12, 0, tzinfo=UTC)


def seat(left, *, chunk=100, pace=1.0, owner=None, last=None, created=0.0, busy_left=None):
    return Seat(
        id=uuid.uuid4(),
        owner=owner or uuid.uuid4(),
        left=left,
        chunk=chunk,
        pace=pace,
        last=last,
        created=created,
        busy_left=busy_left,
    )


def test_a_run_alone_ends_when_its_frames_are_done_at_its_pace():
    run = seat(300, pace=2.0, busy_left=40, last=-60.0)
    (e,) = schedule([run], {}).values()
    assert e.seconds_left == 600
    assert e.next_turn is None


def test_runs_take_turns_chunk_by_chunk_and_each_waits_for_the_others():
    """A newcomer goes after the chunk under way, then the two take turns."""
    a = seat(200, pace=1.0, busy_left=100, last=-500.0)
    b = seat(100, pace=2.0, created=-10.0)
    out = schedule([a, b], {a.owner: -500.0})
    # a's chunk ends at 100, b's whole run at 100 + 200, then a's last chunk.
    assert out[b.id].next_turn == 100
    assert out[b.id].seconds_left == 300
    assert out[a.id].seconds_left == 400


def test_turns_go_person_by_person_then_run_by_run():
    """Someone with two runs has one turn for each turn of someone with one."""
    p = uuid.uuid4()
    busy = seat(100, pace=1.0, owner=p, busy_left=100, last=-900.0)
    p2 = seat(100, pace=1.0, owner=p, last=-800.0, created=-1000.0)
    q = seat(200, pace=1.0, last=-700.0, created=-900.0)
    out = schedule([busy, p2, q], {p: -800.0, q.owner: -700.0})
    # After the busy chunk (p's turn at 100): q at 100-200, p2 at 200-300, q at 300-400.
    assert out[busy.id].seconds_left == 100
    assert out[q.id].next_turn == 100
    assert out[p2.id].next_turn == 200
    assert out[p2.id].seconds_left == 300
    assert out[q.id].seconds_left == 400


def test_a_run_with_no_pace_yet_goes_at_the_others_middle_pace():
    a = seat(100, pace=3.0, busy_left=100)
    b = seat(100, pace=None, created=-5.0)
    out = schedule([a, b], {})
    assert out[b.id].next_turn == 300
    assert out[b.id].seconds_left == 600


def test_with_no_pace_known_at_all_no_time_is_given():
    a = seat(100, pace=None, busy_left=50)
    b = seat(100, pace=None)
    out = schedule([a, b], {})
    assert all(e.seconds_left is None and e.next_turn is None for e in out.values())


def test_with_no_pace_known_the_next_turn_is_still_given():
    """Nobody has a pace and nothing is under way: the first in line starts
    now, and how long it takes is not known, nor anything after it."""
    a = seat(100, pace=None, created=-20.0)
    b = seat(100, pace=None, created=-10.0)
    out = schedule([a, b], {})
    assert out[a.id].next_turn == 0
    assert out[a.id].seconds_left is None
    assert out[b.id].next_turn is None


def test_a_run_with_nothing_left_ends_at_the_next_turn():
    """Its last checks take seconds, and the worker takes it first."""
    a = seat(300, pace=1.0, busy_left=50)
    done = seat(0, pace=1.0, last=-5.0)
    out = schedule([a, done], {})
    assert out[done.id].seconds_left == 50


def run(**over):
    values = {
        "id": uuid.uuid4(),
        "sample_id": uuid.uuid4(),
        "created_by_id": uuid.uuid4(),
        "status": TrackingStatus.running,
        "start_frame": 0,
        "end_frame": 999,
        "step": 1,
        "phase": TrackingPhase.forward.value,
        "frontier": 499,
        "frames_total": 1000,
        "frames_done": 500,
        "chunk_done": 0,
        "chunk_frames": 250,
        "seconds_tracking": 1000.0,
        "stop_requested": False,
        "created_at": NOW - timedelta(hours=1),
        "last_chunk_at": NOW - timedelta(minutes=5),
    }
    values.update(over)
    return TrackingRun(**values)


def test_the_chunk_under_way_counts_as_it_goes():
    """Frames done in the chunk under way, and the time spent on it, count, so
    the time left does not stand still for a whole chunk."""
    r = run(
        lease_until=NOW + timedelta(minutes=1),
        chunk_started_at=NOW - timedelta(seconds=200),
        chunk_done=100,
    )
    s = seat_of(r, NOW)
    assert s is not None
    # 1,200 seconds over 600 frames.
    assert s.pace == 2.0
    assert s.left == 400
    assert s.busy_left == 150
    (e,) = schedule([s], {}).values()
    assert e.seconds_left == 800


def test_between_chunks_the_chunks_figures_no_longer_count():
    """A lease that has run out means the worker is gone, so the chunk's
    figures no longer count and its chunk is tracked again."""
    r = run(lease_until=NOW - timedelta(seconds=5), chunk_done=100, chunk_started_at=NOW)
    s = seat_of(r, NOW)
    assert s is not None
    assert s.busy_left is None
    assert s.left == 500
    assert s.pace == 2.0


def test_a_first_chunk_gives_no_pace_before_a_few_frames():
    r = run(
        frames_done=0,
        seconds_tracking=0.0,
        chunk_done=MIN_FRAMES - 1,
        lease_until=NOW + timedelta(minutes=1),
        chunk_started_at=NOW - timedelta(seconds=90),
    )
    s = seat_of(r, NOW)
    assert s is not None
    assert s.pace is None


def test_a_run_asked_to_stop_or_with_no_owner_takes_no_more_turns():
    assert seat_of(run(stop_requested=True), NOW) is None
    assert seat_of(run(created_by_id=None), NOW) is None


def test_a_run_checking_its_result_has_nothing_left():
    s = seat_of(run(phase=TrackingPhase.tidying.value), NOW)
    assert s is not None
    assert s.left == 0


def test_a_detect_run_gives_its_time_left_from_its_pace_since_it_began():
    r = DetectionRun(
        status=TrackingStatus.running,
        started_at=datetime.now(UTC) - timedelta(seconds=100),
        frames_done=50,
        frames_total=150,
    )
    assert r.seconds_left is not None
    assert 199 <= r.seconds_left <= 201
    r.frames_done = 0
    assert r.seconds_left is None
    r.frames_done, r.status = 50, TrackingStatus.done
    assert r.seconds_left is None


def test_a_totalsegmentator_run_gives_its_time_left_from_its_share_done():
    r = SegmentRun(
        status=TrackingStatus.running,
        started_at=datetime.now(UTC) - timedelta(seconds=60),
        progress=0.25,
    )
    assert r.seconds_left is not None
    assert 179 <= r.seconds_left <= 181
    r.progress = 0.01
    assert r.seconds_left is None
