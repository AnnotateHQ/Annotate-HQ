"""Export routes: authorization and response shape.

Exports bundle a whole dataset's (or organization's) annotation work, so they
must be at least as locked down as reading a single annotation.
"""

import codecs
import csv
import io
import json
import uuid
import zipfile

import pytest_asyncio
from sqlalchemy import text

from src.db.engine import engine


async def test_statistics_export_is_manager_only(project, make_user, add_member):
    org_id = project["org"]["id"]
    annotator = await make_user("Annotator")
    await add_member(project["owner"], project["org"]["slug"], annotator, "annotator")
    r = await annotator.get(f"/api/exports/statistics?organization_id={org_id}")
    assert r.status_code == 403

    r = await project["owner"].get(f"/api/exports/statistics?organization_id={org_id}")
    assert r.status_code == 200
    # A well-formed ZIP the manager can actually open.
    assert zipfile.ZipFile(io.BytesIO(r.content)).namelist()


async def test_dataset_export_rejects_outsiders(project, make_user):
    outsider = await make_user("Outsider")
    r = await outsider.get(f"/api/exports/{project['ds']['id']}/download")
    assert r.status_code == 403


async def test_dataset_export_refuses_empty_dataset(project):
    r = await project["owner"].get(f"/api/exports/{project['ds']['id']}/download")
    assert r.status_code == 400
    assert "No annotations" in r.json()["detail"]


async def test_dataset_export_requires_processed_video(project, make_label):
    # One annotation exists, but the video has no dimensions yet (not processed):
    # the export must refuse with a clear message instead of a broken COCO file.
    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"])
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": project["sample"]["id"],
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 201, r.text
    r = await owner.get(f"/api/exports/{project['ds']['id']}/download")
    assert r.status_code == 400
    assert "dimensions" in r.json()["detail"].lower()


# ── Reviewer decisions travel with the export ──
#
# The export is the artefact people train on and audit from. A reviewer's
# judgement is part of the record, so it has to survive the trip: without it a
# consumer cannot tell an original from the correction that supersedes it, nor
# see that an annotation was rejected.


@pytest_asyncio.fixture
async def reviewed_sample(project, make_user, add_member, make_label, set_dataset_row):
    """An annotated sample with a reviewer, on a dataset that can be exported."""
    owner = project["owner"]
    annotator = await make_user("Ann")
    reviewer = await make_user("Rev")
    for u in (annotator, reviewer):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [annotator.id], "reviewer_ids": [reviewer.id]},
    )
    label = await make_label(owner, project["ws"]["id"])

    def body(frame, **over):
        return {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
            **over,
        }

    original = (await annotator.post("/api/annotations", body(0))).json()
    # The export refuses a dataset whose video was never measured.
    await set_dataset_row(project["ds"]["id"], width=1920, height=1080)
    return {
        **project,
        "annotator": annotator,
        "reviewer": reviewer,
        "sid": sid,
        "label": label,
        "original": original,
        "body": body,
    }


async def _sample_coco(actor, sample_id):
    r = await actor.get(f"/api/exports/sample/{sample_id}/coco")
    assert r.status_code == 200, r.text
    return r.json()


def _by_creator(coco, name):
    return [a for a in coco["annotations"] if a.get("created_by") == name]


# ── Who may download the combined file ──


async def test_the_reviewer_can_download_the_sample_coco(reviewed_sample):
    # The reviewer already sees every layer in the editor; the download is the
    # same view on disk, and finishing a review ends with exactly this file.
    coco = await _sample_coco(reviewed_sample["reviewer"], reviewed_sample["sid"])
    assert _by_creator(coco, "Ann"), "the annotator's layer must be in the reviewer's download"


async def test_a_blind_annotator_cannot_download_the_combined_coco(reviewed_sample):
    # The file contains every rater's layer; handing it to an annotator would
    # undo blind annotation through the side door.
    r = await reviewed_sample["annotator"].get(f"/api/exports/sample/{reviewed_sample['sid']}/coco")
    assert r.status_code == 403, r.text


async def test_a_manager_annotating_the_sample_is_told_why_they_are_refused(reviewed_sample):
    """A manager assigned to annotate a sample works blind there, so the
    refusal explains that, instead of the generic "Only a reviewer or manager
    can download", which would make no sense to a manager."""
    owner, sid = reviewed_sample["owner"], reviewed_sample["sid"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {
            "annotator_ids": [reviewed_sample["annotator"].id, owner.id],
            "reviewer_ids": [reviewed_sample["reviewer"].id],
        },
    )
    assert r.status_code == 200, r.text
    for path in (f"/api/exports/sample/{sid}/coco", f"/api/agreement/{sid}"):
        r = await owner.get(path)
        assert r.status_code == 403, r.text
        assert "managers who are not annotating it" in r.json()["detail"], path


async def test_export_includes_a_rejection(reviewed_sample):
    await reviewed_sample["reviewer"].post(
        "/api/adjudications",
        {
            "annotation_id": reviewed_sample["original"]["id"],
            "verdict": "rejected",
            "note": "Wrong structure",
        },
    )
    coco = await _sample_coco(reviewed_sample["owner"], reviewed_sample["sid"])
    (entry,) = _by_creator(coco, "Ann")
    verdicts = entry["adjudication"]["verdicts"]
    assert verdicts == [{"verdict": "rejected", "reviewer": "Rev", "note": "Wrong structure"}]


async def test_a_rejected_annotation_is_still_exported(reviewed_sample):
    await reviewed_sample["reviewer"].post(
        "/api/adjudications",
        {"annotation_id": reviewed_sample["original"]["id"], "verdict": "rejected"},
    )
    coco = await _sample_coco(reviewed_sample["owner"], reviewed_sample["sid"])
    # Marked, not dropped: filtering here would make the file disagree with the
    # platform, and what to do about a rejection is the consumer's call.
    assert len(_by_creator(coco, "Ann")) == 1


async def test_a_correction_points_at_what_it_corrects(reviewed_sample):
    original_id = reviewed_sample["original"]["id"]
    await reviewed_sample["reviewer"].post(
        "/api/annotations", reviewed_sample["body"](1, adjudicates_id=original_id)
    )
    coco = await _sample_coco(reviewed_sample["owner"], reviewed_sample["sid"])
    (original,) = _by_creator(coco, "Ann")
    (correction,) = _by_creator(coco, "Rev")
    # Both directions, in COCO ids, so a consumer can walk it either way.
    assert correction["adjudication"]["corrects"] == original["id"]
    assert original["adjudication"]["corrected_by"] == [correction["id"]]


async def test_an_untouched_annotation_has_no_adjudication(reviewed_sample):
    coco = await _sample_coco(reviewed_sample["owner"], reviewed_sample["sid"])
    (entry,) = _by_creator(coco, "Ann")
    assert "adjudication" not in entry  # silence, rather than an empty object


async def test_the_zip_export_matches_the_editor_download(reviewed_sample):
    """The ZIP and the editor download are one code path; check that it stays that way."""
    original_id = reviewed_sample["original"]["id"]
    await reviewed_sample["reviewer"].post(
        "/api/annotations", reviewed_sample["body"](1, adjudicates_id=original_id)
    )
    await reviewed_sample["reviewer"].post(
        "/api/adjudications", {"annotation_id": original_id, "verdict": "rejected"}
    )
    r = await reviewed_sample["owner"].get(f"/api/exports/{reviewed_sample['ds']['id']}/download")
    assert r.status_code == 200, r.text
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    (entry,) = zf.namelist()
    from_zip = json.loads(zf.read(entry))
    from_editor = await _sample_coco(reviewed_sample["owner"], reviewed_sample["sid"])
    assert from_zip["annotations"] == from_editor["annotations"]
    (original,) = _by_creator(from_zip, "Ann")
    assert original["adjudication"]["verdicts"][0]["verdict"] == "rejected"
    assert original["adjudication"]["corrected_by"]


# ── group_id identifies one object in a file ──


async def test_each_persons_groups_get_numbers_of_their_own_in_a_file(
    project, make_user, add_member, make_label, set_dataset_row
):
    """Each person numbers their own groups: Ben's group 1 and Ann's group 1
    are two objects, so a file of several layers gives them different numbers.
    Numbering both 1 would make them read back as one object."""
    owner, sid = project["owner"], project["sample"]["id"]
    ann, ben = await make_user("Ann"), await make_user("Ben")
    for u in (ann, ben):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    r = await owner.put(f"/api/samples/{sid}/assignments", {"annotator_ids": [ann.id, ben.id]})
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    await set_dataset_row(project["ds"]["id"], width=1920, height=1080)

    async def draw(actor, frame, group):
        body = {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
            "group_id": group,
            "instance_id": 1,
        }
        assert (await actor.post("/api/annotations", body)).status_code == 201

    await draw(ann, 0, 1)
    await draw(ann, 1, 2)
    await draw(ann, 2, 2)
    # One layer: numbered as stored.
    coco = await _sample_coco(owner, sid)
    assert [a["group_id"] for a in coco["annotations"]] == [1, 2, 2]

    await draw(ben, 0, 1)
    await draw(ben, 3, 1)
    coco = await _sample_coco(owner, sid)
    groups: dict[tuple, set] = {}
    for a in coco["annotations"]:
        groups.setdefault(a["group_id"], set()).add(a["created_by"])
    # Every number names one person's one object, and Ben's two shapes stay one.
    assert all(len(people) == 1 for people in groups.values())
    assert len(groups) == 3
    bens = {a["group_id"] for a in coco["annotations"] if a["created_by"] == "Ben"}
    assert len(bens) == 1


async def test_a_samples_coco_is_built_and_written_off_the_event_loop(
    project, make_label, set_dataset_row, monkeypatch
):
    """Building and writing out a large sample's COCO takes seconds (about 3 s
    for 21,000 shapes, 15 s for 100,000), so both run in a thread, for the
    single download and for each sample of the dataset's ZIP. On the event loop
    they would delay every other person's request until done."""
    import threading

    from src.services import export_service

    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    await set_dataset_row(project["ds"]["id"], width=1280, height=720, frame_count=100)
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 3,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 201, r.text

    loop = threading.get_ident()
    built: list[int] = []
    written: list[int] = []
    build, render = export_service.build_sample_coco, export_service.coco_json_bytes

    def building(*args, **kwargs):
        built.append(threading.get_ident())
        return build(*args, **kwargs)

    def rendering(coco):
        written.append(threading.get_ident())
        return render(coco)

    monkeypatch.setattr(export_service, "build_sample_coco", building)
    monkeypatch.setattr(export_service, "coco_json_bytes", rendering)

    r = await owner.get(f"/api/exports/sample/{sid}/coco")
    assert r.status_code == 200
    assert len(r.json()["annotations"]) == 1
    assert built
    assert written
    assert loop not in built + written

    built.clear()
    r = await owner.get(f"/api/exports/{project['ds']['id']}/download")
    assert r.status_code == 200, r.text
    assert len(zipfile.ZipFile(io.BytesIO(r.content)).namelist()) == 1
    assert built
    assert loop not in built


async def test_an_export_reads_annotations_without_loading_them_as_objects(
    project, make_label, set_dataset_row, db_session, monkeypatch
):
    """The annotations are read as JSON written by the database, a few
    thousand at a time, and the files are the same as when built from ORM
    objects. Loading 100,000 shapes as ORM objects on the event loop would
    delay everyone else's requests for about ten seconds, and a dataset's ZIP
    would load 200 samples' annotations at once."""
    import uuid

    from sqlalchemy import event

    from src.models.annotation import Annotation
    from src.services import export_service

    owner, sid, ds = project["owner"], project["sample"]["id"], project["ds"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    shapes = [
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": f % 7,
            "annotation_type": "bounding_box",
            "geometry": {"points": [[f, 2], [f + 10, 20]]},
            "group_id": 3 if f == 2 else None,
            "confidence": 0.5 if f == 3 else None,
        }
        for f in range(12)
    ]
    r = await owner.put(f"/api/annotations/save/{sid}", {"annotations": shapes})
    assert r.status_code == 200, r.text

    loaded: list[object] = []

    def on_load(target, context):
        loaded.append(target)

    event.listen(Annotation, "load", on_load)
    try:
        r = await owner.get(f"/api/exports/sample/{sid}/coco")
        assert r.status_code == 200, r.text
        coco = r.json()
        z = await owner.get(f"/api/exports/{ds}/download?content=all")
        assert z.status_code == 200, z.text
    finally:
        event.remove(Annotation, "load", on_load)
    assert loaded == []

    assert len(coco["annotations"]) == 12
    by_x = {a["bbox"][0]: a for a in coco["annotations"]}
    assert by_x[2]["group_id"] == 3
    assert by_x[3]["score"] == 0.5
    assert by_x[5]["bbox"] == [5, 2, 10, 18]
    assert by_x[5]["created_by"]
    # In frames, then in the order drawn.
    frames = [coco["images"][a["image_id"] - 1]["frame_number"] for a in coco["annotations"]]
    assert frames == sorted(frames)
    entry = zipfile.ZipFile(io.BytesIO(z.content)).read(f"{project['sample']['name']}.json")
    in_zip = json.loads(entry)
    assert in_zip["annotations"] == coco["annotations"]

    # Written out a few at a time, the same JSON as in one go.
    monkeypatch.setattr(export_service, "_ANNOTATIONS_PER_WRITE", 5)
    assert json.loads(export_service.coco_json_bytes(coco)) == coco
    assert json.loads(export_service.coco_json_bytes({"annotations": []})) == {"annotations": []}

    # Read in turns of ROWS_PER_TURN, whatever their number.
    monkeypatch.setattr(export_service, "ROWS_PER_TURN", 5)
    rows = await export_service.annotations_of(db_session, uuid.UUID(sid))
    assert sorted(a.geometry["points"][0][0] for a in rows) == list(range(12))


async def test_the_dataset_zip_sends_each_sample_once_it_is_written(
    project, make_label, set_dataset_row, db_session, monkeypatch
):
    """The archive goes out entry by entry: the first sample's file is sent
    before the second sample is read. The whole is a valid ZIP of compact
    JSON files."""
    import uuid

    from src.services import export_service

    owner, ds = project["owner"], project["ds"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    r = await owner.post(f"/api/samples?dataset_id={ds}", {"name": "S2"})
    assert r.status_code == 201, r.text
    for sid in (project["sample"]["id"], r.json()["id"]):
        r = await owner.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 1,
                "annotation_type": "point",
                "geometry": {"points": [[1, 1]]},
            },
        )
        assert r.status_code == 201, r.text

    read: list[uuid.UUID] = []
    original = export_service.annotations_of

    async def reading(db, sample_id):
        read.append(sample_id)
        return await original(db, sample_id)

    monkeypatch.setattr(export_service, "annotations_of", reading)
    stream = export_service.stream_export_dataset_coco(db_session, uuid.UUID(ds))
    first = await anext(stream)
    assert first.startswith(b"PK\x03\x04")
    assert len(read) == 1
    # No transaction is kept open while the entry is being downloaded.
    assert not db_session.in_transaction()
    rest = b"".join([chunk async for chunk in stream])
    assert len(read) == 2

    zf = zipfile.ZipFile(io.BytesIO(first + rest))
    assert sorted(zf.namelist()) == ["S1.json", "S2.json"]
    for name in zf.namelist():
        text = zf.read(name).decode()
        assert "\n" not in text
        assert len(json.loads(text)["annotations"]) == 1


# ── Exports while work goes on, CSV encoding and frame-number notes ──


async def _zip(owner, ds_id, content="all"):
    import io
    import zipfile

    r = await owner.get(f"/api/exports/{ds_id}/download?content={content}")
    assert r.status_code == 200, r.text
    assert r.content, "an empty archive"
    return zipfile.ZipFile(io.BytesIO(r.content))


async def _one_shape(owner, label, sid):
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "polygon",
            "geometry": {"points": [[0, 0], [9, 0], [0, 9]]},
        },
    )
    assert r.status_code == 201, r.text


async def _sql(statement: str, **params) -> None:
    """Write to the test database directly, for a state the test is not about."""
    async with engine.begin() as conn:
        await conn.execute(text(statement), params)


async def test_the_final_set_table_defuses_formulas_and_shows_when_a_set_is_stale(
    project, make_user, add_member, make_label, set_dataset_row
):
    import csv
    import io

    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    ds = project["ds"]["id"]
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    r = await owner.patch(f"/api/samples/{sid}", {"name": '=HYPERLINK("http://x.example","go")'})
    assert r.status_code == 200, r.text
    a1, a2 = await make_user("A1"), await make_user("A2")
    for p in (a1, a2):
        await add_member(owner, slug, p, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id, a2.id], "reviewer_ids": []}
    )
    label = await make_label(owner, project["ws"]["id"])
    for who in (a1, a2):
        await who.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 0,
                "annotation_type": "polygon",
                "geometry": {"points": [[0, 0], [50, 0], [50, 50], [0, 50]]},
            },
        )
    for status in ("in_progress", "completed", "review"):
        await owner.put(f"/api/samples/{sid}/status", {"status": status})
    assert (await owner.post(f"/api/samples/{sid}/final/build", {})).status_code == 200

    def table(zf):
        return list(csv.reader(io.StringIO(zf.read("final_set_status.csv").decode())))

    rows = table(await _zip(owner, ds, "final"))
    assert rows[0][-1] == "up_to_date"
    assert rows[1][0].startswith("'=HYPERLINK"), rows[1][0]
    assert rows[1][-1] == "yes"
    # An annotator changes their work after the build: the set is out of date.
    await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    await a1.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 1,
            "annotation_type": "polygon",
            "geometry": {"points": [[0, 0], [9, 0], [0, 9]]},
        },
    )
    zf = await _zip(owner, ds, "final")
    assert table(zf)[1][-1] == "no"
    import json

    (entry,) = [n for n in zf.namelist() if n.endswith(".json")]
    assert json.loads(zf.read(entry))["info"]["final_set"]["up_to_date"] is False


async def test_zip_entry_names_stay_short_and_never_nameless(project, set_dataset_row, make_label):
    owner, ds = project["owner"], project["ds"]["id"]
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    await owner.patch(f"/api/samples/{project['sample']['id']}", {"name": "x" * 300})
    label = await make_label(owner, project["ws"]["id"])
    await _one_shape(owner, label, project["sample"]["id"])
    emoji = (
        await owner.post(f"/api/samples?dataset_id={ds}", {"name": "\U0001f600\U0001f600"})
    ).json()
    names = (await _zip(owner, ds)).namelist()
    assert all(len(n) <= 130 for n in names), names
    assert f"sample_{emoji['id']}.json" in names


async def test_one_sample_that_cannot_be_exported_does_not_empty_the_archive(
    project, set_dataset_row, make_label, monkeypatch
):
    from src.services import export_service

    owner, ds = project["owner"], project["ds"]["id"]
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    bad = (await owner.post(f"/api/samples?dataset_id={ds}", {"name": "Broken"})).json()
    label = await make_label(owner, project["ws"]["id"])
    await _one_shape(owner, label, project["sample"]["id"])
    await _one_shape(owner, label, bad["id"])
    real = export_service.build_sample_coco

    def flaky(sample, *a, **k):
        if str(sample.id) == bad["id"]:
            raise OverflowError("int too large to convert to float")
        return real(sample, *a, **k)

    monkeypatch.setattr(export_service, "build_sample_coco", flaky)
    zf = await _zip(owner, ds)
    assert "S1.json" in zf.namelist()
    assert "Broken.json" not in zf.namelist()
    assert bad["id"] in zf.read("EXPORT_ERRORS.txt").decode()


async def test_work_during_an_export_neither_drops_nor_repeats_other_samples(
    project, set_dataset_row, make_label, monkeypatch
):
    """The list of samples is taken once, at the start. Paging samples by
    OFFSET would let a sample deleted from a page already written move the rest
    up by one, so the first of the next page would never be exported, and a
    sample created meanwhile would push one already written onto the next page
    ("Clip 002_2.json")."""
    from src.services import export_service

    owner, ds = project["owner"], project["ds"]["id"]
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    label = await make_label(owner, project["ws"]["id"])
    names = {project["sample"]["id"]: project["sample"]["name"]}
    for n in range(1, 6):
        r = await owner.post(f"/api/samples?dataset_id={ds}", {"name": f"Clip {n}"})
        assert r.status_code == 201, r.text
        names[r.json()["id"]] = r.json()["name"]
    await _one_shape(owner, label, project["sample"]["id"])
    in_order = sorted(names, key=uuid.UUID)  # as the export walks them
    written, later = in_order[0], in_order[4]  # pages: [0, 1] [2, 3] [4, 5]
    monkeypatch.setattr(export_service, "BATCH_SIZE", 2)

    real_names_for = export_service._names_for
    meddled: list[bool] = []

    async def meanwhile(db, ids):
        # Once, after the first page is fetched and before the next.
        if not meddled:
            meddled.append(True)
            await _sql("DELETE FROM samples WHERE id IN (:a, :b)", a=written, b=later)
            r = await owner.post(f"/api/samples?dataset_id={ds}", {"name": "Late sample"})
            assert r.status_code == 201, r.text
        return await real_names_for(db, ids)

    monkeypatch.setattr(export_service, "_names_for", meanwhile)
    r = await owner.get(f"/api/exports/{ds}/download?content=all")
    assert r.status_code == 200, r.text
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    entries = {n for n in zf.namelist() if n.endswith(".json")}
    # Everything listed at the start, but the sample deleted before its page.
    assert entries == {f"{names[s]}.json" for s in in_order if s != later}, entries
    errors = zf.read("EXPORT_ERRORS.txt").decode()
    assert f"{names[later]} ({later}): deleted while the export was being made" in errors
    assert written not in errors


async def test_built_but_empty_final_sets_export_as_empty_files(project, set_dataset_row):
    """A 0-shape majority set, built and approved, exports as an empty file
    rather than being refused as "No final set to export yet": the guard
    counts built sets, not shapes."""
    owner, ds, sid = project["owner"], project["ds"]["id"], project["sample"]["id"]
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    r = await owner.get(f"/api/exports/{ds}/download?content=final")
    assert r.status_code == 400  # nothing built: still refused
    assert "No final set to export yet" in r.json()["detail"]
    # Built, and empty (the annotators drew nothing the rule kept).
    await _sql(
        "UPDATE samples SET final_built_at = now(), final_source = 'majority' WHERE id = :s",
        s=sid,
    )
    r = await owner.get(f"/api/exports/{ds}/download?content=final")
    assert r.status_code == 200, r.text
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    coco = json.loads(zf.read(f"{project['sample']['name']}.json"))
    assert coco["annotations"] == []
    assert coco["info"]["final_set"]["built"] is True
    (row,) = csv.DictReader(io.StringIO(zf.read("final_set_status.csv").decode("utf-8-sig")))
    assert (row["sample_id"], row["final_set_built"]) == (sid, "yes")
    # Every layer, with nothing drawn, is still refused.
    r = await owner.get(f"/api/exports/{ds}/download?content=all")
    assert r.status_code == 400


async def test_every_csv_in_an_export_starts_with_a_byte_order_mark(
    project, set_dataset_row, make_label
):
    """Excel on Windows reads a CSV without one in the local code page, which
    garbles every accented name."""
    owner, ds, sid = project["owner"], project["ds"]["id"], project["sample"]["id"]
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    name = "Clé d'été"
    assert (await owner.patch(f"/api/samples/{sid}", {"name": name})).status_code == 200
    label = await make_label(owner, project["ws"]["id"])
    await _one_shape(owner, label, sid)
    # In the final set directly: building one is not this test's subject.
    await _sql("UPDATE annotations SET is_final = true WHERE sample_id = :s", s=sid)

    r = await owner.get(f"/api/exports/{ds}/download?content=final")
    assert r.status_code == 200, r.text
    raw = zipfile.ZipFile(io.BytesIO(r.content)).read("final_set_status.csv")
    assert raw.startswith(codecs.BOM_UTF8)
    table = raw.decode("utf-8-sig")
    assert table.startswith("sample,")
    assert name in table

    r = await owner.get(f"/api/exports/statistics?organization_id={project['org']['id']}")
    assert r.status_code == 200, r.text
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    tables = [n for n in zf.namelist() if n.endswith(".csv")]
    assert len(tables) == 6
    for entry in tables:
        raw = zf.read(entry)
        assert raw.startswith(codecs.BOM_UTF8), entry
        assert not raw.decode("utf-8-sig").startswith("﻿"), entry
    assert name in zf.read("samples.csv").decode("utf-8-sig")
    assert not zf.read("README.txt").startswith(codecs.BOM_UTF8)


async def test_a_built_sample_deleted_during_an_export_is_named_not_fatal(
    project, set_dataset_row, make_label, monkeypatch
):
    """Checking whether a sample's final set is current reads the sample again.
    If the sample was deleted meanwhile, it is listed in EXPORT_ERRORS.txt and
    the rest of the archive is written, rather than the whole archive coming
    back as a 200 with no bytes while the page reports "downloaded"."""
    from src.services import export_service

    owner, ds = project["owner"], project["ds"]["id"]
    await set_dataset_row(ds, width=1280, height=720, frame_count=100)
    label = await make_label(owner, project["ws"]["id"])
    r = await owner.post(f"/api/samples?dataset_id={ds}", {"name": "Built"})
    assert r.status_code == 201, r.text
    built = r.json()["id"]
    await _one_shape(owner, label, project["sample"]["id"])
    await _sql("UPDATE samples SET final_built_at = now() WHERE id = :s", s=built)

    real_names_for = export_service._names_for

    async def meanwhile(db, ids):
        await _sql("DELETE FROM samples WHERE id = :s", s=built)
        return await real_names_for(db, ids)

    monkeypatch.setattr(export_service, "_names_for", meanwhile)
    for content in ("all", "final"):
        r = await owner.get(f"/api/exports/{ds}/download?content={content}")
        if content == "final" and r.status_code == 400:
            continue  # nothing built is left: refused up front
        assert r.status_code == 200, r.text
        assert r.content, "an empty archive"
        zf = zipfile.ZipFile(io.BytesIO(r.content))
        errors = zf.read("EXPORT_ERRORS.txt").decode()
        assert f"Built ({built}): deleted while the export was being made" in errors


async def test_an_export_explains_what_a_frame_number_is(project, set_dataset_row):
    owner, ds, sid = project["owner"], project["ds"]["id"], project["sample"]["id"]
    await set_dataset_row(
        ds, width=1280, height=720, frame_count=100, fps=30.0, source_fps=60.0, target_fps=30.0
    )
    r = await owner.get(f"/api/exports/sample/{sid}/coco")
    assert r.status_code == 200, r.text
    note = r.json()["info"]["video"]["frame_numbers"]
    assert "reduced from 60 to 30 fps" in note
    assert r.json()["info"]["video"]["source_fps"] == 60.0


async def test_a_variable_rate_video_reduced_explains_that_frames_cannot_be_found_by_time(
    project, set_dataset_row
):
    owner, ds, sid = project["owner"], project["ds"]["id"], project["sample"]["id"]
    await set_dataset_row(
        ds,
        width=1280,
        height=720,
        frame_count=100,
        fps=30.0,
        source_fps=75.472,
        target_fps=30.0,
        video_warning="Variable frame rate (about 75.472 fps on average, 120 in its header)",
    )
    r = await owner.get(f"/api/exports/sample/{sid}/coco")
    assert r.status_code == 200, r.text
    note = r.json()["info"]["video"]["frame_numbers"]
    assert "frame rate varied" in note
    assert "cannot be found in the original file" in note


# ── An export at the video's own size ──


async def test_a_video_exports_at_its_own_size_when_asked(
    project, make_user, add_member, make_label, set_dataset_row
):
    """Shapes are stored at 1280x720 for a 1080p video. Asked for its own size,
    the export multiplies every coordinate by 1920 / 1280 and 1080 / 720, and
    says so; the ZIP gives the same file as the editor's download."""
    owner, sid = project["owner"], project["sample"]["id"]
    ann = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], ann, "annotator")
    r = await owner.put(f"/api/samples/{sid}/assignments", {"annotator_ids": [ann.id]})
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    await set_dataset_row(project["ds"]["id"], width=1920, height=1080)
    for kind, points in (
        ("point", [[10, 20]]),
        ("bounding_box", [[10, 20], [110, 20], [110, 70], [10, 70]]),
        ("polygon", [[0, 0], [100.5, 0], [100.5, 33.3]]),
    ):
        body = {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": kind,
            "geometry": {"points": points},
        }
        assert (await ann.post("/api/annotations", body)).status_code == 201

    stored = await _sample_coco(owner, sid)
    assert (stored["images"][0]["width"], stored["images"][0]["height"]) == (1280, 720)
    assert stored["info"]["coordinate_space"]["width"] == 1280

    r = await owner.get(f"/api/exports/sample/{sid}/coco", params={"size": "native"})
    assert r.status_code == 200, r.text
    own = r.json()
    assert (own["images"][0]["width"], own["images"][0]["height"]) == (1920, 1080)
    space = own["info"]["coordinate_space"]
    assert (space["width"], space["height"]) == (1920, 1080)
    assert "original resolution" in space["note"]
    by_type = {a["annotation_type"]: a for a in own["annotations"]}
    assert by_type["point"]["keypoints"][:2] == [15, 30]
    assert by_type["bounding_box"]["bbox"] == [15, 30, 150, 75]
    assert by_type["polygon"]["segmentation"] == [[0, 0, 150.75, 0, 150.75, 49.95]]

    r = await owner.get(f"/api/exports/{project['ds']['id']}/download", params={"size": "native"})
    assert r.status_code == 200, r.text
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    (entry,) = zf.namelist()
    from_zip = json.loads(zf.read(entry))
    assert from_zip["annotations"] == own["annotations"]
    assert from_zip["images"] == own["images"]


async def test_an_unknown_export_size_is_refused(project, set_dataset_row):
    await set_dataset_row(project["ds"]["id"], width=1920, height=1080)
    r = await project["owner"].get(
        f"/api/exports/sample/{project['sample']['id']}/coco", params={"size": "huge"}
    )
    assert r.status_code == 422
