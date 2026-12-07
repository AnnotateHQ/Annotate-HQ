"""What the tracking worker tests share: a fake AI service and video stream,
the `world` fixture that sets them up on the project's sample, and helpers to
draw, start a run and read back what it wrote."""

import uuid
from fractions import Fraction

import pytest_asyncio
from sqlalchemy import select

from src.db.engine import async_session_factory
from src.models.annotation import Annotation
from src.models.tracking import TrackedObject, TrackedShape, TrackingRun, TrackingStatus
from src.services import stream_frames, tracking_masks
from src.services.stream_frames import Segment, StreamInfo
from src.services.tracking_ai import (
    StoppedEarly,
)
from src.workers import tracker

FRAMES = 1200
#: Annotation space: 1280 x 720. The capture is 1024 x 576, a scale of 0.8.
HERE = [[100.0, 100.0], [200.0, 100.0], [200.0, 200.0], [100.0, 200.0]]
AWAY = [[900.0, 500.0], [1000.0, 500.0], [1000.0, 600.0], [900.0, 600.0]]
#: The same place as HERE, in capture coordinates.
FOUND = [[80, 80], [160, 80], [160, 160], [80, 160]]


class FakeAI:
    """Finds each object where it was seeded, on every frame it is given."""

    def __init__(self):
        self.sessions: list[dict] = []
        self.room = 1000
        self.fail: list[Exception] = []
        self.during_propagate = None
        self.closed = 0
        self.lost_from: dict[int, int] = {}  # seat -> frame it is no longer found from
        # Find each object where its own seed put it, not all in one place.
        self.by_seed = False
        self.gaps: dict[int, tuple[int, int]] = {}  # seat -> (from, to) not found
        self.tiny: dict[int, tuple[int, int]] = {}  # seat -> (from, to) with no outline
        # Outlines to answer with on given frames, by seat, in capture coordinates.
        self.rings_on: dict[int, dict[int, list]] = {}
        self.points_asked: list[tuple] = []
        # Outlines requested when shapes are joined into one, and what to answer
        # with instead.
        self.unions: list[list] = []
        self.union_fails: Exception | None = None
        # Frames a stopped job had got through, as the service gives them.
        self.done_before_stop: int | None = None
        # The workspace's fine-tuned models, as the service lists them.
        self.models: list[dict] = []
        # The workspace's model choice; None: each label uses its active model.
        self.choice: dict | None = None

    async def frame_limit(self, width, height):
        return self.room

    async def workspace_models(self, workspace_id):
        return [{**m, "workspace_id": workspace_id} for m in self.models]

    async def model_choice(self, workspace_id):
        if self.choice is not None:
            return self.choice
        return {
            "all": None,
            "labels": {m["label_id"]: m["model_id"] for m in self.models if m.get("active")},
        }

    async def open_session(self, frames, numbers, base_model, model_id):
        if self.fail:
            raise self.fail.pop(0)
        self.sessions.append(
            {"numbers": list(numbers), "seeds": [], "model": model_id, "base": base_model}
        )
        return str(len(self.sessions))

    async def seed_mask(self, session, position, seat, mask):
        self.sessions[int(session) - 1]["seeds"].append((position, seat, "mask", mask))

    async def seed_box(self, session, position, seat, box):
        self.sessions[int(session) - 1]["seeds"].append((position, seat, "box", box))
        return tracking_masks.to_png(tracking_masks.draw_rings([FOUND], 1.0, (1024, 576)))

    async def mask_from_points(self, picture, points, negatives, min_area, base_model, model_id):
        self.points_asked.append((points, negatives, min_area, base_model, model_id))
        x, y = points[0]
        ring = [[x, y], [x + 100, y], [x + 100, y + 100], [x, y + 100]]
        return tracking_masks.to_png(tracking_masks.draw_rings([ring], 1.0, (1024, 576)))

    async def propagate(self, session, seats, keep_going, outline=None, on_progress=None):
        self.outline = outline
        await keep_going()
        if on_progress is not None:
            await on_progress(50, 2)
        numbers = self.sessions[int(session) - 1]["numbers"]
        if self.during_propagate is not None:
            call, self.during_propagate = self.during_propagate, None
            await call()
            try:
                await keep_going()
            except StoppedEarly as stop:
                if self.done_before_stop is not None:
                    stop.results = {
                        str(seat): {
                            str(n): {"polygons": [FOUND]} for n in numbers[: self.done_before_stop]
                        }
                        for seat in seats
                    }
                raise
        out = {}
        for seat in seats:
            gone = self.lost_from.get(seat)
            gap = self.gaps.get(seat, (0, 0))
            tiny = self.tiny.get(seat, (0, 0))
            ring = self._ring_of(session, seat)
            out[str(seat)] = {
                str(n): {"polygons": [], "area": 40}
                if tiny[0] <= n < tiny[1]
                else {
                    "polygons": self.rings_on.get(seat, {}).get(n, [ring])
                    if (gone is None or n < gone) and not gap[0] <= n < gap[1]
                    else []
                }
                for n in numbers
            }
        return out

    def _ring_of(self, session, seat):
        if not self.by_seed:
            return FOUND
        for _position, s, kind, mask in self.sessions[int(session) - 1]["seeds"]:
            if s == seat and kind == "mask":
                x0, y0, x1, y1 = tracking_masks.from_png(mask).getbbox()
                return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
        return FOUND

    async def mask_at(self, session, seat, position):
        ring = self._ring_of(session, seat)
        return tracking_masks.to_png(tracking_masks.draw_rings([ring], 1.0, (1024, 576)))

    async def close_session(self, session):
        self.closed += 1

    async def union_outlines(self, frames, size, epsilon_factor, min_area):
        """The box around each frame's rings: enough to see what went in."""
        if self.union_fails is not None:
            raise self.union_fails
        self.unions.append(frames)
        out = []
        for rings in frames:
            xs = [p[0] for ring in rings for p in ring]
            ys = [p[1] for ring in rings for p in ring]
            x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
            out.append([[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]])
        return out

    async def aclose(self):
        pass


@pytest_asyncio.fixture
async def world(project, make_label, set_dataset_row, monkeypatch):
    await set_dataset_row(
        project["ds"]["id"],
        video_status="ready",
        hls_path="streams",
        frame_count=FRAMES,
        fps=30.0,
        width=1280,
        height=720,
    )
    info = StreamInfo("streams", Fraction(30), 1280, 720, (Segment("a.ts", 0, FRAMES),))
    read: list[tuple[int, int, int]] = []

    async def read_frames(_info, first, count, step=1):
        read.append((first, count, step))
        return [b"jpeg"] * count

    monkeypatch.setattr(stream_frames, "open_stream", lambda *a: info)
    monkeypatch.setattr(stream_frames, "read_frames", read_frames)
    ai = FakeAI()
    worker = tracker.Worker(ai)
    label = await make_label(project["owner"], project["ws"]["id"])
    yield {
        **project,
        "sid": project["sample"]["id"],
        "label": label,
        "ai": ai,
        "worker": worker,
        "factory": async_session_factory,
        "read": read,
    }


async def draw(world, frame, points=HERE, **over):
    r = await world["owner"].post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": world["label"]["id"],
            "frame_number": frame,
            "annotation_type": "polygon",
            "geometry": {"points": points},
            **over,
        },
    )
    assert r.status_code == 201, r.text


async def start(world, **body):
    r = await world["owner"].post("/api/tracking/runs", {"sample_id": world["sid"], **body})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def run_to_end(world, passes=50):
    for _ in range(passes):
        await world["worker"].one_pass()
        run = await the_run(world)
        if run.status not in (TrackingStatus.queued, TrackingStatus.running):
            return run
    raise AssertionError("the run did not end")


def own_frames(session: dict) -> list[int]:
    """A session's frames without those kept after the chunk's own (lower
    numbers: earlier hand-drawn frames)."""
    numbers = session["numbers"]
    out = numbers[:1]
    for n in numbers[1:]:
        if n < out[-1]:
            break
        out.append(n)
    return out


async def the_run(world, run_id=None) -> TrackingRun:
    async with world["factory"]() as db:
        stmt = select(TrackingRun).order_by(TrackingRun.created_at.desc()).limit(1)
        if run_id:
            stmt = select(TrackingRun).where(TrackingRun.id == run_id)
        return (await db.execute(stmt)).scalar_one()


async def shapes(world) -> dict[int, int]:
    """Frame -> number of shapes on it."""
    async with world["factory"]() as db:
        rows = (await db.execute(select(TrackedShape.frame_number))).scalars().all()
    out: dict[int, int] = {}
    for f in rows:
        out[f] = out.get(f, 0) + 1
    return out


async def objects(world) -> list[TrackedObject]:
    async with world["factory"]() as db:
        return list(
            (await db.execute(select(TrackedObject).order_by(TrackedObject.start_frame)))
            .scalars()
            .all()
        )


async def post_shape(world, frame, points=HERE, kind="polygon", **over) -> str:
    r = await world["owner"].post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": world["label"]["id"],
            "frame_number": frame,
            "annotation_type": kind,
            "geometry": {"points": points},
            **over,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def annotation(world, ann_id) -> Annotation:
    async with world["factory"]() as db:
        return await db.get(Annotation, uuid.UUID(ann_id))
