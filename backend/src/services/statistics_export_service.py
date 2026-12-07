"""Exhaustive statistics export: a ZIP of CSV tables for one organization.

Everything the Statistics page shows, plus the raw rows behind it, so the data
is usable for downstream analysis:

- samples.csv               one row per sample (status, frames, per-type
                            annotation counts, total time, and that sample's
                            inter-rater agreement: shapes, events, kappa,
                            overall).
- time_per_user_sample.csv  each annotator's / reviewer's own logged time on
                            each sample (not the shared sample total).
- members.csv               per-person totals (samples by role + status, time).
- agreement_per_frame.csv   per-frame IoU + overall agreement for multi-annotator
                            samples (the fine-grained spatial agreement), how
                            many annotators drew on each frame, and the pair of
                            annotators who agree least on each frame.
- agreement_pairs.csv       which annotators agree on what: per frame, pair of
                            annotators and label, their shapes' overlap; per
                            frame range, pair and event label, whether both
                            tagged it or only one.
- status_transitions.csv    the full status history, for state-timing analysis.

Computed entirely server-side (accurate kappa/IoU, no client round-trips).
The ZIP is built in memory and sent as one response (routes/exports.py), with
the agreement of every sample that has several raters computed in the same
request, each within its own budget (agreement_service.bulk_sample_budget).
"""

import asyncio
import csv
import io
import re
import uuid
import zipfile
from dataclasses import dataclass, field
from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.models.annotation import Annotation
from src.models.dataset import Dataset
from src.models.label import Label
from src.models.organization import Organization, OrganizationMember
from src.models.sample import Sample
from src.models.sample_time_log import SampleTimeLog
from src.models.status_log import SampleStatusLog
from src.models.user import User
from src.models.workspace import Workspace
from src.services import agreement_service
from src.services.raters import rater_ids

# Annotation types, in the order they appear as columns in samples.csv.
ANNOTATION_TYPES = ["polygon", "bounding_box", "point", "polyline", "tag", "mask", "text"]
# The most agreement_pairs.csv rows one export contains, all samples together;
# a sample beyond it is cut short, and samples.csv notes it.
MAX_EXPORT_PAIR_ROWS = 1_000_000

README = """Annotate HQ statistics export
=========================

One CSV per table. All times are in seconds (with an hours column where useful);
all IDs are UUIDs so tables can be joined. Each CSV is UTF-8 and starts with a
byte-order mark, so Excel shows accented names correctly; a script should read
it as "utf-8-sig" (Python) or skip the mark.

samples.csv
  One row per sample. Columns include status, frame range, the per-type
  annotation counts (text: the texts written on frames, which agreement leaves
  out), the sample's shared total time, the assigned annotators and
  reviewers (by name), and the sample's inter-rater agreement when 2+ people
  annotated it: cohens_kappa (2 annotators) / fleiss_kappa (3+), gwet_ac1, mean_iou
  (shape overlap), and overall_agreement (shapes and events combined into one
  number, see below); agreement_notes says when shapes were compared by their
  boxes, or why a score is blank, when a sample had more to compare than the
  computation allows. media, after it, is "video" or "ct". On a CT scan, frames
  are its slices and events are its slice marks: frame numbers here are as
  stored, from 0, so slice = frame + 1 (the editor shows slices from 1). The
  same goes for every frame column below. The last columns:
  - same_events: the share (0..1) of the tagged frames (frames on which any
    annotator tagged an event) on which every annotator chose the same events,
    no event being a choice too; tagged_frames and same_events_frames are the
    two counts it is made of. This is the events figure the editor shows.
  - shape_frames_compared: frames on which two or more annotators drew
    shapes; mean_iou is the mean over these frames.
  - shape_frames_one_annotator: frames on which one annotator only drew
    shapes. They are not in mean_iou: one person's shapes alone say nothing
    about agreement.
  - shape_frames_some_empty: with 3+ annotators, compared frames on which
    some annotators drew nothing; mean_iou compares those who drew there.
  - mean_iou_all: mean_iou with the frames one annotator drew alone counted
    as 0, over shape_frames_compared + shape_frames_one_annotator frames.
  - same_events_shared: same_events on the frames two or more annotators
    tagged (shared_tagged_frames), comparing those who tagged; a frame one
    annotator tagged alone is left out.
  gwet_ac1 is the recommended chance-corrected tag-agreement metric: like
  kappa, but robust when one event dominates the frames (kappa can read
  near-zero despite high agreement). Scale for all three: 1.0 perfect, >0.8
  very strong, 0.6-0.8 good, 0 chance, <0 worse.

  How they are computed. Tags: for the coefficients, every (frame, label) pair
  on a frame where any annotator tagged anything is one item, and each
  annotator says present or absent, so a tag only one person made counts as a
  disagreement. Shapes: on each frame, for each pair of annotators who both
  drew on it, each one's shapes of a label are paired one to one with the
  other's by overlap; mean_iou is the overlap of the outlines themselves (area
  shared over area covered), and an unpaired shape counts 0. overall_agreement
  averages, on each frame, the shape score and the tag overlap (shared labels
  over labels either annotator used) when the frame has both, then takes the
  mean over the frames: it mixes both kinds, so a few differing event ranges
  can lower it while the shapes agree well. Reviewers and corrections (a
  reviewer's or manager's fix of someone's annotation) are not counted as
  annotators.

time_per_user_sample.csv
  One row per (sample, person). Each person's OWN logged active time on the
  sample with their role, so time is credited to whoever actually did the work
  rather than split across everyone assigned.

members.csv
  One row per person: how many samples they touched as annotator vs reviewer,
  the status mix of those samples, and their total logged time (also on
  samples where they have no role).

agreement_per_frame.csv
  For samples with 2+ annotators, one row per frame: the spatial IoU and the
  overall agreement on that frame, then (for frames with shapes) the pair of
  annotators whose shapes agree least there, the label they disagree on, and
  their score. agreement_pairs.csv has every pair. shapes_drawn_by, the last
  column, is how many annotators drew shapes on the frame: on a frame drawn by
  one annotator only it is 1 and iou is blank, as such a frame is not in
  mean_iou.

agreement_pairs.csv
  Who agrees with whom, on what. For samples with 2+ annotators:
  - kind "shape": per frame, pair of annotators and label either of them
    drew as a box, polygon or mask (points and lines are not compared): how
    many shapes each drew (a_count, b_count) and their overlap (score, 0..1,
    the shapes paired one to one as for mean_iou; an unpaired shape counts
    0). score is blank where one of the two drew nothing on the frame, as
    that pair is not compared there. verdict says "both", "only_a" or
    "only_b" drew it. Frames in a row
    with the same counts and score are one row, from frame_start to
    frame_end. shape_comparison says how the shapes were compared: by
    "outline", or by the "box" around them when outlines would have taken
    too long (as for mean_iou).
  - kind "event": one row per stretch of frames over which a pair of
    annotators agree the same way on an event label: "both" tagged it, or
    "only_a" / "only_b" did (score 1 or 0, a_count / b_count 1 or 0 per
    frame). A stretch runs from frame_start to frame_end inclusive.
  Annotators are named with their ids beside them; label names as they are
  now. A sample with more rows than the export allows says so in
  agreement_notes in samples.csv.

status_transitions.csv
  Every status change (from -> to, who, when), for measuring how long samples
  sit in each state.
"""


# What a spreadsheet treats as the start of a formula. A person's name, or a
# sample's, is free text: one beginning with "=" would be evaluated by Excel or
# LibreOffice when a manager opens the export, and a formula can send
# neighbouring cells to another site or offer to run a program.
_FORMULA_LEADERS = ("=", "+", "-", "@", "\t", "\r")

# A spreadsheet set to a language whose list separator is ";" (French, German,
# Spanish...) splits an unquoted cell at each ";", so a formula can also start
# right after one.
_FORMULA_AFTER_SEMICOLON = re.compile(r";(?=\s*[=+\-@\t\r])")


def spreadsheet_safe(cell: object) -> object:
    """Neutralise a text cell that a spreadsheet would evaluate.

    The apostrophe is the standard way to neutralise it: the application shows
    the text as written and evaluates nothing. It goes at the start of the cell
    and after any ";" followed by a formula character. Numbers are left alone,
    so a negative figure stays a number.
    """
    if not isinstance(cell, str) or not cell:
        return cell
    cell = _FORMULA_AFTER_SEMICOLON.sub(";'", cell)
    if cell.startswith(_FORMULA_LEADERS) or cell.lstrip().startswith(_FORMULA_LEADERS):
        return "'" + cell
    return cell


def _csv(header: list[str], rows: list[list]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(header)
    writer.writerows([spreadsheet_safe(cell) for cell in row] for row in rows)
    return buf.getvalue()


def _hours(seconds: float) -> float:
    return round(seconds / 3600, 3)


def _blank_if_none(value: object) -> object:
    return "" if value is None else value


@dataclass
class _OrgData:
    """Everything the tables are made from, read in one go (_gather)."""

    org_name: str
    names: dict[uuid.UUID, str]
    emails: dict[uuid.UUID, str]
    org_role: dict[uuid.UUID, str]
    ws_name: dict[uuid.UUID, str]
    ds_name: dict[uuid.UUID, str]
    ds_ws: dict[uuid.UUID, uuid.UUID]
    # A video, or a CT scan (whose frames are its slices), as samples.csv
    # reports it.
    ds_kind: dict[uuid.UUID, str]
    # Label names, for the agreement tables (labels are a workspace's own).
    label_name: dict[str, str]
    samples: list[Sample]
    # Per-(sample, type) annotation counts and the distinct annotators per
    # sample.
    counts: dict[uuid.UUID, dict[str, int]]
    creators: dict[uuid.UUID, set[uuid.UUID]]
    time_rows: list
    status_logs: list[SampleStatusLog]
    agreement: dict[uuid.UUID, dict]
    sample_by_id: dict[uuid.UUID, Sample] = field(init=False)

    def __post_init__(self) -> None:
        self.sample_by_id = {s.id: s for s in self.samples}

    def name(self, uid: uuid.UUID | None) -> str:
        return self.names.get(uid, str(uid)[:8]) if uid else ""

    def place(self, sample: Sample) -> tuple[str, str]:
        """The sample's workspace and dataset names."""
        wid = self.ds_ws.get(sample.dataset_id)
        return (self.ws_name.get(wid, "") if wid else ""), self.ds_name.get(sample.dataset_id, "")


async def _gather(
    db: AsyncSession, org_id: uuid.UUID, workspace_id: uuid.UUID | None = None
) -> _OrgData:
    """Read everything the tables need for an organization, or for one of its
    workspaces."""
    org = (
        await db.execute(
            select(Organization)
            .where(Organization.id == org_id)
            .options(selectinload(Organization.members).selectinload(OrganizationMember.user))
        )
    ).scalar_one_or_none()
    if org is None:
        raise ValueError("Organization not found")

    names: dict[uuid.UUID, str] = {}
    emails: dict[uuid.UUID, str] = {}
    org_role: dict[uuid.UUID, str] = {}
    for m in org.members:
        if m.user:
            names[m.user_id] = m.user.full_name or m.user.email
            emails[m.user_id] = m.user.email
            org_role[m.user_id] = m.role.value

    # Workspaces -> datasets -> samples for this organization. A workspace of
    # another organization gives none.
    ws_query = select(Workspace.id, Workspace.name).where(Workspace.organization_id == org_id)
    if workspace_id is not None:
        ws_query = ws_query.where(Workspace.id == workspace_id)
    ws_rows = (await db.execute(ws_query)).all()
    ws_name = {wid: wname for wid, wname in ws_rows}

    ds_name: dict[uuid.UUID, str] = {}
    ds_ws: dict[uuid.UUID, uuid.UUID] = {}
    ds_kind: dict[uuid.UUID, str] = {}
    if ws_name:
        ds_rows = (
            await db.execute(
                select(Dataset.id, Dataset.name, Dataset.workspace_id, Dataset.media_kind).where(
                    Dataset.workspace_id.in_(list(ws_name))
                )
            )
        ).all()
        for did, dname, wid, kind in ds_rows:
            ds_name[did] = dname
            ds_ws[did] = wid
            ds_kind[did] = kind.value

    label_name: dict[str, str] = {}
    if ws_name:
        for lid, lname in (
            await db.execute(
                select(Label.id, Label.name).where(Label.workspace_id.in_(list(ws_name)))
            )
        ).all():
            label_name[str(lid)] = lname

    samples: list[Sample] = []
    if ds_name:
        samples = list(
            (
                await db.execute(
                    select(Sample)
                    .where(Sample.dataset_id.in_(list(ds_name)))
                    .options(selectinload(Sample.assignments))
                    .order_by(Sample.dataset_id, Sample.created_at)
                )
            )
            .scalars()
            .all()
        )
    sample_ids = [s.id for s in samples]

    counts: dict[uuid.UUID, dict[str, int]] = {}
    creators: dict[uuid.UUID, set[uuid.UUID]] = {}
    time_rows: list = []
    status_logs: list[SampleStatusLog] = []
    if sample_ids:
        for sid, atype, c in (
            await db.execute(
                select(Annotation.sample_id, Annotation.annotation_type, func.count(Annotation.id))
                .where(Annotation.sample_id.in_(sample_ids), Annotation.is_final.is_(False))
                .group_by(Annotation.sample_id, Annotation.annotation_type)
            )
        ).all():
            counts.setdefault(sid, {})[atype.value] = c
        for sid, uid in (
            await db.execute(
                select(Annotation.sample_id, Annotation.created_by_id)
                .where(
                    Annotation.sample_id.in_(sample_ids),
                    Annotation.created_by_id.is_not(None),
                    Annotation.is_final.is_(False),
                )
                .distinct()
            )
        ).all():
            creators.setdefault(sid, set()).add(uid)
        time_rows = list(
            (
                await db.execute(
                    select(
                        SampleTimeLog.sample_id, SampleTimeLog.user_id, SampleTimeLog.seconds
                    ).where(SampleTimeLog.sample_id.in_(sample_ids))
                )
            ).all()
        )
        status_logs = list(
            (
                await db.execute(
                    select(SampleStatusLog)
                    .where(SampleStatusLog.sample_id.in_(sample_ids))
                    .order_by(SampleStatusLog.created_at)
                )
            )
            .scalars()
            .all()
        )

    agreement = await _agreement(db, samples, creators)

    # Resolve any referenced user not in the org member list (defensive).
    referenced: set[uuid.UUID] = set()
    for s in samples:
        ann, rev = rater_ids(s)
        referenced |= ann | rev
    for ids in creators.values():
        referenced |= ids
    for _sid, uid, _secs in time_rows:
        referenced.add(uid)
    for log in status_logs:
        if log.user_id:
            referenced.add(log.user_id)
    missing = [u for u in referenced if u not in names]
    if missing:
        for uid, full_name, email in (
            await db.execute(
                select(User.id, User.full_name, User.email).where(User.id.in_(missing))
            )
        ).all():
            names[uid] = full_name or email
            emails.setdefault(uid, email)

    return _OrgData(
        org_name=org.name,
        names=names,
        emails=emails,
        org_role=org_role,
        ws_name=ws_name,
        ds_name=ds_name,
        ds_ws=ds_ws,
        ds_kind=ds_kind,
        label_name=label_name,
        samples=samples,
        counts=counts,
        creators=creators,
        time_rows=time_rows,
        status_logs=status_logs,
        agreement=agreement,
    )


async def _agreement(
    db: AsyncSession, samples: list[Sample], creators: dict[uuid.UUID, set[uuid.UUID]]
) -> dict[uuid.UUID, dict]:
    """Inter-rater agreement, only for samples that two or more people
    annotated or are assigned to annotate (an assigned annotator who has drawn
    nothing still counts as a rater, as in the editor's figures and the final
    set)."""
    agreement: dict[uuid.UUID, dict] = {}
    # Every sample's pair rows stay in memory until the file is written, so
    # there is a cap on all of them together, as well as each sample's own
    # cap (agreement_service).
    pair_rows_left = MAX_EXPORT_PAIR_ROWS
    assigned_raters: dict[uuid.UUID, int] = {}
    for s in samples:
        ann, rev = rater_ids(s)
        assigned_raters[s.id] = len(ann - rev)
    for s in samples:
        sid = s.id
        if len(creators.get(sid, set())) >= 2 or assigned_raters.get(sid, 0) >= 2:
            # A budget per sample (see agreement_service.bulk_sample_budget).
            ag = await agreement_service.compute_agreement(
                db,
                sid,
                budget=agreement_service.bulk_sample_budget(),
                pairs=True,
                release=db.commit,
            )
            pairs = ag.get("pairs")
            if pairs is not None:
                shapes, events = pairs["shapes"], pairs["events"]
                if len(shapes) + len(events) > pair_rows_left:
                    pairs["shapes"] = shapes[:pair_rows_left]
                    pairs["events"] = events[: max(0, pair_rows_left - len(shapes))]
                    pairs["truncated"] = True
                pair_rows_left -= len(pairs["shapes"]) + len(pairs["events"])
            agreement[sid] = ag
    return agreement


def _samples_csv(d: _OrgData) -> str:
    rows: list[list] = []
    for s in d.samples:
        wname, dname = d.place(s)
        ann, rev = rater_ids(s)
        ac = d.counts.get(s.id, {})
        ag = d.agreement.get(s.id, {})
        tag = ag.get("tag_agreement", {})
        spatial = ag.get("spatial_agreement", {})
        rows.append(
            [
                wname,
                dname,
                s.name,
                str(s.id),
                s.status.value,
                s.sample_type.value,
                s.start_frame,
                s.end_frame if s.end_frame is not None else "",
                s.time_spent_seconds,
                "; ".join(sorted(d.name(u) for u in ann)),
                "; ".join(sorted(d.name(u) for u in rev)),
                *[ac.get(t, 0) for t in ANNOTATION_TYPES],
                sum(ac.values()),
                ag.get("annotator_count", ""),
                ag.get("frame_count", ""),
                tag.get("cohens_kappa", "") if tag.get("cohens_kappa") is not None else "",
                tag.get("fleiss_kappa", "") if tag.get("fleiss_kappa") is not None else "",
                tag.get("gwet_ac1", "") if tag.get("gwet_ac1") is not None else "",
                spatial.get("mean_iou", "") if spatial.get("mean_iou") is not None else "",
                ag.get("overall_agreement", "") if ag.get("overall_agreement") is not None else "",
                s.created_at.isoformat() if s.created_at else "",
                # Notes: how shapes were compared when not by their outlines,
                # and why a score is blank. New columns go at the end, so
                # scripts that read columns by position keep working.
                "; ".join(
                    note
                    for note in (
                        tag.get("not_computed"),
                        "shapes compared by their boxes: comparing outlines would take too long"
                        if spatial.get("method") == "box" and spatial.get("mean_iou") is not None
                        else None,
                        spatial.get("not_computed"),
                        "agreement_pairs.csv has only the first rows of this sample's"
                        " pairs: it had more than the export allows"
                        if ag.get("pairs", {}).get("truncated")
                        else None,
                    )
                    if note
                ),
                # Added after the notes, so earlier columns keep their positions.
                d.ds_kind.get(s.dataset_id, "video"),
                _blank_if_none(tag.get("same_events")),
                _blank_if_none(tag.get("tagged_frames")),
                _blank_if_none(tag.get("same_events_frames")),
                _blank_if_none(spatial.get("frames_compared")),
                _blank_if_none(spatial.get("frames_one_annotator")),
                _blank_if_none(spatial.get("frames_some_empty")),
                _blank_if_none(spatial.get("mean_iou_all")),
                _blank_if_none(tag.get("same_events_shared")),
                _blank_if_none(tag.get("shared_tagged_frames")),
            ]
        )
    return _csv(
        [
            "workspace",
            "dataset",
            "sample",
            "sample_id",
            "status",
            "sample_type",
            "start_frame",
            "end_frame",
            "sample_total_time_seconds",
            "annotators",
            "reviewers",
            *ANNOTATION_TYPES,
            "total_annotations",
            "agreement_annotator_count",
            "agreement_frames_compared",
            "cohens_kappa",
            "fleiss_kappa",
            "gwet_ac1",
            "mean_iou",
            "overall_agreement",
            "created_at",
            "agreement_notes",
            "media",
            "same_events",
            "tagged_frames",
            "same_events_frames",
            "shape_frames_compared",
            "shape_frames_one_annotator",
            "shape_frames_some_empty",
            "mean_iou_all",
            "same_events_shared",
            "shared_tagged_frames",
        ],
        rows,
    )


def _time_csv(d: _OrgData) -> str:
    role_by_sample: dict[uuid.UUID, dict[uuid.UUID, str]] = {}
    for s in d.samples:
        ann, rev = rater_ids(s)
        rmap: dict[uuid.UUID, str] = {u: "annotator" for u in ann}
        rmap.update({u: "reviewer" for u in rev})
        role_by_sample[s.id] = rmap
    rows: list[list] = []
    for sid, uid, secs in d.time_rows:
        smp = d.sample_by_id.get(sid)
        if smp is None:
            continue
        # Prefer the assigned role; fall back to "annotator" if they have no formal
        # assignment but created annotations on the sample.
        role = role_by_sample.get(sid, {}).get(uid, "")
        if not role and uid in d.creators.get(sid, set()):
            role = "annotator"
        wname, dname = d.place(smp)
        rows.append(
            [wname, dname, smp.name, str(sid), d.name(uid), str(uid), role, int(secs), _hours(secs)]
        )
    return _csv(
        [
            "workspace",
            "dataset",
            "sample",
            "sample_id",
            "user",
            "user_id",
            "role",
            "seconds",
            "hours",
        ],
        rows,
    )


def _members_csv(d: _OrgData) -> str:
    """The per-member breakdown of the Statistics page."""
    own_time: dict[tuple[uuid.UUID, uuid.UUID], int] = {
        (uid, sid): int(secs) for sid, uid, secs in d.time_rows
    }
    member_acc: dict[uuid.UUID, dict] = {}

    def macc(uid: uuid.UUID) -> dict:
        e = member_acc.get(uid)
        if e is None:
            e = {
                "total": 0,
                "as_annotator": 0,
                "as_reviewer": 0,
                "seconds": 0,
                "pending": 0,
                "in_progress": 0,
                "completed": 0,
                "review": 0,
                "approved": 0,
            }
            member_acc[uid] = e
        return e

    for s in d.samples:
        ann, rev = rater_ids(s)
        for uid in ann | rev:
            e = macc(uid)
            e["total"] += 1
            if uid in ann:
                e["as_annotator"] += 1
            if uid in rev:
                e["as_reviewer"] += 1
            e[s.status.value] += 1
    # All of each person's logged time, including on samples where they have
    # no role (a manager who opened one to look): time_per_user_sample.csv
    # credits it, and the totals here add up to the samples' totals.
    for (uid, _sid), secs in own_time.items():
        macc(uid)["seconds"] += secs
    rows = [
        [
            d.name(uid),
            str(uid),
            d.emails.get(uid, ""),
            d.org_role.get(uid, ""),
            e["total"],
            e["as_annotator"],
            e["as_reviewer"],
            e["approved"],
            e["in_progress"],
            e["pending"],
            e["completed"],
            e["review"],
            e["seconds"],
            _hours(e["seconds"]),
        ]
        for uid, e in member_acc.items()
    ]
    rows.sort(key=lambda r: r[4], reverse=True)
    return _csv(
        [
            "user",
            "user_id",
            "email",
            "org_role",
            "samples_total",
            "as_annotator",
            "as_reviewer",
            "approved",
            "in_progress",
            "pending",
            "completed",
            "review",
            "logged_seconds",
            "logged_hours",
        ],
        rows,
    )


def _rater_name(raters: list[dict], idx: int) -> str:
    return raters[idx]["full_name"] if 0 <= idx < len(raters) else ""


def _rater_id(raters: list[dict], idx: int) -> str:
    return raters[idx]["id"] if 0 <= idx < len(raters) else ""


def _frames_csv(d: _OrgData) -> str:
    """agreement_per_frame.csv, with up to a hundred thousand rows per sample.
    Built on a worker thread, as is the archive, so a large organization's
    export does not block the server's other requests for seconds."""
    rows: list[list] = []
    for sid, ag in d.agreement.items():
        smp = d.sample_by_id.get(sid)
        if smp is None:
            continue
        wname, dname = d.place(smp)
        per_iou = ag.get("spatial_agreement", {}).get("per_frame", {})
        per_overall = ag.get("per_frame_agreement", {})
        raters = ag.get("annotators", [])
        drawn_by = ag.get("pairs", {}).get("drawn_by", {})
        # A frame drawn by one annotator only has no IoU; it is listed too,
        # marked by its shapes_drawn_by of 1, rather than missing.
        alone = {frame for frame, count in drawn_by.items() if count == 1}
        # The pair and label scoring lowest on each frame (the first one in a
        # fixed order of pairs and labels), only for the frames listed,
        # because a frame range can be long.
        listed = set(per_iou) | set(per_overall) | alone
        worst: dict[str, tuple[int, int, str, float]] = {}
        for first, last, i, j, lid, _na, _nb, score in ag.get("pairs", {}).get("shapes", []):
            if score is None:
                continue  # a pair not compared on these frames
            for frame in range(first, last + 1):
                key = str(frame)
                if key not in listed:
                    continue
                if key not in worst or score < worst[key][3]:
                    worst[key] = (i, j, lid, score)
        for frame in sorted(listed, key=lambda f: int(f)):
            low = worst.get(frame)
            rows.append(
                [
                    wname,
                    dname,
                    smp.name,
                    str(sid),
                    int(frame),
                    per_iou.get(frame, ""),
                    per_overall.get(frame, ""),
                    _rater_name(raters, low[0]) if low else "",
                    _rater_name(raters, low[1]) if low else "",
                    d.label_name.get(low[2], low[2]) if low else "",
                    low[3] if low else "",
                    drawn_by.get(frame, ""),
                ]
            )
    return _csv(
        [
            "workspace",
            "dataset",
            "sample",
            "sample_id",
            "frame_number",
            "iou",
            "overall_agreement",
            "lowest_pair_annotator_a",
            "lowest_pair_annotator_b",
            "lowest_pair_label",
            "lowest_pair_score",
            "shapes_drawn_by",
        ],
        rows,
    )


def _pairs_csv(d: _OrgData) -> str:
    rows: list[list] = []
    for sid, ag in d.agreement.items():
        smp = d.sample_by_id.get(sid)
        if smp is None:
            continue
        wname, dname = d.place(smp)
        raters = ag.get("annotators", [])
        pairs = ag.get("pairs", {})
        method = ag.get("spatial_agreement", {}).get("method", "")
        head = [wname, dname, smp.name, str(sid)]

        def who(i: int, j: int, raters: list[dict] = raters) -> list:
            return [
                _rater_name(raters, i),
                _rater_id(raters, i),
                _rater_name(raters, j),
                _rater_id(raters, j),
            ]

        for first, last, i, j, lid, na, nb, score in pairs.get("shapes", []):
            verdict = "both" if na and nb else "only_a" if na else "only_b"
            rows.append(
                [
                    *head,
                    "shape",
                    d.label_name.get(lid, lid),
                    first,
                    last,
                    *who(i, j),
                    na,
                    nb,
                    verdict,
                    _blank_if_none(score),
                    method,
                ]
            )
        for first, last, i, j, lid, verdict in pairs.get("events", []):
            rows.append(
                [
                    *head,
                    "event",
                    d.label_name.get(lid, lid),
                    first,
                    last,
                    *who(i, j),
                    int(verdict != "only_b"),
                    int(verdict != "only_a"),
                    verdict,
                    1 if verdict == "both" else 0,
                    "",
                ]
            )
    rows.sort(key=lambda r: (r[0], r[1], r[2], r[3], r[6], r[4], r[5]))
    return _csv(
        [
            "workspace",
            "dataset",
            "sample",
            "sample_id",
            "kind",
            "label",
            "frame_start",
            "frame_end",
            "annotator_a",
            "annotator_a_id",
            "annotator_b",
            "annotator_b_id",
            "a_count",
            "b_count",
            "verdict",
            "score",
            "shape_comparison",
        ],
        rows,
    )


def _status_csv(d: _OrgData) -> str:
    rows: list[list] = []
    for log in d.status_logs:
        smp = d.sample_by_id.get(log.sample_id)
        if smp is None:
            continue
        wname, dname = d.place(smp)
        rows.append(
            [
                wname,
                dname,
                smp.name,
                str(log.sample_id),
                log.from_status,
                log.to_status,
                d.name(log.user_id),
                str(log.user_id) if log.user_id else "",
                log.created_at.isoformat() if log.created_at else "",
            ]
        )
    return _csv(
        [
            "workspace",
            "dataset",
            "sample",
            "sample_id",
            "from_status",
            "to_status",
            "user",
            "user_id",
            "created_at",
        ],
        rows,
    )


async def build_statistics_zip(
    db: AsyncSession, org_id: uuid.UUID, workspace_id: uuid.UUID | None = None
) -> bytes:
    """Gather everything for an organization, or one of its workspaces, and
    return a ZIP of CSV tables."""
    d = await _gather(db, org_id, workspace_id)
    scope = (
        f"workspace {next(iter(d.ws_name.values()))} of organization {d.org_name}"
        if workspace_id is not None and d.ws_name
        else f"organization {d.org_name}"
    )
    tables = [
        ("samples.csv", _samples_csv(d)),
        ("time_per_user_sample.csv", _time_csv(d)),
        ("members.csv", _members_csv(d)),
        ("agreement_per_frame.csv", await asyncio.to_thread(_frames_csv, d)),
        ("agreement_pairs.csv", await asyncio.to_thread(_pairs_csv, d)),
        ("status_transitions.csv", _status_csv(d)),
    ]
    stamp = datetime.now(UTC).isoformat()

    def build_zip() -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("README.txt", README + f"\nGenerated {stamp} for {scope}.\n")
            # Each table has a UTF-8 byte-order mark: Excel on Windows reads a
            # CSV without one in the local code page, which garbles accented
            # names. Other readers skip the mark (Python: utf-8-sig).
            for name, table in tables:
                zf.writestr(name, table.encode("utf-8-sig"))
        return buf.getvalue()

    return await asyncio.to_thread(build_zip)
