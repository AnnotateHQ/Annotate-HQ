"""What the statistics export actually contains.

test_statistics_export.py checks that the endpoint is manager-only and returns
a ZIP. These tests check the contents, which are the point: six CSVs of
aggregated organization data that someone will open in a spreadsheet and draw
conclusions from.

Two things can go wrong quietly. An aggregation that forgets its organization
filter puts another customer's work in your download, and nothing about the file
looks wrong. And sample names are free text, so a comma or a quote in one can
shift every column to its right, which also looks like data rather than damage.
"""

import csv
import io
import zipfile

import pytest
import pytest_asyncio


def _entries(zip_bytes: bytes) -> dict[str, str]:
    zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
    # utf-8-sig: each CSV starts with a byte-order mark, for Excel.
    return {name: zf.read(name).decode("utf-8-sig") for name in zf.namelist()}


def _rows(csv_text: str) -> list[dict[str, str]]:
    return list(csv.DictReader(io.StringIO(csv_text)))


@pytest_asyncio.fixture
async def two_orgs(project, make_user):
    """The caller's organization, and a second one they have nothing to do with."""
    outsider = await make_user("Outsider")
    other_org = (
        await outsider.post("/api/organizations", {"name": "Rival Clinic", "slug": "rival-clinic"})
    ).json()
    other_ws = (
        await outsider.post(
            f"/api/workspaces?organization_id={other_org['id']}",
            {"name": "Rival WS", "slug": "rival-ws"},
        )
    ).json()
    other_ds = (
        await outsider.post(f"/api/datasets?workspace_id={other_ws['id']}", {"name": "Rival DS"})
    ).json()
    await outsider.post(
        f"/api/samples?dataset_id={other_ds['id']}", {"name": "RIVAL_SECRET_SAMPLE"}
    )
    return {**project, "outsider": outsider, "other_org": other_org}


async def test_the_export_contains_only_the_callers_organization(two_orgs):
    """A leak here hands one customer another's sample names and staff list."""
    org_id = two_orgs["org"]["id"]
    r = await two_orgs["owner"].get(f"/api/exports/statistics?organization_id={org_id}")
    assert r.status_code == 200, r.text

    everything = "\n".join(_entries(r.content).values())
    assert "RIVAL_SECRET_SAMPLE" not in everything
    assert "Rival Clinic" not in everything
    assert two_orgs["outsider"].email not in everything


async def test_the_zip_contains_the_documented_tables(two_orgs):
    """The README promises six tables; a consumer's script will expect them."""
    org_id = two_orgs["org"]["id"]
    r = await two_orgs["owner"].get(f"/api/exports/statistics?organization_id={org_id}")
    names = set(_entries(r.content))
    assert names == {
        "README.txt",
        "samples.csv",
        "time_per_user_sample.csv",
        "members.csv",
        "agreement_per_frame.csv",
        "agreement_pairs.csv",
        "status_transitions.csv",
    }


async def test_a_comma_in_a_sample_name_does_not_shift_the_columns(project):
    """Free text goes into a CSV, so it has to be quoted rather than trusted.

    A name with a comma and a quote in it is the classic way a table silently
    gains a column and every value after it lands under the wrong header.
    """
    owner, ds_id = project["owner"], project["ds"]["id"]
    awkward = 'Case 12, "left" side; pass'
    created = await owner.post(f"/api/samples?dataset_id={ds_id}", {"name": awkward})
    assert created.status_code == 201, created.text

    r = await owner.get(f"/api/exports/statistics?organization_id={project['org']['id']}")
    rows = _rows(_entries(r.content)["samples.csv"])

    # Parsed back through a real CSV reader, the name must survive intact and
    # the row must still have exactly the header's fields.
    match = [row for row in rows if row.get("sample") == awkward]
    assert match, f"name did not round-trip; got {[row.get('sample') for row in rows]}"
    assert None not in match[0], "a stray delimiter split the row into extra columns"


async def test_time_is_credited_to_the_person_who_logged_it(project, make_user, add_member):
    """Per-user time is what people are measured by, so misattribution matters.

    Two people log different amounts on the same sample; each must appear with
    their own total rather than the sample's combined figure.
    """
    owner = project["owner"]
    ann = await make_user("Ann")
    rev = await make_user("Rev")
    for u in (ann, rev):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [ann.id], "reviewer_ids": [rev.id]},
    )

    assert (
        await ann.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 600, "last_frame": 0})
    ).status_code == 200
    assert (
        await rev.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 1800, "last_frame": 0})
    ).status_code == 200

    r = await owner.get(f"/api/exports/statistics?organization_id={project['org']['id']}")
    rows = _rows(_entries(r.content)["time_per_user_sample.csv"])

    seconds_by_person = {}
    for row in rows:
        person = row.get("user") or row.get("full_name") or row.get("member")
        raw = row.get("seconds") or row.get("time_spent_seconds") or row.get("hours")
        if person and raw:
            seconds_by_person[person] = float(raw)

    assert "Ann" in seconds_by_person, f"annotator missing from time table: {rows}"
    assert "Rev" in seconds_by_person, f"reviewer missing from time table: {rows}"
    # Whether the column is seconds or hours, the reviewer logged three times
    # the annotator; the ratio is what proves it is per-person and not shared.
    assert seconds_by_person["Rev"] == pytest.approx(seconds_by_person["Ann"] * 3, rel=0.01)


async def test_members_count_their_time_on_a_sample_without_a_role(project, make_user, add_member):
    """A manager who opens a sample just to look logs time there (16 s here).
    members.csv counts it, as time_per_user_sample.csv does, so the members'
    totals add up to the samples' totals."""
    owner = project["owner"]
    ann = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], ann, "annotator")
    sid = project["sample"]["id"]
    other = (
        await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S2"})
    ).json()
    await owner.put(f"/api/samples/{sid}/assignments", {"annotator_ids": [ann.id]})
    assert (
        await ann.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 89})
    ).status_code == 200
    # The owner has no role on either sample.
    for s in (sid, other["id"]):
        r = await owner.put(f"/api/samples/{s}/time", {"time_spent_seconds": 8})
        assert r.status_code == 200, r.text

    r = await owner.get(f"/api/exports/statistics?organization_id={project['org']['id']}")
    entries = _entries(r.content)
    seconds = {row["user_id"]: int(row["logged_seconds"]) for row in _rows(entries["members.csv"])}
    assert seconds == {ann.id: 89, owner.id: 16}
    samples_total = sum(
        int(row["sample_total_time_seconds"]) for row in _rows(entries["samples.csv"])
    )
    assert sum(seconds.values()) == samples_total


async def test_an_organization_with_no_work_still_exports(project):
    """An empty export should be empty tables, not a failure or a broken ZIP."""
    r = await project["owner"].get(
        f"/api/exports/statistics?organization_id={project['org']['id']}"
    )
    assert r.status_code == 200
    entries = _entries(r.content)
    # Headers present, no data rows: a consumer can still parse it.
    for name in ("samples.csv", "members.csv", "status_transitions.csv"):
        assert entries[name].strip().splitlines(), f"{name} has no header row"


async def test_agreement_pairs_show_who_agrees_with_whom_on_what(project, make_user, add_member):
    """The per-frame score alone shows that a frame is contested, not by whom or
    on which label. agreement_pairs.csv names the pair, the label, and how each
    side drew or tagged it; agreement_per_frame.csv names the pair agreeing
    least on each frame."""
    owner, sid = project["owner"], project["sample"]["id"]
    a1, a2 = await make_user("Ann1"), await make_user("Ann2")
    for u in (a1, a2):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id, a2.id], "reviewer_ids": []}
    )
    ws_id = project["ws"]["id"]
    car = (
        await owner.post("/api/labels", {"workspace_id": ws_id, "name": "Car", "color": "#f00"})
    ).json()
    moving = (
        await owner.post(
            "/api/labels",
            {"workspace_id": ws_id, "name": "Moving", "color": "#0f0", "label_type": "event"},
        )
    ).json()
    box = [[0, 0], [10, 0], [10, 10], [0, 10]]

    async def draw(actor, frame, kind, label):
        geometry = {"points": box if kind == "bounding_box" else []}
        r = await actor.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": frame,
                "annotation_type": kind,
                "geometry": geometry,
            },
        )
        assert r.status_code == 201, r.text

    await draw(a1, 0, "bounding_box", car)
    await draw(a2, 0, "bounding_box", car)  # the same box: they agree
    await draw(a1, 1, "bounding_box", car)  # only Ann1 drew on frame 1
    await draw(a1, 5, "tag", moving)
    await draw(a2, 5, "tag", moving)  # both tagged frame 5
    await draw(a1, 6, "tag", moving)  # only Ann1 tagged frame 6

    r = await owner.get(f"/api/exports/statistics?organization_id={project['org']['id']}")
    assert r.status_code == 200, r.text
    tables = _entries(r.content)
    pairs = [row for row in _rows(tables["agreement_pairs.csv"]) if row["sample_id"] == sid]

    def one(kind, frame):
        found = [p for p in pairs if p["kind"] == kind and p["frame_start"] == str(frame)]
        assert len(found) == 1, pairs
        return found[0]

    names = {"Ann1", "Ann2"}
    agree = one("shape", 0)
    assert {agree["annotator_a"], agree["annotator_b"]} == names
    assert {agree["annotator_a_id"], agree["annotator_b_id"]} == {a1.id, a2.id}
    assert (agree["label"], agree["verdict"], float(agree["score"])) == ("Car", "both", 1.0)
    assert (agree["a_count"], agree["b_count"]) == ("1", "1")

    alone = one("shape", 1)
    assert alone["verdict"] in ("only_a", "only_b")
    lone = alone["annotator_a"] if alone["verdict"] == "only_a" else alone["annotator_b"]
    assert lone == "Ann1"
    # Ann2 drew nothing on frame 1: the pair is not compared there.
    assert alone["score"] == ""

    both = one("event", 5)
    assert (both["label"], both["verdict"], both["frame_end"]) == ("Moving", "both", "5")
    only = one("event", 6)
    lone = only["annotator_a"] if only["verdict"] == "only_a" else only["annotator_b"]
    assert only["verdict"] != "both"
    assert lone == "Ann1"

    frames = {
        row["frame_number"]: row
        for row in _rows(tables["agreement_per_frame.csv"])
        if row["sample_id"] == sid
    }
    assert frames["0"]["lowest_pair_label"] == "Car"
    assert float(frames["0"]["lowest_pair_score"]) == 1.0
    assert {frames["0"]["lowest_pair_annotator_a"], frames["0"]["lowest_pair_annotator_b"]} == names
    assert frames["0"]["shapes_drawn_by"] == "2"
    # Frame 1, drawn by Ann1 alone, is marked: no IoU (not 0), no pair
    # agreeing least, drawn by one annotator.
    assert frames["1"]["iou"] == ""
    assert frames["1"]["lowest_pair_label"] == ""
    assert frames["1"]["shapes_drawn_by"] == "1"

    [row] = [r for r in _rows(tables["samples.csv"]) if r["sample_id"] == sid]
    assert row["mean_iou"] == "1.0"
    assert (row["shape_frames_compared"], row["shape_frames_one_annotator"]) == ("1", "1")
    assert row["shape_frames_some_empty"] == "0"
    # Tagged frames 5 and 6, the same events on frame 5 only.
    assert (row["tagged_frames"], row["same_events_frames"]) == ("2", "1")
    assert float(row["same_events"]) == 0.5
    # Frame 1, drawn by Ann1 alone, counts 0 in mean_iou_all: (1 + 0) / 2.
    assert float(row["mean_iou_all"]) == 0.5
    # Frame 6, tagged by Ann1 alone, is left out of same_events_shared.
    assert (row["shared_tagged_frames"], float(row["same_events_shared"])) == ("1", 1.0)
    # The combined figure is still exported: frame 0 scores 1, frame 5 1,
    # frame 6 0.
    assert float(row["overall_agreement"]) == pytest.approx(2 / 3, abs=1e-4)


async def test_samples_state_whether_they_are_of_a_video_or_a_ct_scan(
    project, ct_project, set_dataset_row
):
    """A CT scan's frames are its slices, stored from 0: samples.csv states
    which kind each sample is (last column), and the README explains how to
    read it."""
    await set_dataset_row(ct_project["ds"]["id"], media_kind="ct")
    for p, kind in ((project, "video"), (ct_project, "ct")):
        r = await p["owner"].get(f"/api/exports/statistics?organization_id={p['org']['id']}")
        entries = _entries(r.content)
        header = entries["samples.csv"].lstrip("﻿").splitlines()[0].split(",")
        # New columns go after these, so earlier columns keep their positions.
        assert header[header.index("agreement_notes") + 1] == "media"
        assert header.index("media") < header.index("same_events")
        rows = _rows(entries["samples.csv"])
        assert {row["media"] for row in rows} == {kind}
        readme = next(v for k, v in entries.items() if k.lower().startswith("readme"))
        assert "slice = frame + 1" in readme
        assert " held " not in readme
        assert " holds " not in readme


async def test_the_readme_explains_the_agreement_columns(project):
    """Every agreement column a script will read is described, with the frames
    drawn by one annotator only said to be left out of mean_iou."""
    r = await project["owner"].get(
        f"/api/exports/statistics?organization_id={project['org']['id']}"
    )
    entries = _entries(r.content)
    readme = entries["README.txt"]
    header = entries["samples.csv"].lstrip("﻿").splitlines()[0].split(",")
    for column in (
        "same_events",
        "tagged_frames",
        "same_events_frames",
        "shape_frames_compared",
        "shape_frames_one_annotator",
        "shape_frames_some_empty",
        "mean_iou_all",
        "same_events_shared",
        "shared_tagged_frames",
        "overall_agreement",
    ):
        assert column in header
        assert column in readme
    assert "shapes_drawn_by" in entries["agreement_per_frame.csv"].splitlines()[0]
    assert "shapes_drawn_by" in readme
    assert "not in mean_iou" in readme
    assert "\N{EM DASH}" not in readme


async def test_the_readme_tells_no_history(project):
    """The README describes the export as it is: no dates and no notes about
    how earlier exports were computed, which a new user cannot place."""
    import re

    r = await project["owner"].get(
        f"/api/exports/statistics?organization_id={project['org']['id']}"
    )
    readme = _entries(r.content)["README.txt"]
    body = readme.split("\nGenerated ", 1)[0]
    assert not re.search(r"\b20\d\d\b", body), "a date in the README's text"
    assert "flawed" not in body
    assert "made before" not in body
