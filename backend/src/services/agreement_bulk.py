"""Agreement figures for many samples at once (the statistics page)."""

import logging
import uuid
from collections.abc import Awaitable, Callable

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.annotation import Annotation
from src.models.sample_assignment import SampleAssignment
from src.services import agreement_service

logger = logging.getLogger(__name__)


async def multi_rated(db: AsyncSession, sample_ids: list[uuid.UUID]) -> set[uuid.UUID]:
    """The samples where agreement can be computed: two people drew, or two are
    assigned to annotate (an assigned annotator who has drawn nothing still
    counts as a rater, as in the single-sample figures and the final set)."""
    drawn = (
        await db.execute(
            select(Annotation.sample_id)
            .where(
                Annotation.sample_id.in_(sample_ids),
                Annotation.created_by_id.is_not(None),
                Annotation.is_final.is_(False),
            )
            .group_by(Annotation.sample_id)
            .having(func.count(func.distinct(Annotation.created_by_id)) >= 2)
        )
    ).scalars()
    assigned = (
        await db.execute(
            select(SampleAssignment.sample_id)
            .where(
                SampleAssignment.sample_id.in_(sample_ids),
                SampleAssignment.role == "annotator",
            )
            .group_by(SampleAssignment.sample_id)
            .having(func.count(func.distinct(SampleAssignment.user_id)) >= 2)
        )
    ).scalars()
    return set(drawn) | set(assigned)


async def bulk_agreement(
    db: AsyncSession,
    sample_ids: list[uuid.UUID],
    release: Callable[[], Awaitable[object]] | None = None,
) -> dict[str, dict]:
    """Agreement summaries by sample id, for the samples of ``sample_ids``
    that have two raters or more, each within its own work budget. A sample
    whose computation fails gets ``{"error": "computation_failed"}`` and is
    logged; the others are still computed. The caller has checked who may
    see them; the session is only read, and ``release`` is passed on to
    compute_agreement for each sample."""
    results: dict[str, dict] = {}
    rated = await multi_rated(db, sample_ids)
    for sid in sample_ids:
        if sid not in rated:
            continue
        try:
            figures = await agreement_service.compute_agreement(
                db, sid, budget=agreement_service.bulk_sample_budget(), release=release
            )
        except Exception:
            logger.exception("Agreement of sample %s could not be computed", sid)
            # A database error aborts the transaction, and every later sample
            # would fail the same way. Nothing was written, so roll back and
            # continue with a clean transaction.
            await db.rollback()
            results[str(sid)] = {"error": "computation_failed"}
            continue
        # The per-frame breakdowns are only for a single sample's view: for a
        # list of up to a hundred samples they would add millions of entries
        # that nobody reads. The counts stay.
        figures["per_frame_agreement"] = {}
        figures["spatial_agreement"] = {
            **figures["spatial_agreement"],
            "per_frame": {},
            "one_annotator_ranges": [],
            "some_empty_ranges": [],
        }
        results[str(sid)] = figures
    return results
