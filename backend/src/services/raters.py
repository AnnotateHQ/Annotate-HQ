"""Resolve a sample's annotators and reviewers.

The roster combines two sources: the multi-rater ``sample_assignments`` rows
and the legacy single-person ``assigned_to_id`` / ``reviewer_id`` columns. Every
export and statistics path needs this rule, so it is defined here once.
"""

import uuid

from src.models.sample import Sample


def rater_ids(sample: Sample) -> tuple[set[uuid.UUID], set[uuid.UUID]]:
    """Return ``(annotator_ids, reviewer_ids)`` for a sample.

    Requires the ``assignments`` relationship to be loaded. Roles other than
    annotator/reviewer are ignored (they aren't raters of the data).
    """
    annotators: set[uuid.UUID] = set()
    reviewers: set[uuid.UUID] = set()
    if sample.assigned_to_id:
        annotators.add(sample.assigned_to_id)
    if sample.reviewer_id:
        reviewers.add(sample.reviewer_id)
    for asg in sample.assignments:
        if asg.role == "reviewer":
            reviewers.add(asg.user_id)
        elif asg.role == "annotator":
            annotators.add(asg.user_id)
    return annotators, reviewers
