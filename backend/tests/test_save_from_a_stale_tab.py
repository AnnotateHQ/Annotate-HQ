"""A save from a stale tab does not delete work it never saw.

The editor sends the ids it knows to be on the server, and only those can be
deleted. If a save made the caller's annotations equal to the list it sent,
deleting every one of theirs it did not name, then with the same sample open
in two tabs (or on two devices) the tab that loaded first would delete
everything the other one had saved since, together with the reviewer's
verdicts on it.
"""

import uuid

import pytest_asyncio
from sqlalchemy import select

from src.models.annotation import Annotation
from tests.helpers import point_annotation


@pytest_asyncio.fixture
async def scene(project, make_label):
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    first = await owner.put(
        f"/api/annotations/save/{sid}", {"annotations": [point_annotation(sid, label["id"], 0)]}
    )
    assert first.status_code == 200, first.text
    return {"owner": owner, "sid": sid, "label": label["id"], "a": first.json()[0]["id"]}


async def _ids_on_server(db_session, sid):
    rows = await db_session.execute(select(Annotation.id).where(Annotation.sample_id == sid))
    return {str(i) for i in rows.scalars()}


async def test_the_older_tab_does_not_delete_what_the_newer_tab_saved(scene, db_session):
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    # Both tabs loaded {a}. Tab 2 adds X and saves.
    tab2 = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [point_annotation(sid, label, 0, id=a), point_annotation(sid, label, 7)],
            "known_ids": [a],
        },
    )
    assert tab2.status_code == 200, tab2.text
    x = next(r["id"] for r in tab2.json() if r["id"] != a)

    # Tab 1 still shows {a} only and saves an edit to it.
    tab1 = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [point_annotation(sid, label, 3, id=a)], "known_ids": [a]},
    )
    assert tab1.status_code == 200, tab1.text
    assert await _ids_on_server(db_session, sid) == {a, x}


async def test_an_annotation_the_editor_knew_and_dropped_is_deleted(scene, db_session):
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    both = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [point_annotation(sid, label, 0, id=a), point_annotation(sid, label, 5)],
            "known_ids": [a],
        },
    )
    b = next(r["id"] for r in both.json() if r["id"] != a)
    # The editor knew a and b, and the person deleted b.
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [point_annotation(sid, label, 0, id=a)], "known_ids": [a, b]},
    )
    assert r.status_code == 200, r.text
    assert await _ids_on_server(db_session, sid) == {a}


async def test_a_bare_list_is_refused(scene, db_session):
    """A save names what it knew to be on the server; a bare list is not a
    save request."""
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    r = await owner.put(f"/api/annotations/save/{sid}", [point_annotation(sid, label, 9)])
    assert r.status_code == 422, r.text
    assert await _ids_on_server(db_session, sid) == {a}


async def test_known_ids_cannot_reach_someone_elses_work(scene, db_session, make_user, project):
    """Naming another person's annotation as known does nothing to it: a save
    only ever touches the caller's own rows."""
    owner, sid, a = scene["owner"], scene["sid"], scene["a"]
    other = await make_user("Other")
    await owner.post(
        f"/api/organizations/{project['org']['slug']}/members",
        {"email": other.email, "role": "annotator"},
    )
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [other.id], "reviewer_ids": []}
    )
    r = await other.put(f"/api/annotations/save/{sid}", {"annotations": [], "known_ids": [a]})
    assert r.status_code == 200, r.text
    assert a in await _ids_on_server(db_session, sid)


# ── A save whose reply was lost, repeated ──


async def test_repeating_a_save_whose_reply_was_lost_adds_nothing(scene, db_session):
    """The first save went through but its reply never arrived, so the editor
    still has its own ids for the new annotations and does not know them as
    saved. Repeating the save must not insert them a second time."""
    import uuid

    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    new_id = str(uuid.uuid4())  # what the editor minted for a new shape
    body = {
        "annotations": [
            point_annotation(sid, label, 0, id=a),
            point_annotation(sid, label, 4, id=new_id),
        ],
        "known_ids": [a],
    }
    first = await owner.put(f"/api/annotations/save/{sid}", body)
    assert first.status_code == 200, first.text
    again = await owner.put(f"/api/annotations/save/{sid}", body)  # the retry
    assert again.status_code == 200, again.text
    assert await _ids_on_server(db_session, sid) == {a, new_id}


async def test_an_id_someone_else_owns_is_never_taken(scene, db_session, make_user, project):
    """Naming another person's annotation id makes a new row under a fresh id;
    their row is untouched."""
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    other = await make_user("Other")
    await owner.post(
        f"/api/organizations/{project['org']['slug']}/members",
        {"email": other.email, "role": "annotator"},
    )
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [other.id], "reviewer_ids": []}
    )
    r = await other.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [point_annotation(sid, label, 8, id=a)], "known_ids": []},
    )
    assert r.status_code == 200, r.text
    assert r.json()[0]["id"] != a
    assert a in await _ids_on_server(db_session, sid)


async def _base(owner, sid):
    """What a tab has after loading: each row's id and version."""
    r = await owner.get("/api/annotations", params={"sample_id": sid})
    return {a["id"]: a["updated_at"] for a in r.json()}


async def test_an_older_tab_cannot_put_back_an_edit_made_since(scene):
    """known_ids stops a stale tab from deleting what it never saw. The row
    versions also stop it from saving over what it did see, which would revert
    the newer tab's edit."""
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    seen = await _base(owner, sid)
    # Tab 2 moves `a` and saves.
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [point_annotation(sid, label, 5, id=a, base_updated_at=seen[a])],
            "known_ids": [a],
        },
    )
    assert r.status_code == 200, r.text
    # Tab 1, loaded before that, saves its own version of `a`.
    stale = {
        "annotations": [point_annotation(sid, label, 1, id=a, base_updated_at=seen[a])],
        "known_ids": [a],
    }
    r = await owner.put(f"/api/annotations/save/{sid}", stale)
    assert r.status_code == 409, r.text
    assert r.json()["detail"]["code"] == "stale_save"
    assert r.json()["code"] == "stale_save"
    assert r.json()["detail"]["changed"] == 1
    rows = (await owner.get("/api/annotations", params={"sample_id": sid})).json()
    assert [x["frame_number"] for x in rows] == [5]
    # The person can still choose to keep theirs.
    r = await owner.put(f"/api/annotations/save/{sid}", {**stale, "force": True})
    assert r.status_code == 200, r.text
    assert r.json()[0]["frame_number"] == 1


async def test_an_older_tab_cannot_bring_back_what_was_deleted_since(scene):
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    seen = await _base(owner, sid)
    r = await owner.put(f"/api/annotations/save/{sid}", {"annotations": [], "known_ids": [a]})
    assert r.status_code == 200, r.text
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [point_annotation(sid, label, 0, id=a, base_updated_at=seen[a])],
            "known_ids": [a],
        },
    )
    assert r.status_code == 409, r.text
    assert r.json()["detail"]["deleted"] == 1
    assert (await owner.get("/api/annotations", params={"sample_id": sid})).json() == []


async def test_one_tab_saving_twice_is_not_stale(scene):
    """The version a save returns is the one the next save sends."""
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    seen = await _base(owner, sid)
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [point_annotation(sid, label, 2, id=a, base_updated_at=seen[a])],
            "known_ids": [a],
        },
    )
    assert r.status_code == 200, r.text
    again = r.json()[0]["updated_at"]
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [point_annotation(sid, label, 3, id=a, base_updated_at=again)],
            "known_ids": [a],
        },
    )
    assert r.status_code == 200, r.text


async def test_a_save_repeated_after_its_reply_was_lost_is_not_stale(scene):
    """The first save went through but its reply never arrived, so the editor
    still has the old version. The same save again is no conflict, since the
    row already matches it."""
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    seen = await _base(owner, sid)
    body = {
        "annotations": [point_annotation(sid, label, 7, id=a, base_updated_at=seen[a])],
        "known_ids": [a],
    }
    assert (await owner.put(f"/api/annotations/save/{sid}", body)).status_code == 200
    r = await owner.put(f"/api/annotations/save/{sid}", body)
    assert r.status_code == 200, r.text
    assert r.json()[0]["frame_number"] == 7


async def test_an_older_tab_cannot_delete_what_was_edited_since(scene):
    """A deletion is a change too: the older tab removing a row another tab
    edited since would throw that edit away unseen."""
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    seen = await _base(owner, sid)
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [point_annotation(sid, label, 4, id=a, base_updated_at=seen[a])],
            "known_ids": [a],
        },
    )
    assert r.status_code == 200, r.text
    stale = {"annotations": [], "known_ids": [a], "known_versions": {a: seen[a]}}
    r = await owner.put(f"/api/annotations/save/{sid}", stale)
    assert r.status_code == 409, r.text
    assert r.json()["detail"]["changed"] == 1
    assert len((await owner.get("/api/annotations", params={"sample_id": sid})).json()) == 1
    # Deleting the version it did see goes through.
    fresh = await _base(owner, sid)
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [], "known_ids": [a], "known_versions": {a: fresh[a]}},
    )
    assert r.status_code == 200, r.text


async def test_a_version_without_a_time_zone_is_refused(scene):
    """A naive time cannot be compared with the stored (aware) one, so it is refused."""
    owner, sid, label, a = scene["owner"], scene["sid"], scene["label"], scene["a"]
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [
                point_annotation(sid, label, 0, id=a, base_updated_at="2026-01-01T00:00:00")
            ],
            "known_ids": [a],
        },
    )
    assert r.status_code == 422, r.text


# ── Tags saved from two tabs ──


async def test_the_same_frame_tagged_in_two_tabs_is_stored_once(project, make_label):
    """If each tab saved its own new tag (neither knows the other's), the frame
    would have the tag twice, and pressing the key again would take only one
    away."""
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"], name="Wave")

    def tag(frame: int, tag_id: str) -> dict:
        return {
            "id": tag_id,
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "tag",
            "geometry": {"points": []},
        }

    first, second = str(uuid.uuid4()), str(uuid.uuid4())
    r = await owner.put(
        f"/api/annotations/save/{sid}", {"annotations": [tag(846, first)], "known_ids": []}
    )
    assert r.status_code == 200, r.text
    # The other tab, which never saw the first one, tags the same frame and
    # another one.
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [tag(846, second), tag(847, str(uuid.uuid4()))], "known_ids": []},
    )
    assert r.status_code == 200, r.text
    # Answered with the stored tag in place of its twin, in the same order.
    assert r.json()[0]["id"] == first
    rows = (await owner.get(f"/api/annotations?sample_id={sid}")).json()
    assert sorted(a["frame_number"] for a in rows) == [846, 847]


async def test_tags_from_two_tabs_merge_whatever_their_group_numbers(project, make_label):
    """Each tab numbers groups and instances on its own, so the same frame
    tagged in two tabs differs only by those; it is still stored once."""
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"], name="Wave")

    def tag(frame: int, group: int | None) -> dict:
        return {
            "id": str(uuid.uuid4()),
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "tag",
            "geometry": {"points": []},
            "group_id": group,
            "instance_id": group,
        }

    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [tag(10, 1), tag(20, 2)], "known_ids": []},
    )
    assert r.status_code == 200, r.text
    r = await owner.put(
        f"/api/annotations/save/{sid}", {"annotations": [tag(20, 1)], "known_ids": []}
    )
    assert r.status_code == 200, r.text
    rows = (await owner.get(f"/api/annotations?sample_id={sid}")).json()
    assert sorted(a["frame_number"] for a in rows) == [10, 20]
