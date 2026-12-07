"""Which layer of annotations a fine-tune learns from (training_service).

By default it takes the final set where the sample has one, else the final set
its rule would build from the annotators' layers, else the caller's own. Taking every
layer at once (each annotator's drawings and the final set built from them)
would teach a reviewed sample's objects two or three times.
"""

import pytest

from src.config import settings
from src.services.consensus import _area
from tests.helpers import finish_annotating, polygon_annotation, square


def _forget_combined() -> None:
    """Empty training_service's cache of combined outlines."""
    from src.services import training_service

    training_service._COMBINED.clear()
    training_service._combined_points = 0


async def _polygon(actor, sid, label, pts, frame=0, **extra):
    r = await actor.post(
        "/api/annotations", polygon_annotation(sid, label["id"], pts, frame, **extra)
    )
    assert r.status_code == 201, r.text
    return r.json()


async def _team(project, make_user, add_member, make_label, annotators=2):
    owner = project["owner"]
    people = [await make_user(f"Ann {i}") for i in range(annotators)]
    rev = await make_user("Rev")
    for u in (*people, rev):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [u.id for u in people], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    return owner, people, rev, sid, label


async def _examples(actor, project, label, **params):
    q = "&".join(f"{k}={v}" for k, v in params.items())
    r = await actor.get(
        f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}&label_id={label['id']}"
        + (f"&{q}" if q else "")
    )
    assert r.status_code == 200, r.text
    return r.json()["samples"]


def _objects(sample, frame=0):
    (f,) = [x for x in sample["frames"] if x["frame"] == frame]
    return f["objects"]


def _area_of(obj):
    return sum(abs(_area(p)) for p in obj["polygons"])


async def _to_review(owner, sid):
    await finish_annotating(sid)
    for status in ("in_progress", "completed", "review"):
        r = await owner.put(f"/api/samples/{sid}/status", {"status": status})
        assert r.status_code == 200, r.text


async def test_by_default_two_annotators_give_the_final_set_their_rule_builds(
    project, make_user, add_member, make_label
):
    """The workspace's rule, majority unless set: with two annotators, both."""
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))  # the same object, a little off
    await _polygon(a1, sid, label, square(400, 400))  # only Ann 0 drew this one

    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["rule"], s["layers"], s["examples"]) == ("rule", "majority", 2, 1)
    (obj,) = _objects(s)
    # What both covered: x from 10 to 100.
    assert _area_of(obj) == pytest.approx(9_000)


async def test_by_default_a_final_set_wins_over_the_layers(
    project, make_user, add_member, make_label
):
    owner, (a1, a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    await _to_review(owner, sid)
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    finals = [
        a for a in (await rev.get(f"/api/annotations?sample_id={sid}")).json() if a["is_final"]
    ]
    assert len(finals) == 1

    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["examples"]) == ("final", 1)
    (obj,) = _objects(s)
    assert obj["polygons"] == [finals[0]["geometry"]["points"]]


async def test_a_final_set_with_nothing_of_the_label_gives_nothing(
    project, make_user, add_member, make_label
):
    """The final set is what review agreed on: none of this label means none
    was agreed, not a reason to fall back to the layers."""
    owner, (a1, a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    other = await make_label(owner, project["ws"]["id"], name="other")
    await _polygon(a1, sid, other, square(0, 0))
    await _polygon(a2, sid, other, square(5, 0))
    await _polygon(a1, sid, label, square(300, 300))  # one annotator only
    await _to_review(owner, sid)
    assert (await rev.post(f"/api/samples/{sid}/final/build", {})).status_code == 200

    # Listed with nothing and a reason, rather than silently dropped.
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["examples"]) == ("final", 0)
    assert s["note"] == f"{label['name']}: none in its final set."
    assert [s["source"] for s in await _examples(owner, project, other)] == ["final"]


async def test_by_default_nobody_elses_work_means_your_own(
    project, make_user, add_member, make_label
):
    """Annotators assigned but not started: there are no layers to intersect,
    so the caller's own drawings are used."""
    owner, _people, _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(owner, sid, label, square(20, 20))
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["examples"]) == ("mine", 1)
    assert _objects(s)[0]["polygons"] == [square(20, 20)]


async def test_an_annotator_who_has_not_started_does_not_count_in_the_rule(
    project, make_user, add_member, make_label
):
    owner, (a1, a2, _a3), _rev, sid, label = await _team(
        project, make_user, add_member, make_label, annotators=3
    )
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(50, 0))
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["layers"]) == ("rule", 2)
    assert _area_of(_objects(s)[0]) == pytest.approx(5_000)


async def test_one_layer_is_used_as_drawn(project, make_user, add_member, make_label):
    owner, (a1,), _rev, sid, label = await _team(
        project, make_user, add_member, make_label, annotators=1
    )
    star = [[0, 0], [50, 20], [100, 0], [80, 50], [100, 100], [50, 80], [0, 100], [20, 50]]
    await _polygon(a1, sid, label, star)
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["layers"]) == ("rule", 1)
    assert _objects(s)[0]["polygons"] == [[[float(x), float(y)] for x, y in star]]


async def test_an_object_drawn_in_pieces_is_one_example(project, make_user, add_member, make_label):
    owner, (a1,), _rev, sid, label = await _team(
        project, make_user, add_member, make_label, annotators=1
    )
    await _polygon(a1, sid, label, square(0, 0, 50), group_id=1)
    await _polygon(a1, sid, label, square(200, 0, 50), group_id=1)
    await _polygon(a1, sid, label, square(400, 0, 50))
    (s,) = await _examples(owner, project, label)
    objs = _objects(s)
    assert sorted(len(o["polygons"]) for o in objs) == [1, 2]
    assert s["examples"] == 2


async def test_every_layer_keeps_each_persons_object_and_corrections_replace(
    project, make_user, add_member, make_label
):
    owner, (a1, a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    original = await _polygon(a1, sid, label, square(0, 0), group_id=1)
    await _polygon(a2, sid, label, square(10, 0), group_id=1)
    await _polygon(rev, sid, label, square(5, 5), adjudicates_id=original["id"], group_id=1)
    (s,) = await _examples(owner, project, label, source="all")
    assert s["source"] == "all"
    objs = _objects(s)
    # Ann 0's object (now the reviewer's correction of it) and Ann 1's: two.
    assert len(objs) == 2
    polys = sorted(p for o in objs for p in o["polygons"])
    assert square(5, 5) in polys
    assert square(0, 0) not in polys


async def test_one_persons_layer_and_your_own(project, make_user, add_member, make_label):
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(200, 0))
    await _polygon(owner, sid, label, square(400, 0))
    (s,) = await _examples(owner, project, label, source="person", person_id=a2.id)
    assert (s["source"], _objects(s)[0]["polygons"]) == ("person", [square(200, 0)])
    (s,) = await _examples(owner, project, label, source="mine")
    assert (s["source"], _objects(s)[0]["polygons"]) == ("mine", [square(400, 0)])
    # Who has drawn the label, to choose from.
    r = await owner.get(
        f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}&label_id={label['id']}"
    )
    people = {p["name"]: p["shapes"] for p in r.json()["people"]}
    assert people == {"Ann 0": 1, "Ann 1": 1, "Owner": 1}


async def test_the_final_set_only_leaves_out_samples_without_one(
    project, make_user, add_member, make_label
):
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    assert await _examples(owner, project, label, source="final") == []
    (s,) = await _examples(owner, project, label)
    assert s["source"] == "rule"


async def test_each_sample_of_the_workspace_shows_where_its_examples_came_from(
    project, make_user, add_member, make_label
):
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0), frame=3)
    await _polygon(a2, sid, label, square(0, 10), frame=3)
    r = await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S2"})
    assert r.status_code == 201, r.text
    s2 = r.json()["id"]
    await _polygon(owner, s2, label, square(0, 0), frame=8)
    got = {s["sample_name"]: s for s in await _examples(owner, project, label)}
    assert got["S1"]["source"] == "rule"
    assert got["S1"]["frames"][0]["frame"] == 3
    # Nobody assigned to S2, and the owner annotated it alone: their own.
    assert got["S2"]["source"] == "mine"
    # The editor asks for its one sample.
    only = await _examples(owner, project, label, sample_id=s2)
    assert [s["sample_name"] for s in only] == ["S2"]


async def test_only_managers_may_ask_and_only_about_their_workspace(
    project, make_user, add_member, make_label
):
    owner, (a1, _a2), _rev, _sid, label = await _team(project, make_user, add_member, make_label)
    base = f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}&label_id={label['id']}"
    assert (await a1.get(base)).status_code == 403
    assert (await owner.get(base + "&source=everything")).status_code == 422
    assert (await owner.get(base + "&source=person")).status_code == 400
    stranger = await make_user("Stranger")
    # Someone with no annotations here has an empty layer, nothing more.
    r = await owner.get(base + f"&source=person&person_id={stranger.id}")
    assert r.status_code == 200
    assert r.json()["samples"] == []

    # Another organization's label or sample is not found here.
    r = await stranger.post("/api/organizations", {"name": "O2", "slug": f"o2-{stranger.id[:8]}"})
    org2 = r.json()
    r = await stranger.post(
        f"/api/workspaces?organization_id={org2['id']}",
        {"name": "W2", "slug": f"w2-{stranger.id[:8]}"},
    )
    ws2 = r.json()
    label2 = await make_label(stranger, ws2["id"])
    r = await owner.get(
        f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}&label_id={label2['id']}"
    )
    assert r.status_code == 404
    ds2 = (await stranger.post(f"/api/datasets?workspace_id={ws2['id']}", {"name": "D2"})).json()
    sample2 = (await stranger.post(f"/api/samples?dataset_id={ds2['id']}", {"name": "X"})).json()
    assert (await owner.get(base + f"&sample_id={sample2['id']}")).status_code == 404
    assert (
        await stranger.get(
            f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}&label_id={label['id']}"
        )
    ).status_code == 403


# ── every layer: whose object a shape is (pure, no database) ──


def _row(rid, owner, group=None, adj=None, frame=0, track=None):
    from types import SimpleNamespace

    from src.models.annotation import AnnotationType

    return SimpleNamespace(
        id=rid,
        annotation_type=AnnotationType.polygon,
        created_by_id=owner,
        group_id=group,
        track_id=track,
        adjudicates_id=adj,
        frame_number=frame,
        geometry={"points": square(0, 0, 10)},
    )


def _keys(rows, extra_corrected=(), rejected=()):
    import uuid

    from src.services.training_service import OUTLINES, SampleExamples, _everyone

    out = SampleExamples(uuid.uuid4(), "s", uuid.uuid4(), "d", 30.0, "all")
    corrected = {r.adjudicates_id for r in rows if r.adjudicates_id is not None}
    _everyone(out, rows, corrected | set(extra_corrected), set(rejected), trains=OUTLINES)
    return {k: len(v) for k, v in out.frames.get(0, {}).items()}


def test_two_annotators_objects_with_the_same_group_number_stay_apart():
    keys = _keys([_row("a", "ann1", 1), _row("b", "ann2", 1), _row("c", "ann1", 1)])
    assert sorted(keys.values()) == [1, 2]  # ann1's two pieces together, ann2's apart


def test_a_correction_joins_its_originals_object_not_the_reviewers_own():
    # ann1's object is pieces a and b; a reviewer corrected a, and has a group 1 of their own.
    keys = _keys(
        [
            _row("a", "ann1", 1),
            _row("b", "ann1", 1),
            _row("fix", "rev", 1, adj="a"),
            _row("mine", "rev", 1),
        ]
    )
    # b with the correction (a replaced); the reviewer's own shape apart.
    assert sorted(keys.values()) == [1, 2]
    assert any(k.startswith("ann1:") and n == 2 for k, n in keys.items())


def test_a_correction_of_a_correction_follows_the_chain_to_the_start():
    keys = _keys(
        [
            _row("a", "ann1", 1),
            _row("b", "ann1", 1),
            _row("fix1", "rev1", 1, adj="a"),
            _row("fix2", "rev2", 1, adj="fix1"),
        ]
    )
    assert list(keys.values()) == [2]
    assert next(iter(keys)).startswith("ann1:")


def test_a_correction_whose_original_is_not_here_is_an_object_alone():
    assert _keys([_row("fix", "rev", 1, adj="gone")]) == {"u:fix": 1}
    # Two shapes correcting each other (a broken chain): neither stands alone
    # in for the other, so neither trains.
    assert _keys([_row("x", "r1", 1, adj="y"), _row("y", "r2", 1, adj="x")]) == {}


def test_an_ungrouped_shape_is_its_own_object_and_a_track_joins_pieces():
    keys = _keys(
        [
            _row("a", "ann1"),
            _row("b", "ann1"),
            _row("t1", "ann1", track="T"),
            _row("t2", "ann1", track="T"),
        ]
    )
    assert sorted(keys.values()) == [1, 1, 2]


async def test_someone_who_has_left_still_has_a_layer(project, make_user, add_member, make_label):
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(200, 0))
    members = (await owner.get(f"/api/organizations/{project['org']['slug']}")).json()["members"]
    (m,) = [m for m in members if m["user_id"] == a2.id]
    r = await owner.delete(f"/api/organizations/{project['org']['slug']}/members/{m['id']}")
    assert r.status_code == 204, r.text
    body = (
        await owner.get(
            f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}"
            f"&label_id={label['id']}&source=person&person_id={a2.id}"
        )
    ).json()
    (s,) = body["samples"]
    assert _objects(s)[0]["polygons"] == [square(200, 0)]
    assert any(p["id"] == a2.id for p in body["people"])


def test_a_track_and_a_group_shared_either_way_make_one_object():
    """The group tool joins a propagated piece (which keeps its track) to a
    drawn one: one object, one mask."""
    keys = _keys([_row("p", "ann1", group=5, track="T1"), _row("d", "ann1", group=5)])
    assert list(keys.values()) == [2]


def test_deleted_accounts_shapes_with_the_same_group_number_stay_apart():
    keys = _keys([_row("a", None, group=1), _row("b", None, group=1)])
    assert sorted(keys.values()) == [1, 1]


def test_every_layer_leaves_out_what_was_corrected_elsewhere_or_rejected():
    # A correction drawn under another label (not among these rows) still
    # takes the original out; a rejected shape is left out too.
    keys = _keys(
        [_row("a", "ann1", 1), _row("b", "ann2", 1), _row("c", "ann3", 1)],
        extra_corrected={"a"},
        rejected={"b"},
    )
    assert len(keys) == 1
    assert next(iter(keys)).startswith("ann3:")


async def test_a_manager_annotating_a_sample_works_blind_there(
    project, make_user, add_member, make_label
):
    """Assigned to annotate, a manager sees only their own work on that sample
    in the editor: training from there must not hand them the others' shapes,
    nor their names. From the workspace page they train on any layer."""
    owner = project["owner"]
    a1 = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], a1, "annotator")
    sid = project["sample"]["id"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id, owner.id], "reviewer_ids": []}
    )
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(owner, sid, label, square(300, 300))
    page = f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}&label_id={label['id']}"
    base = f"{page}&sample_id={sid}"
    # The choices that include the caller's own: their own shapes.
    for q in ("source=auto", "source=all", "source=mine", f"source=person&person_id={owner.id}"):
        body = (await owner.get(f"{base}&{q}")).json()
        (s,) = body["samples"]
        assert s["source"] == "mine", q
        assert _objects(s)[0]["polygons"] == [square(300, 300)], q
        assert "only your own" in s["note"]
        assert [p["name"] for p in body["people"]] == ["Owner"], q
    # The others leave the sample out: they are layers the caller does not see.
    for q in ("source=final", f"source=person&person_id={a1.id}"):
        body = (await owner.get(f"{base}&{q}")).json()
        assert body["samples"] == [], q
    # The workspace page: every layer, and everyone who drew the label.
    body = (await owner.get(f"{page}&source=all")).json()
    (s,) = body["samples"]
    drawn = sorted(p for o in _objects(s) for p in o["polygons"])
    assert drawn == sorted([square(0, 0), square(300, 300)])
    assert s["note"] is None
    assert sorted(p["name"] for p in body["people"]) == ["Ann", "Owner"]
    body = (await owner.get(f"{page}&source=person&person_id={a1.id}")).json()
    assert _objects(body["samples"][0])[0]["polygons"] == [square(0, 0)]


async def test_annotators_with_nothing_in_common_get_a_note(
    project, make_user, add_member, make_label
):
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(500, 500))
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["examples"]) == ("rule", 0)
    assert s["note"] == f"{label['name']}: the majority (2 of 2) keeps no shape."


async def test_an_annotator_who_drew_none_of_the_label_is_named(
    project, make_user, add_member, make_label
):
    """An annotator with work on the sample but none of this label leaves less
    than the rule needs: said at once, with their name, without combining."""
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    other = await make_label(owner, project["ws"]["id"], name="other")
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, other, square(0, 0))
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["examples"], s["layers"]) == ("rule", 0, 2)
    assert s["note"] == (
        f"{label['name']}: Ann 1 drew none, so the majority (2 of 2) of this label is null."
    )


async def test_a_final_set_built_before_later_work_gets_a_note(
    project, make_user, add_member, make_label
):
    owner, (a1, a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    await _to_review(owner, sid)
    assert (await rev.post(f"/api/samples/{sid}/final/build", {})).status_code == 200
    (s,) = await _examples(owner, project, label)
    assert s["note"] is None
    # The owner reopens the sample (annotators cannot save under review), and
    # an annotator changes their work after the build.
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200, r.text
    await _polygon(a1, sid, label, square(200, 200))
    (s,) = await _examples(owner, project, label)
    assert s["source"] == "final"
    assert "built before later changes" in s["note"]


async def test_a_blind_manager_who_drew_nothing_sees_no_trace_of_others(
    project, make_user, add_member, make_label
):
    """Not even an empty row: listing the sample would reveal that someone else
    drew the label there."""
    owner = project["owner"]
    a1 = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], a1, "annotator")
    sid = project["sample"]["id"]
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id, owner.id], "reviewer_ids": []}
    )
    label = await make_label(owner, project["ws"]["id"])
    await _polygon(a1, sid, label, square(0, 0))
    for source in ("auto", "all", "final"):
        body = (
            await owner.get(
                f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}"
                f"&label_id={label['id']}&source={source}&sample_id={sid}"
            )
        ).json()
        assert body == {"source": source, "samples": [], "people": []}, source


async def test_every_layer_notes_when_review_took_every_shape_out(
    project, make_user, add_member, make_label
):
    owner, (a1, _a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    shape = await _polygon(a1, sid, label, square(0, 0))
    await _to_review(owner, sid)
    r = await rev.post("/api/adjudications", {"annotation_id": shape["id"], "verdict": "rejected"})
    assert r.status_code in (200, 201), r.text
    (s,) = await _examples(owner, project, label, source="all")
    assert s["examples"] == 0
    assert "rejected" in s["note"]


def test_a_final_set_whose_reviewer_is_gone_keeps_its_objects_whole():
    import uuid

    from src.services.training_service import OUTLINES, SampleExamples, _own

    out = SampleExamples(uuid.uuid4(), "s", uuid.uuid4(), "d", 30.0, "final")
    rows = [_row("a", None, group=1), _row("b", None, group=1), _row("c", None, group=2)]
    _own(out, rows, trains=OUTLINES)
    assert sorted(len(v) for v in out.frames[0].values()) == [1, 2]


async def test_past_the_time_limit_each_sample_gets_a_note(
    project, make_user, add_member, make_label, monkeypatch
):
    monkeypatch.setattr(settings, "training_combine_seconds", -1.0)
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["examples"]) == ("rule", 0)
    assert s["note"].endswith(
        ": not computed in time. Build its final set, or choose other annotations."
    )


async def test_past_the_time_limit_while_combining_reports_it_with_the_count(
    project, make_user, add_member, make_label, monkeypatch
):
    """The time runs out between looking samples up and combining them."""
    from src.services import training_service

    calls = {"n": 0}

    def clock():
        calls["n"] += 1
        return 0.0 if calls["n"] <= 1 else 1e9  # the start; then late

    monkeypatch.setattr(training_service, "_now", clock)
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["layers"], s["examples"]) == ("rule", 2, 0)
    assert s["note"].endswith(
        ": not computed in time. Build its final set, or choose other annotations."
    )


async def test_a_blind_manager_on_a_sample_with_a_final_set_uses_their_own(
    project, make_user, add_member, make_label
):
    owner = project["owner"]
    a1, rev = await make_user("Ann"), await make_user("Rev")
    for u in (a1, rev):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, owner.id], "reviewer_ids": [rev.id]},
    )
    label = await make_label(owner, project["ws"]["id"])
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(owner, sid, label, square(5, 0))
    # The manager, as an annotator, moves the sample to completed; the reviewer
    # starts the review.
    await finish_annotating(sid)
    for who, status in ((owner, "in_progress"), (owner, "completed"), (rev, "review")):
        r = await who.put(f"/api/samples/{sid}/status", {"status": status})
        assert r.status_code == 200, r.text
    assert (await rev.post(f"/api/samples/{sid}/final/build", {})).status_code == 200
    (s,) = await _examples(owner, project, label, sample_id=sid)
    assert s["source"] == "mine"
    assert _objects(s)[0]["polygons"] == [square(5, 0)]
    assert "built before" not in s["note"]
    # From the workspace page: the final set.
    (s,) = await _examples(owner, project, label)
    assert s["source"] == "final"


async def test_too_many_shapes_to_combine_explains_what_to_do(
    project, make_user, add_member, make_label, monkeypatch
):
    from src.services import training_service
    from src.services.agreement_math import AgreementTooLarge

    def too_large(*_a, **_k):
        raise AgreementTooLarge("too large")

    monkeypatch.setattr(training_service.consensus, "plan_shapes", too_large)
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    (s,) = await _examples(owner, project, label, sample_id=sid)
    assert s["note"] == (
        f"{label['name']}: too many outlines to combine. Build its final set, or choose "
        "other annotations."
    )
    r = await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S2"})
    await _polygon(owner, r.json()["id"], label, square(0, 0))
    got = {x["sample_name"]: x for x in await _examples(owner, project, label)}
    assert got["S1"]["note"].startswith(f"{label['name']}: too many outlines to combine.")


@pytest.mark.parametrize(("rule", "objects"), [("intersection", 2), ("majority", 3), ("union", 3)])
async def test_with_no_final_set_training_gets_the_final_set_its_rule_would_build(
    project, make_user, add_member, make_label, rule, objects
):
    """Training's combining and a final set built by the sample's rule are the
    same computation (consensus.plan_shapes): on the same work they must give
    the same objects, outline for outline, frame by frame."""
    owner, people, rev, sid, label = await _team(
        project, make_user, add_member, make_label, annotators=3
    )
    for f in range(5):
        for i, person in enumerate(people):
            d = 4 * i + f  # each draws a little apart, differently on each frame
            # One object everyone drew.
            await _polygon(person, sid, label, square(10 + d, 10, 120), frame=f)
            # One drawn in two pieces, joined by a group.
            await _polygon(person, sid, label, square(300 + d, 300, 40), frame=f, group_id=7)
            await _polygon(person, sid, label, square(360 + d, 300, 40), frame=f, group_id=7)
            # One only the first two drew: kept by the majority and the union.
            if i < 2:
                await _polygon(person, sid, label, square(600, 600 + d, 50), frame=f)

    def shape_of(sample):
        return {
            f["frame"]: sorted(sorted(map(tuple, map(tuple, o["polygons"]))) for o in f["objects"])
            for f in sample["frames"]
        }

    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": rule})
    assert r.status_code == 200, r.text
    (combined,) = await _examples(owner, project, label)
    assert (combined["source"], combined["rule"], combined["layers"]) == ("rule", rule, 3)

    await _to_review(owner, sid)
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    (final,) = await _examples(owner, project, label)
    assert final["source"] == "final"

    assert shape_of(combined) == shape_of(final)
    # The shared object, the one in two pieces, and for the majority and the
    # union the one only two drew.
    assert all(len(f["objects"]) == objects for f in combined["frames"])
    assert len(combined["frames"]) == 5


async def test_the_workspace_rule_is_used_unless_the_sample_has_its_own(
    project, make_user, add_member, make_label
):
    """Three annotators, two drew an object: the majority keeps it, the
    intersection does not, the union keeps it and the third one's."""
    owner, (a1, a2, a3), _rev, sid, label = await _team(
        project, make_user, add_member, make_label, annotators=3
    )
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(5, 0))
    await _polygon(a3, sid, label, square(400, 400))
    (s,) = await _examples(owner, project, label)
    assert (s["rule"], s["examples"]) == ("majority", 1)
    r = await owner.patch(
        f"/api/workspaces/{project['ws']['id']}", {"overlap_rule": "intersection"}
    )
    assert r.status_code == 200, r.text
    (s,) = await _examples(owner, project, label)
    assert (s["rule"], s["examples"], s["note"]) == (
        "intersection",
        0,
        f"{label['name']}: the intersection keeps no shape.",
    )
    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": "union"})
    assert r.status_code == 200, r.text
    (s,) = await _examples(owner, project, label)
    assert (s["rule"], s["examples"]) == ("union", 2)


async def test_the_intersection_is_no_longer_a_choice(project, make_label):
    label = await make_label(project["owner"], project["ws"]["id"])
    r = await project["owner"].get(
        f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}"
        f"&label_id={label['id']}&source=intersection"
    )
    assert r.status_code == 422


async def _box(actor, sid, label, x, y, side, frame=0):
    r = await actor.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "bounding_box",
            "geometry": {"points": square(x, y, side)},
        },
    )
    assert r.status_code == 201, r.text


async def test_a_box_counts_in_the_intersection_as_in_the_final_set(
    project, make_user, add_member, make_label
):
    """One annotator outlined the object, the other boxed it: a final set built
    by intersection keeps the area both cover, so training's combining does."""
    owner, (a1, a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0, 100))
    await _box(a2, sid, label, 20, 0, 100)
    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": "intersection"})
    assert r.status_code == 200, r.text
    (inter,) = await _examples(owner, project, label)
    assert inter["examples"] == 1
    assert _area_of(_objects(inter)[0]) == pytest.approx(8_000)
    await _to_review(owner, sid)
    assert (await rev.post(f"/api/samples/{sid}/final/build", {})).status_code == 200
    (final,) = await _examples(owner, project, label, source="final")
    assert _objects(final)[0]["polygons"] == _objects(inter)[0]["polygons"]
    # Boxes themselves never train, nor count as someone's outlines.
    (every,) = await _examples(owner, project, label, source="all")
    assert every["examples"] == 1
    people = {
        p["name"]: p["shapes"]
        for p in (
            await owner.get(
                f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}"
                f"&label_id={label['id']}"
            )
        ).json()["people"]
    }
    assert people == {"Ann 0": 1}


@pytest.mark.parametrize(
    ("annotating", "reviewing"),
    # Not both: the platform refuses one person as annotator and reviewer of
    # the same sample.
    [(False, False), (True, False), (False, True)],
)
async def test_training_sees_others_work_exactly_when_the_annotations_page_does(
    project, make_user, add_member, make_label, annotating, reviewing
):
    """One rule for who sees whose layer in the editor
    (access.roles_can_see_all_layers): annotating a sample without reviewing
    it means working blind, a manager included; reviewing it, or managing
    without annotating it, sees all. The workspace page sees all."""
    owner = project["owner"]
    ann = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], ann, "annotator")
    sid = project["sample"]["id"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {
            "annotator_ids": [ann.id] + ([owner.id] if annotating else []),
            "reviewer_ids": [owner.id] if reviewing else [],
        },
    )
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    await _polygon(ann, sid, label, square(0, 0))
    await _polygon(owner, sid, label, square(300, 300))

    listed = (await owner.get(f"/api/annotations?sample_id={sid}")).json()
    page_sees_others = any(a["created_by_id"] == ann.id for a in listed)

    page = (
        f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}"
        f"&label_id={label['id']}&source=all"
    )

    def polys(body):
        return [
            p
            for s in body["samples"]
            for f in s["frames"]
            for o in f["objects"]
            for p in o["polygons"]
        ]

    body = (await owner.get(f"{page}&sample_id={sid}")).json()
    training_sees_others = square(0, 0) in polys(body)
    assert training_sees_others == page_sees_others
    assert page_sees_others == (reviewing or not annotating)
    # Nor does the list of people give the others away.
    assert any(p["id"] == ann.id for p in body["people"]) == page_sees_others
    # The workspace page: everyone's, whatever the manager's part.
    body = (await owner.get(page)).json()
    assert square(0, 0) in polys(body)
    assert any(p["id"] == ann.id for p in body["people"])


async def test_who_may_ask_and_whose_shapes_they_get(project, make_user, add_member, make_label):
    """The whole matrix: training is a manager's action (owner, admin,
    manager); among them, whoever annotates the sample works blind there in
    the editor, and trains on any layer from the workspace page. Everyone
    else is refused, whatever their part in the sample."""
    owner = project["owner"]
    slug, ws_id = project["org"]["slug"], project["ws"]["id"]
    sid = project["sample"]["id"]
    people = {
        name: await make_user(name)
        for name in (
            "Admin",
            "Manager",
            "AdminAnnotating",
            "ManagerReviewing",
            "Annotator",
            "Reviewer",
            "Outsider",
            "Gone",
        )
    }
    for name, role in (
        ("Admin", "admin"),
        ("AdminAnnotating", "admin"),
        ("Manager", "manager"),
        ("ManagerReviewing", "manager"),
        ("Annotator", "annotator"),
        ("Reviewer", "annotator"),
        ("Gone", "manager"),
    ):
        await add_member(owner, slug, people[name], role)
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {
            "annotator_ids": [people["Annotator"].id, people["AdminAnnotating"].id],
            "reviewer_ids": [people["Reviewer"].id, people["ManagerReviewing"].id],
        },
    )
    assert r.status_code == 200, r.text
    label = await make_label(owner, ws_id)
    await _polygon(people["Annotator"], sid, label, square(0, 0))
    await _polygon(people["AdminAnnotating"], sid, label, square(300, 300))
    # A manager who has since left the organization.
    members = (await owner.get(f"/api/organizations/{slug}")).json()["members"]
    (gone,) = [m for m in members if m["user_id"] == people["Gone"].id]
    assert (
        await owner.delete(f"/api/organizations/{slug}/members/{gone['id']}")
    ).status_code == 204

    base = f"/api/ai/finetune/examples?workspace_id={ws_id}&label_id={label['id']}&source=all"

    async def sees(actor, extra=""):
        r = await actor.get(base + extra)
        if r.status_code != 200:
            return r.status_code
        polys = [
            p
            for s in r.json()["samples"]
            for f in s["frames"]
            for o in f["objects"]
            for p in o["polygons"]
        ]
        return sorted(("ann" if p == square(0, 0) else "admin") for p in polys)

    everyone = ["admin", "ann"]
    assert await sees(owner) == everyone
    assert await sees(people["Admin"]) == everyone
    assert await sees(people["Manager"]) == everyone
    assert await sees(people["ManagerReviewing"]) == everyone
    # The workspace page: any layer, a manager annotating the sample too.
    assert await sees(people["AdminAnnotating"]) == everyone
    # Not managers: refused, whatever their part in the sample.
    for name in ("Annotator", "Reviewer", "Gone"):
        assert await sees(people[name]) == 403, name
    assert await sees(people["Outsider"]) == 403
    # The editor (one sample): annotating it means blind, an admin too.
    one = f"&sample_id={sid}"
    assert await sees(people["AdminAnnotating"], one) == ["admin"]
    r = await people["AdminAnnotating"].get(base + one)
    assert [s["source"] for s in r.json()["samples"]] == ["mine"]
    for name in ("Admin", "Manager", "ManagerReviewing"):
        assert await sees(people[name], one) == everyone, name
    for name in ("Annotator", "Reviewer", "Gone", "Outsider"):
        assert await sees(people[name], one) == 403, name


async def test_shapes_past_the_end_of_the_video_are_left_out(
    project, make_user, add_member, make_label, set_dataset_row
):
    """Captured, such a frame would be the video's last one: its mask paired
    with the wrong picture."""
    owner = project["owner"]
    sid = project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    await _polygon(owner, sid, label, square(0, 0), frame=10)
    await _polygon(owner, sid, label, square(0, 0), frame=99)
    await _polygon(owner, sid, label, square(0, 0), frame=100)
    await _polygon(owner, sid, label, square(0, 0), frame=5000)
    # Stored before shapes past the end were refused (an import, say):
    # the video's length is known only now.
    await set_dataset_row(project["ds"]["id"], frame_count=100)
    (s,) = await _examples(owner, project, label)
    assert [f["frame"] for f in s["frames"]] == [10, 99]
    assert s["note"] == "2 shapes on frames past the end of the video left out."


async def test_an_event_label_gives_nothing_to_train_on(project, make_user, add_member, make_label):
    owner = project["owner"]
    sid = project["sample"]["id"]
    r = await owner.post(
        "/api/labels",
        {
            "workspace_id": project["ws"]["id"],
            "name": "Moving",
            "color": "#0f0",
            "label_type": "event",
        },
    )
    event = r.json()
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": event["id"],
            "frame_number": 3,
            "annotation_type": "tag",
            "geometry": {"points": []},
        },
    )
    assert r.status_code == 201, r.text
    body = (
        await owner.get(
            f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}&label_id={event['id']}"
        )
    ).json()
    assert body["samples"] == []
    assert body["people"] == []


def test_an_outline_of_fewer_than_three_points_never_trains():
    from types import SimpleNamespace

    from src.models.annotation import AnnotationType
    from src.services.training_service import OUTLINES, OUTLINES_AND_BOXES, _ring

    def poly(pts):
        return SimpleNamespace(annotation_type=AnnotationType.polygon, geometry={"points": pts})

    def ring(a, trains=OUTLINES):
        return _ring(a, trains=trains)

    assert ring(poly([[0, 0], [5, 5]])) is None
    assert ring(poly([[0, 0], [5, 5], [5]])) is None  # a broken point is skipped
    assert ring(poly([[0, 0], [5, 0], [5, 5]])) == [[0.0, 0.0], [5.0, 0.0], [5.0, 5.0]]
    assert ring(SimpleNamespace(annotation_type=AnnotationType.polygon, geometry=None)) is None
    # A box trains only where boxes do (an object detector).
    box = SimpleNamespace(
        annotation_type=AnnotationType.bounding_box, geometry={"points": [[0, 0], [5, 0], [5, 5]]}
    )
    assert ring(box) is None
    assert ring(box, OUTLINES_AND_BOXES) == [[0.0, 0.0], [5.0, 0.0], [5.0, 5.0]]


async def _two_drew_on_frames(project, make_user, add_member, make_label, frames=(0, 5, 10)):
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    for f in frames:
        await _polygon(a1, sid, label, square(f, 0), frame=f, group_id=1)
        await _polygon(a2, sid, label, square(f + 8, 0), frame=f, group_id=1)
    return owner, a1, a2, sid, label


async def test_an_object_keeps_its_key_from_frame_to_frame(
    project, make_user, add_member, make_label
):
    """The held-out clip that scores a model follows one object over frames;
    keyed anew on every frame, no such clip could be found."""
    owner, a1, _a2, _sid, label = await _two_drew_on_frames(
        project, make_user, add_member, make_label
    )
    for params in ({}, {"source": "person", "person_id": a1.id}):
        (s,) = await _examples(owner, project, label, **params)
        keys = {o["key"] for f in s["frames"] for o in f["objects"]}
        assert len(keys) == 1, (params, keys)


async def test_the_list_gets_the_objects_without_their_outlines(
    project, make_user, add_member, make_label
):
    """Without outlines the rule's objects are only matched, not combined: the
    same objects, frame by frame, marked pending, at a fraction of the work."""
    _forget_combined()
    owner, _a1, _a2, sid, label = await _two_drew_on_frames(
        project, make_user, add_member, make_label
    )
    (quick,) = await _examples(owner, project, label, outlines="false")
    (full,) = await _examples(owner, project, label)
    assert quick["pending"] is True
    assert full["pending"] is False
    assert quick["examples"] == full["examples"] == 3
    shape = lambda s: [(f["frame"], [o["key"] for o in f["objects"]]) for f in s["frames"]]  # noqa: E731
    assert shape(quick) == shape(full)
    assert all(o["polygons"] == [] for f in quick["frames"] for o in f["objects"])
    # Once combined (a run, the editor), the list has the outlines at once.
    (listed,) = await _examples(owner, project, label, outlines="false")
    assert listed == full
    # Sources that cost nothing to read come with their outlines either way.
    (every,) = await _examples(owner, project, label, source="all", outlines="false")
    assert every["pending"] is False
    assert every["frames"][0]["objects"][0]["polygons"]
    # A run asks for the samples it was started with.
    r = await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S2"})
    await _polygon(owner, r.json()["id"], label, square(0, 0))
    assert [s["sample_name"] for s in await _examples(owner, project, label)] == ["S1", "S2"]
    only = await _examples(owner, project, label, sample_ids=sid)
    assert [s["sample_name"] for s in only] == ["S1"]
    bad = await owner.get(
        f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}"
        f"&label_id={label['id']}&sample_ids=not-an-id"
    )
    assert bad.status_code == 422


async def test_combined_outlines_are_reused_until_the_work_changes(
    project, make_user, add_member, make_label, monkeypatch
):
    from src.services import training_service

    _forget_combined()
    calls = {"n": 0}
    real = training_service.consensus.plan_shapes

    def counting(*a, **k):
        calls["n"] += 1
        return real(*a, **k)

    monkeypatch.setattr(training_service.consensus, "plan_shapes", counting)
    owner, a1, _a2, sid, label = await _two_drew_on_frames(
        project, make_user, add_member, make_label
    )
    first = await _examples(owner, project, label)
    again = await _examples(owner, project, label)
    assert calls["n"] == 1
    assert first == again
    # Any change to the work is combined afresh.
    await _polygon(a1, sid, label, square(400, 400), frame=10, group_id=2)
    await _examples(owner, project, label)
    assert calls["n"] == 2


async def test_a_tracked_object_has_one_key_in_the_list_and_in_the_run(
    project, make_user, add_member, make_label
):
    """Propagated objects have a track and no group. The list's key and the
    run's are the combining's own (its final track): the same on every frame,
    and the same in both, so the dialog's held-out clip is the run's."""
    import uuid

    _forget_combined()
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    t1, t2 = str(uuid.uuid4()), str(uuid.uuid4())
    for f in (0, 5, 10):
        await _polygon(a1, sid, label, square(f, 0), frame=f, track_id=t1)
        await _polygon(a2, sid, label, square(f + 8, 0), frame=f, track_id=t2)
    (quick,) = await _examples(owner, project, label, outlines="false")
    (full,) = await _examples(owner, project, label)
    assert quick["pending"] is True
    shape = lambda s: [(f["frame"], [o["key"] for o in f["objects"]]) for f in s["frames"]]  # noqa: E731
    assert shape(quick) == shape(full)
    assert len({o["key"] for f in full["frames"] for o in f["objects"]}) == 1


async def _mask(actor, sid, label, pts, frame=0):
    r = await actor.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "mask",
            "geometry": {"points": pts},
        },
    )
    assert r.status_code == 201, r.text


async def test_a_mask_trains_as_an_outline_in_every_layer(
    project, make_user, add_member, make_label
):
    """A mask is stored as its outline, as a polygon is: it trains whoever
    drew it and whichever layer it is in, one annotator's own layer included,
    not only a combining of several."""
    owner, (a1, _a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _mask(a1, sid, label, square(0, 0))
    (s,) = await _examples(owner, project, label)
    assert s["layers"] == 1
    assert s["examples"] == 1
    assert _objects(s)[0]["polygons"] == [square(0, 0)]
    for params in ({"source": "person", "person_id": a1.id}, {"source": "all"}):
        (s,) = await _examples(owner, project, label, **params)
        assert _objects(s)[0]["polygons"] == [square(0, 0)], params
    r = await owner.get(
        f"/api/ai/finetune/examples?workspace_id={project['ws']['id']}&label_id={label['id']}"
    )
    assert [p["shapes"] for p in r.json()["people"]] == [1]
    # The owner's own mask, on a sample nobody is assigned to: their own.
    r = await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S2"})
    await _mask(owner, r.json()["id"], label, square(50, 50))
    got = {x["sample_name"]: x for x in await _examples(owner, project, label)}
    assert (got["S2"]["source"], got["S2"]["examples"]) == ("mine", 1)


async def test_a_run_asking_for_one_sample_still_has_a_samples_share(
    project, make_user, add_member, make_label, monkeypatch
):
    """The run asks for its samples' outlines in batches: a batch of one is
    still part of the workspace (a sample's share of the time, the
    workspace's advice), not the editor's one sample."""
    from src.services import training_service
    from src.services.agreement_math import AgreementTooLarge

    def too_large(*_a, **_k):
        raise AgreementTooLarge("too large")

    monkeypatch.setattr(training_service.consensus, "plan_shapes", too_large)
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    (s,) = await _examples(owner, project, label, sample_ids=sid)
    assert s["note"].startswith(f"{label['name']}: too many outlines to combine.")


async def test_a_final_set_keeps_an_objects_key_from_frame_to_frame(
    project, make_user, add_member, make_label
):
    """A final set numbers its groups per object and frame: an untracked
    object is group 1 on one frame and 2 on the next. Keyed by the
    annotators' groups it was built from, it keeps one key, so a reviewed
    sample can give the held-out clip."""
    owner, _a1, _a2, sid, label = await _two_drew_on_frames(
        project, make_user, add_member, make_label
    )
    await _to_review(owner, sid)
    assert (await owner.post(f"/api/samples/{sid}/final/build", {})).status_code == 200
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["examples"]) == ("final", 3)
    assert len({o["key"] for f in s["frames"] for o in f["objects"]}) == 1


async def test_past_the_time_limit_what_costs_nothing_still_comes(
    project, make_user, add_member, make_label, monkeypatch
):
    """Only combining waits on the time: one annotator's layer, the caller's
    own, and outlines already combined still come once it has run out."""
    _forget_combined()
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    one = (
        await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S2"})
    ).json()
    r = await owner.put(
        f"/api/samples/{one['id']}/assignments", {"annotator_ids": [a1.id], "reviewer_ids": []}
    )
    assert r.status_code == 200, r.text
    await _polygon(a1, one["id"], label, square(0, 0))
    mine = (
        await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S3"})
    ).json()
    await _polygon(owner, mine["id"], label, square(0, 0))
    (combined,) = await _examples(owner, project, label, sample_id=sid)

    monkeypatch.setattr(settings, "training_combine_seconds", -1.0)
    got = {x["sample_name"]: x for x in await _examples(owner, project, label)}
    assert (got["S2"]["source"], got["S2"]["layers"], got["S2"]["examples"]) == (
        "rule",
        1,
        1,
    )
    assert (got["S3"]["source"], got["S3"]["examples"]) == ("mine", 1)
    assert got["S1"]["frames"] == combined["frames"]
    assert got["S1"]["note"] is None
    # Not combined before: the answer reports it.
    _forget_combined()
    got = {x["sample_name"]: x for x in await _examples(owner, project, label)}
    assert got["S1"]["note"].endswith(
        ": not computed in time. Build its final set, or choose other annotations."
    )


async def test_whose_layers_exist_is_the_final_sets_count_for_every_sample_at_once(
    project, make_user, add_member, make_label, db_session
):
    """_raters_by_sample works out, for all samples in one go, what
    final_set_service._rater_ids gives sample by sample, kept to those who
    have drawn there."""
    from sqlalchemy import select
    from sqlalchemy.orm import selectinload

    from src.models.annotation import Annotation
    from src.models.sample import Sample
    from src.services import final_set_service, training_service

    owner, (a1, a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))  # a2 assigned, not started
    await _polygon(rev, sid, label, square(0, 0))  # a reviewer is no rater
    ds = project["ds"]["id"]
    loose = (await owner.post(f"/api/samples?dataset_id={ds}", {"name": "S2"})).json()["id"]
    await _polygon(owner, loose, label, square(0, 0))  # nobody assigned: whoever drew
    # Only a reviewer assigned: whoever drew, the reviewer left out.
    reviewed = (await owner.post(f"/api/samples?dataset_id={ds}", {"name": "S4"})).json()["id"]
    r = await owner.put(
        f"/api/samples/{reviewed}/assignments", {"annotator_ids": [], "reviewer_ids": [rev.id]}
    )
    assert r.status_code == 200, r.text
    await _polygon(owner, reviewed, label, square(0, 0))
    await _polygon(rev, reviewed, label, square(5, 0))
    empty = (await owner.post(f"/api/samples?dataset_id={ds}", {"name": "S3"})).json()["id"]
    r = await owner.put(
        f"/api/samples/{empty}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text

    samples = list(
        (
            await db_session.execute(
                select(Sample)
                .where(Sample.dataset_id == ds)
                .options(selectinload(Sample.assignments))
            )
        ).scalars()
    )
    got = await training_service._raters_by_sample(db_session, samples)
    for smp in samples:
        drew = set(
            (
                await db_session.execute(
                    select(Annotation.created_by_id).where(*final_set_service._work_of(smp.id))
                )
            ).scalars()
        )
        expected = [r for r in await final_set_service._rater_ids(db_session, smp) if r in drew]
        assert got[smp.id] == expected, smp.name
    by_name = {smp.name: got[smp.id] for smp in samples}
    assert [str(u) for u in by_name["S1"]] == [a1.id]
    assert [str(u) for u in by_name["S2"]] == [owner.id]
    assert by_name["S3"] == []
    assert [str(u) for u in by_name["S4"]] == [owner.id]


async def test_a_final_set_built_by_another_rule_is_still_that_set(
    project, make_user, add_member, make_label
):
    """A set keeps the rule it was built by: a rule change alone does not
    make it out of date (only changed work does)."""
    owner, (a1, a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    await _to_review(owner, sid)
    assert (await rev.post(f"/api/samples/{sid}/final/build", {})).status_code == 200
    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": "intersection"})
    assert r.status_code == 200, r.text
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["note"]) == ("final", None)


async def test_past_the_end_counts_the_layers_shapes_and_joins_another_note(
    project, make_user, add_member, make_label, set_dataset_row
):
    owner, (a1, a2), _rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0), frame=10)
    await _polygon(a1, sid, label, square(0, 0), frame=500)
    await _polygon(a2, sid, label, square(400, 400), frame=10)  # nothing in common
    await _polygon(a2, sid, label, square(0, 0), frame=600)
    await _polygon(a2, sid, label, square(0, 0), frame=700)
    # Stored before shapes past the end were refused (an import, say):
    # the video's length is known only now.
    await set_dataset_row(project["ds"]["id"], frame_count=100)
    (s,) = await _examples(owner, project, label)
    assert s["note"] == (
        f"{label['name']}: the majority (2 of 2) keeps no shape. "
        "3 shapes on frames past the end of the video left out."
    )
    (s,) = await _examples(owner, project, label, source="person", person_id=a1.id)
    assert s["note"] == "1 shape on frames past the end of the video left out."


def test_the_combined_outlines_kept_are_bounded_by_their_points(monkeypatch):
    from array import array

    from src.services import training_service as ts

    _forget_combined()
    monkeypatch.setattr(ts, "_COMBINED_MAX_POINTS", 10)

    def entry(points):
        return [(0, "k", array("d", [0.0] * (2 * points)), None)]

    ts._remember(("a",), entry(4))
    ts._remember(("b",), entry(4))
    assert list(ts._COMBINED) == [("a",), ("b",)]
    assert ts._combined_points == 8
    ts._remember(("c",), entry(4))  # over: the oldest goes
    assert list(ts._COMBINED) == [("b",), ("c",)]
    assert ts._combined_points == 8
    ts._remember(("d",), entry(11))  # larger than all of it: not kept
    assert ("d",) not in ts._COMBINED
    assert ts._combined_points == 8
    # Combined twice at once (Train pressed again): counted once.
    ts._remember(("c",), entry(3))
    assert ts._combined_points == 7
    assert len(ts._COMBINED) == 2
    for _ in range(5):
        ts._remember(("c",), entry(3))
    assert ts._combined_points == 7
    assert list(ts._COMBINED) == [("b",), ("c",)]
    _forget_combined()


def _final_row(name, frame, group, sources, track=None, holder="H"):
    from types import SimpleNamespace

    from src.models.annotation import AnnotationType

    return SimpleNamespace(
        id=uuid_of(name),
        frame_number=frame,
        group_id=group,
        track_id=track,
        created_by_id=holder,
        annotation_type=AnnotationType.polygon,
        geometry={"points": square(frame, group)},
        attributes={"final": {"rule": "intersection", "from": [str(x) for x in sources]}}
        if sources is not None
        else {},
        is_final=True,
        adjudicates_id=None,
    )


def _work_row(rid, owner, frame, group):
    from types import SimpleNamespace

    return SimpleNamespace(id=rid, created_by_id=owner, frame_number=frame, group_id=group)


def uuid_of(name):
    import uuid

    return uuid.uuid5(uuid.NAMESPACE_URL, name)


def _final_keys(finals, work):
    import uuid

    from src.services.training_service import OUTLINES, SampleExamples, _final

    out = SampleExamples(uuid.uuid4(), "S", uuid.uuid4(), "D", 30.0, "final")
    _final(out, finals, work, trains=OUTLINES)
    return {f: sorted(objs) for f, objs in out.frames.items()}


def test_a_final_set_keeps_whole_an_object_its_reviewer_added_to():
    """The reviewer in charge of the set adds a missed part to a final object
    (same frame, same group): it has no annotators' work behind it, so the
    object keeps that reviewer's key whole, not split into two masks."""
    a0, b0, a5, b5 = (uuid_of(x) for x in ("a0", "b0", "a5", "b5"))
    work = [
        _work_row(a0, "A", 0, 1),
        _work_row(b0, "B", 0, 1),
        _work_row(a5, "A", 5, 1),
        _work_row(b5, "B", 5, 1),
    ]
    finals = [
        _final_row("f0", 0, 1, [a0, b0]),
        _final_row("f5", 5, 2, [a5, b5]),
        _final_row("f5+", 5, 2, None),  # the reviewer's own piece of it
    ]
    keys = _final_keys(finals, work)
    assert keys[0] == ["g:A:1|B:1"]
    assert len(keys[5]) == 1
    assert keys[5] != keys[0]


def test_a_final_set_keeps_apart_two_objects_built_from_the_same_groups():
    """Two final objects on one frame whose sources have the same groups
    (regrouped since the build) would share a key: each keeps its own."""
    a0, a0b = uuid_of("a0"), uuid_of("a0b")
    work = [_work_row(a0, "A", 0, 1), _work_row(a0b, "A", 0, 1)]
    finals = [_final_row("f1", 0, 1, [a0]), _final_row("f2", 0, 2, [a0b])]
    keys = _final_keys(finals, work)
    assert len(keys[0]) == 2
    assert "g:A:1" not in keys[0]


def test_counting_what_was_left_out_follows_what_each_layer_trains():
    from types import SimpleNamespace

    from src.models.annotation import AnnotationType
    from src.services.training_service import OUTLINES, _in_layer

    def row(rid, kind=AnnotationType.polygon, owner="A", adj=None):
        return SimpleNamespace(
            id=rid, annotation_type=kind, created_by_id=owner, is_final=False, adjudicates_id=adj
        )

    ctx = {
        "user_id": "A",
        "person_id": None,
        "raters": ["A"],
        "taken_out": {"x"},
        "trains": OUTLINES,
    }
    # Every layer: a rejected or corrected shape trains nowhere anyway.
    assert not _in_layer(row("x"), "all", **ctx)
    assert _in_layer(row("y"), "all", **ctx)
    assert _in_layer(row("c", adj="x"), "all", **ctx)
    # One annotator's layer is taken as drawn: a box never trains there...
    assert not _in_layer(row("b", AnnotationType.bounding_box), "rule", **ctx)
    # ...but feeds the combining of two.
    two = ctx | {"raters": ["A", "B"]}
    assert _in_layer(row("b", AnnotationType.bounding_box), "rule", **two)


async def test_past_the_end_on_a_sample_annotated_blind_counts_only_your_own(
    project, make_user, add_member, make_label, set_dataset_row
):
    owner = project["owner"]
    sid = project["sample"]["id"]
    ann = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], ann, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [ann.id, owner.id], "reviewer_ids": []},
    )
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    await _polygon(owner, sid, label, square(0, 0), frame=10)
    await _polygon(owner, sid, label, square(0, 0), frame=500)
    for f in (600, 700, 800):
        await _polygon(ann, sid, label, square(0, 0), frame=f)
    # Stored before shapes past the end were refused (an import, say):
    # the video's length is known only now.
    await set_dataset_row(project["ds"]["id"], frame_count=100)
    (s,) = await _examples(owner, project, label, sample_id=sid)
    assert s["note"] == (
        "You annotate this sample, so only your own shapes are used. "
        "1 shape on frames past the end of the video left out."
    )


async def test_with_many_reviewed_samples_the_up_to_date_check_gives_way(
    project, make_user, add_member, make_label, monkeypatch
):
    """Whether each final set is up to date is looked up sample by sample:
    past its share of the time it stops, and the answer reports that."""
    owner, (a1, a2), rev, sid, label = await _team(project, make_user, add_member, make_label)
    await _polygon(a1, sid, label, square(0, 0))
    await _polygon(a2, sid, label, square(10, 0))
    await _to_review(owner, sid)
    assert (await rev.post(f"/api/samples/{sid}/final/build", {})).status_code == 200
    monkeypatch.setattr(settings, "training_final_check_seconds", -1.0)
    (s,) = await _examples(owner, project, label)
    assert (s["source"], s["examples"]) == ("final", 1)
    assert s["note"] == "Not checked in time whether its final set is up to date."


async def test_drawn_boxes_train_a_detector_and_not_sam2(
    project, make_user, add_member, make_label
):
    """A detector learns the box around an object: a drawn box is what it
    learns best from. SAM2 learns outlines, which a box is not."""
    owner, people, _rev, sid, label = await _team(project, make_user, add_member, make_label, 1)
    await _polygon(people[0], sid, label, square(10, 10), frame=0, annotation_type="bounding_box")
    await _polygon(people[0], sid, label, square(300, 300), frame=1)
    sam2 = await _examples(owner, project, label, source="all")
    assert [f["frame"] for f in sam2[0]["frames"]] == [1]
    detector = await _examples(owner, project, label, source="all", boxes="true")
    assert [f["frame"] for f in detector[0]["frames"]] == [0, 1]
    (box,) = _objects(detector[0], 0)
    assert box["polygons"] == [square(10, 10)]
    # Two annotators' boxes intersect into one, as a final set's would.
    two = await make_user("Ann 2")
    await add_member(owner, project["org"]["slug"], two, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [people[0].id, two.id]}
    )
    assert r.status_code == 200, r.text
    await _polygon(two, sid, label, square(20, 20), frame=0, annotation_type="bounding_box")
    # The list of samples (objects matched, not combined yet) agrees with
    # what training then gets, boxes alone included for a detector.
    listed = await _examples(owner, project, label, boxes="true", outlines="false")
    assert any(f["frame"] == 0 for f in listed[0]["frames"])
    listed = await _examples(owner, project, label, outlines="false")
    assert all(f["frame"] != 0 for smp in listed for f in smp["frames"])
    both = await _examples(owner, project, label, boxes="true")
    (frame0,) = [f for f in both[0]["frames"] if f["frame"] == 0]
    assert len(frame0["objects"]) == 1
    # Without boxes, the combining of two boxes gives SAM2 nothing there.
    outlines_only = await _examples(owner, project, label)
    assert all(f["frame"] != 0 for smp in outlines_only for f in smp["frames"])
