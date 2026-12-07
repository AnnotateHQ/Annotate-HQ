"""Sample assignment + status-transition workflow (multi-rater, role-gated)."""

import asyncio
import uuid
from datetime import datetime

import pytest_asyncio
from sqlalchemy import select

from src.models.status_log import SampleStatusLog
from tests.helpers import PASSWORD, finish_annotating


@pytest_asyncio.fixture
async def team(project, make_user, add_member):
    """Owner + two annotators + a reviewer, all org members."""
    a1 = await make_user("Ann1")
    a2 = await make_user("Ann2")
    rev = await make_user("Rev")
    for u in (a1, a2, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    return {**project, "a1": a1, "a2": a2, "rev": rev}


async def test_fresh_sample_has_no_assignments(project):
    r = await project["owner"].get(f"/api/samples/{project['sample']['id']}")
    assert r.json()["assignments"] == []


async def test_set_multiple_annotators_and_reviewer(team):
    sid = team["sample"]["id"]
    r = await team["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [team["a1"].id, team["a2"].id], "reviewer_ids": [team["rev"].id]},
    )
    assert r.status_code == 200
    asg = r.json()["assignments"]
    annotators = {a["user_id"] for a in asg if a["role"] == "annotator"}
    reviewers = {a["user_id"] for a in asg if a["role"] == "reviewer"}
    assert annotators == {team["a1"].id, team["a2"].id}
    assert reviewers == {team["rev"].id}


async def test_assignment_overlap_rejected(team):
    sid = team["sample"]["id"]
    r = await team["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [team["a1"].id], "reviewer_ids": [team["a1"].id]},
    )
    assert r.status_code == 422  # a user cannot be annotator and reviewer of the same sample


async def test_assignment_non_member_rejected(team, make_user):
    outsider = await make_user("Outsider")
    sid = team["sample"]["id"]
    r = await team["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [outsider.id], "reviewer_ids": []},
    )
    assert r.status_code == 400


@pytest_asyncio.fixture
async def assigned(team):
    """a1 = annotator, rev = reviewer on the sample."""
    sid = team["sample"]["id"]
    r = await team["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [team["a1"].id], "reviewer_ids": [team["rev"].id]},
    )
    assert r.status_code == 200
    return team


async def test_annotator_status_pipeline(assigned):
    sid = assigned["sample"]["id"]
    a1 = assigned["a1"]
    assert (
        await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    ).status_code == 200
    assert (await a1.put(f"/api/samples/{sid}/status", {"status": "completed"})).status_code == 200


async def test_annotator_cannot_approve(assigned):
    sid = assigned["sample"]["id"]
    a1 = assigned["a1"]
    await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    await a1.put(f"/api/samples/{sid}/status", {"status": "completed"})
    # Only a reviewer/manager may move completed -> review -> approved
    assert (await a1.put(f"/api/samples/{sid}/status", {"status": "review"})).status_code == 403


async def test_reviewer_review_and_approve(assigned):
    sid = assigned["sample"]["id"]
    a1, rev = assigned["a1"], assigned["rev"]
    await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    await a1.put(f"/api/samples/{sid}/status", {"status": "completed"})
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "review"})).status_code == 200
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})).status_code == 200


async def test_reviewer_can_send_back_to_annotator(assigned):
    sid = assigned["sample"]["id"]
    a1, rev = assigned["a1"], assigned["rev"]
    await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    await a1.put(f"/api/samples/{sid}/status", {"status": "completed"})
    await rev.put(f"/api/samples/{sid}/status", {"status": "review"})
    assert (
        await rev.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    ).status_code == 200


async def test_invalid_state_machine_transition_rejected_for_manager(project):
    # Managers bypass the role gate but the state machine still applies.
    sid = project["sample"]["id"]
    r = await project["owner"].put(f"/api/samples/{sid}/status", {"status": "approved"})
    assert r.status_code == 400  # pending -> approved is not a valid transition


async def test_time_tracking_accumulates(project):
    sid = project["sample"]["id"]
    await project["owner"].put(
        f"/api/samples/{sid}/time", {"time_spent_seconds": 30, "last_frame": 5}
    )
    await project["owner"].put(
        f"/api/samples/{sid}/time", {"time_spent_seconds": 15, "last_frame": 9}
    )
    r = await project["owner"].get(f"/api/samples/{sid}")
    assert r.json()["time_spent_seconds"] == 45
    assert r.json()["last_frame"] == 9


async def test_time_tracking_clamps_absurd_values(project):
    sid = project["sample"]["id"]
    # schema caps a single tick at 3600s
    r = await project["owner"].put(f"/api/samples/{sid}/time", {"time_spent_seconds": 99999})
    assert r.status_code == 422


async def test_unassigned_member_cannot_change_status(team):
    sid = team["sample"]["id"]
    r = await team["a2"].put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 403


async def test_nonsense_transition_rejected(assigned):
    # pending -> approved skips the whole workflow; nobody may do it, owner included.
    r = await assigned["owner"].put(
        f"/api/samples/{assigned['sample']['id']}/status", {"status": "approved"}
    )
    assert r.status_code in (400, 403, 422)


async def test_status_durations_aggregate(project):
    """Per-status average hours for a dataset, computed on the server from each
    sample's transition walk, so the raw transition logs are not sent out."""
    owner = project["owner"]
    ds_id = project["ds"]["id"]
    sid = project["sample"]["id"]

    r = await owner.get(f"/api/samples/status-durations?dataset_id={ds_id}")
    assert r.status_code == 200
    body = r.json()
    assert body["sample_count"] >= 1
    # A sample with no transitions accrues into its current status.
    assert "pending" in body["avg_hours"]

    # Owner is a manager: any transition is allowed.
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200
    body = (await owner.get(f"/api/samples/status-durations?dataset_id={ds_id}")).json()
    # After the transition, time accrues into in_progress as well.
    assert "in_progress" in body["avg_hours"]
    assert all(v >= 0 for v in body["avg_hours"].values())


async def test_status_durations_requires_membership(project, make_user):
    outsider = await make_user()
    ds_id = project["ds"]["id"]
    r = await outsider.get(f"/api/samples/status-durations?dataset_id={ds_id}")
    assert r.status_code in (403, 404)


async def test_status_durations_count_only_the_samples_the_caller_can_list(
    project, make_user, add_member
):
    """An annotator's sample list shows only the samples they work on; the
    status durations of the dataset (alone, and in the statistics) count the
    same ones, so they do not give the size or progress of the rest."""
    owner, ds, sid = project["owner"], project["ds"]["id"], project["sample"]["id"]
    for i in range(3):
        r = await owner.post(f"/api/samples?dataset_id={ds}", {"name": f"Other {i}"})
        assert r.status_code == 201, r.text
    ann = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], ann, "annotator")
    r = await owner.put(f"/api/samples/{sid}/assignments", {"annotator_ids": [ann.id]})
    assert r.status_code == 200, r.text

    listed = (await ann.get(f"/api/samples?dataset_id={ds}")).json()
    mine = (await ann.get(f"/api/samples/status-durations?dataset_id={ds}")).json()
    every = (await owner.get(f"/api/samples/status-durations?dataset_id={ds}")).json()
    stats = (
        await ann.get(
            f"/api/samples/statistics?organization_id={project['org']['id']}"
            f"&workspace_id={project['ws']['id']}"
        )
    ).json()
    assert len(listed) == 1
    assert mine["sample_count"] == 1
    assert every["sample_count"] == 4
    assert stats["status_durations"][ds]["sample_count"] == 1


# ── Who has finished, the roster under review, and status refusals ──


async def _team(project, make_user, add_member, n: int = 2):
    """``n`` annotators and a reviewer on the project's sample, started."""
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    annotators = [await make_user(f"A{i + 1}") for i in range(n)]
    rev = await make_user("R")
    for p in (*annotators, rev):
        await add_member(owner, slug, p, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a.id for a in annotators], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    r = await annotators[0].put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200, r.text
    return owner, annotators, rev, sid


def _done(sample: dict) -> set[str]:
    return {
        a["user_id"]
        for a in sample["assignments"]
        if a["role"] == "annotator" and a["completed_at"]
    }


def _annotators(sample: dict) -> set[str]:
    return {a["user_id"] for a in sample["assignments"] if a["role"] == "annotator"}


async def _status(actor, sid: str, status: str):
    return await actor.put(f"/api/samples/{sid}/status", {"status": status})


async def _complete_all(sid: str, annotators) -> dict:
    for who in annotators:
        r = await _status(who, sid, "completed")
        assert r.status_code == 200, r.text
    assert r.json()["status"] == "completed"
    return r.json()


async def _two_annotators_started(project, make_user, add_member):
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1, a2 = await make_user("A1"), await make_user("A2")
    for who in (a1, a2):
        await add_member(owner, slug, who, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id, a2.id], "reviewer_ids": []}
    )
    assert r.status_code == 200, r.text
    assert (
        await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    ).status_code == 200
    return owner, a1, a2, sid


async def _remove(owner, slug: str, user_id: str) -> None:
    detail = (await owner.get(f"/api/organizations/{slug}")).json()
    row = next(m for m in detail["members"] if m["user_id"] == user_id)
    r = await owner.delete(f"/api/organizations/{slug}/members/{row['id']}")
    assert r.status_code == 204, r.text


async def test_asking_for_the_status_a_sample_has_is_a_success(project, make_user, add_member):
    """A colleague clicked Start Working first, so the second click asks for
    the status the sample already has. That is a success, not a 403 "your role
    does not permit changing from in_progress to in_progress"."""
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1, a2, rev = await make_user("A1"), await make_user("A2"), await make_user("R")
    for p in (a1, a2, rev):
        await add_member(owner, slug, p, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    r = await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200
    r = await a2.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200, r.text
    # A move the state machine never allows is a 400, whoever asks.
    r = await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})
    assert r.status_code == 400, r.text
    # A move it allows but the role does not is still a 403.
    for who in (a1, a2):
        r = await who.put(f"/api/samples/{sid}/status", {"status": "completed"})
        assert r.status_code == 200
    r = await a1.put(f"/api/samples/{sid}/status", {"status": "review"})
    assert r.status_code == 403, r.text


async def test_a_manager_annotating_a_sample_cannot_approve_it(project, make_user, add_member):
    """Working blind there, they would approve a final set they cannot see."""
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1, rev, mgr = await make_user("A1"), await make_user("R"), await make_user("Mgr")
    for p in (a1, rev):
        await add_member(owner, slug, p, "annotator")
    await add_member(owner, slug, mgr, "manager")
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, mgr.id], "reviewer_ids": [rev.id]},
    )
    await finish_annotating(sid)
    for status in ("in_progress", "completed", "review"):
        assert (
            await owner.put(f"/api/samples/{sid}/status", {"status": status})
        ).status_code == 200
    assert (await mgr.put(f"/api/samples/{sid}/status", {"status": "approved"})).status_code == 403
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})).status_code == 200


async def test_reopening_a_completed_sample_clears_every_annotators_done(
    project, make_user, add_member
):
    """Re-open for Editing clears every annotator's "done". Keeping "2 of 2
    done" would tell its annotators they are waiting for nobody, and a manager
    could complete it again with nobody having looked at it."""
    owner, (a1, a2), _rev, sid = await _team(project, make_user, add_member)
    await _complete_all(sid, (a1, a2))
    r = await _status(owner, sid, "in_progress")
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "in_progress"
    assert _done(r.json()) == set()
    r = await _status(owner, sid, "completed")
    assert r.status_code == 400
    assert "Waiting for 2" in r.json()["detail"]


async def test_back_to_pending_clears_every_annotators_done(project, make_user, add_member):
    owner, (a1, _a2), _rev, sid = await _team(project, make_user, add_member)
    assert _done((await _status(a1, sid, "completed")).json()) == {a1.id}
    r = await _status(owner, sid, "pending")
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "pending"
    assert _done(r.json()) == set()


async def test_taking_ones_own_done_back_clears_only_theirs(project, make_user, add_member):
    _owner, (a1, a2), _rev, sid = await _team(project, make_user, add_member)
    await _complete_all(sid, (a1, a2))
    r = await _status(a1, sid, "in_progress")
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "in_progress"
    assert _done(r.json()) == {a2.id}


async def test_mark_complete_pressed_again_is_a_success(project, make_user, add_member):
    """Pressing it again (from a second tab, say) succeeds, rather than
    answering 400 with advice to unassign an annotator."""
    _owner, (a1, _a2), _rev, sid = await _team(project, make_user, add_member)
    for _ in range(2):
        r = await _status(a1, sid, "completed")
        assert r.status_code == 200, r.text
        assert r.json()["status"] == "in_progress"
        assert _done(r.json()) == {a1.id}


async def test_annotators_stay_as_they_are_under_review_and_once_approved(
    project, make_user, add_member
):
    """One added during the review would be locked out and the sample approved
    without them, and on an approved sample any change would make its final
    set read as out of date. Reviewers can still be changed."""
    owner, (a1, a2), rev, sid = await _team(project, make_user, add_member)
    a3, rev2 = await make_user("A3"), await make_user("R2")
    for p in (a3, rev2):
        await add_member(owner, project["org"]["slug"], p, "annotator")
    await _complete_all(sid, (a1, a2))
    assert (await _status(rev, sid, "review")).status_code == 200

    url = f"/api/samples/{sid}/assignments"
    r = await owner.put(url, {"annotator_ids": [a1.id, a2.id, a3.id], "reviewer_ids": [rev.id]})
    assert r.status_code == 409
    assert r.json() == {
        "detail": (
            "This sample is under review. Send it back for changes before changing its annotators."
        ),
        "code": "sample_in_review",
    }
    # The same annotators (in another order) with a new reviewer, and the
    # reviewers alone, go through.
    r = await owner.put(url, {"annotator_ids": [a2.id, a1.id], "reviewer_ids": [rev.id, rev2.id]})
    assert r.status_code == 200, r.text
    r = await owner.put(url, {"reviewer_ids": [rev.id]})
    assert r.status_code == 200, r.text
    assert _annotators(r.json()) == {a1.id, a2.id}
    assert r.json()["status"] == "review"

    assert (await _status(rev, sid, "approved")).status_code == 200
    for annotators in ([a1.id], [a1.id, a2.id, a3.id]):
        r = await owner.put(url, {"annotator_ids": annotators, "reviewer_ids": [rev.id]})
        assert r.status_code == 409
        assert r.json() == {
            "detail": (
                "This sample is approved. Re-open its review and send it back before changing "
                "its annotators."
            ),
            "code": "sample_approved",
        }
    sample = (await owner.get(f"/api/samples/{sid}")).json()
    assert _annotators(sample) == {a1.id, a2.id}
    assert sample["status"] == "approved"


async def test_a_stale_page_cannot_unassign_a_colleagues_annotator(project, make_user, add_member):
    """Olga adds Kai; Ann One marks her part complete; Mia, whose table was
    loaded before, picks a reviewer and her page sends the whole roster it
    knew. That roster must not unassign Kai and complete the sample without him."""
    olga, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    ann, kai, rita, mia = [await make_user(n) for n in ("Ann One", "Kai", "Rita", "Mia")]
    for p in (ann, kai, rita):
        await add_member(olga, slug, p, "annotator")
    await add_member(olga, slug, mia, "manager")
    url = f"/api/samples/{sid}/assignments"
    assert (await olga.put(url, {"annotator_ids": [ann.id]})).status_code == 200
    seen = {"annotator_ids": [ann.id], "reviewer_ids": []}

    r = await olga.put(url, {"annotator_ids": [ann.id, kai.id], "based_on": seen})
    assert r.status_code == 200, r.text
    assert (await _status(ann, sid, "in_progress")).status_code == 200
    assert (await _status(ann, sid, "completed")).json()["status"] == "in_progress"

    r = await mia.put(url, {"annotator_ids": [ann.id], "reviewer_ids": [rita.id], "based_on": seen})
    assert r.status_code == 409
    assert r.json()["detail"] == (
        "Someone changed this sample's assignments since your page loaded them. "
        "Reload to see them, then try again."
    )
    sample = (await olga.get(f"/api/samples/{sid}")).json()
    assert _annotators(sample) == {ann.id, kai.id}
    assert sample["status"] == "in_progress"

    # Picking the reviewer from an up-to-date page, sending the reviewers
    # alone, keeps the annotators.
    fresh = {"annotator_ids": [kai.id, ann.id], "reviewer_ids": []}
    r = await mia.put(url, {"reviewer_ids": [rita.id], "based_on": fresh})
    assert r.status_code == 200, r.text
    assert _annotators(r.json()) == {ann.id, kai.id}
    assert r.json()["status"] == "in_progress"
    assert r.json()["reviewer_id"] == rita.id

    # Neither list: nothing to do.
    assert (await mia.put(url, {"based_on": fresh})).status_code == 422


async def test_two_annotators_added_at_once_from_one_roster_are_not_both_kept_silently(
    project, make_user, add_member
):
    """Two managers add one person each from the same page; the second write
    must not silently drop the first one's person."""
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1, a2, a3, mgr = [await make_user(n) for n in ("A1", "A2", "A3", "Mgr")]
    for p in (a1, a2, a3):
        await add_member(owner, slug, p, "annotator")
    await add_member(owner, slug, mgr, "manager")
    url = f"/api/samples/{sid}/assignments"
    assert (await owner.put(url, {"annotator_ids": [a1.id]})).status_code == 200
    seen = {"annotator_ids": [a1.id], "reviewer_ids": []}
    r1, r2 = await asyncio.gather(
        owner.put(url, {"annotator_ids": [a1.id, a2.id], "based_on": seen}),
        mgr.put(url, {"annotator_ids": [a1.id, a3.id], "based_on": seen}),
    )
    assert sorted([r1.status_code, r2.status_code]) == [200, 409], (r1.text, r2.text)
    winner = r1 if r1.status_code == 200 else r2
    sample = (await owner.get(f"/api/samples/{sid}")).json()
    assert _annotators(sample) == _annotators(winner.json())


async def test_removing_the_last_unfinished_annotator_from_the_org_completes_the_sample(
    project, make_user, add_member, db_session
):
    """Otherwise it would stay In Progress with everyone remaining done, and
    the reviewer's Start Review would be refused."""
    owner, (a1, a2), rev, sid = await _team(project, make_user, add_member)
    await _status(a1, sid, "completed")
    slug = project["org"]["slug"]
    detail = (await owner.get(f"/api/organizations/{slug}")).json()
    row = next(m for m in detail["members"] if m["user_id"] == a2.id)
    assert (await owner.delete(f"/api/organizations/{slug}/members/{row['id']}")).status_code == 204

    sample = (await owner.get(f"/api/samples/{sid}")).json()
    assert sample["status"] == "completed"
    assert _annotators(sample) == {a1.id}
    log = (
        await db_session.execute(
            select(SampleStatusLog).where(
                SampleStatusLog.sample_id == uuid.UUID(sid),
                SampleStatusLog.to_status == "completed",
            )
        )
    ).scalar_one()
    assert (log.from_status, str(log.user_id)) == ("in_progress", owner.id)
    assert (await _status(rev, sid, "review")).status_code == 200


async def test_deleting_the_last_unfinished_annotators_account_completes_the_sample(
    project, make_user, add_member, superuser
):
    _owner, (a1, a2), rev, sid = await _team(project, make_user, add_member)
    await _status(a1, sid, "completed")
    r = await superuser.delete(f"/api/admin/users/{a2.id}", {"admin_password": PASSWORD})
    assert r.status_code == 204, r.text
    sample = (await rev.get(f"/api/samples/{sid}")).json()
    assert sample["status"] == "completed"
    assert _annotators(sample) == {a1.id}


async def test_the_frames_of_a_sample_under_review_or_approved_stay_as_they_are(
    project, make_user, add_member, set_dataset_row
):
    """Moving an approved sample's range would leave shapes outside it, while
    it stayed approved and its final set read as up to date."""
    await set_dataset_row(project["ds"]["id"], frame_count=90)
    owner, (a1, a2), rev, sid = await _team(project, make_user, add_member)
    await _complete_all(sid, (a1, a2))
    assert (await _status(rev, sid, "review")).status_code == 200
    r = await owner.patch(f"/api/samples/{sid}", {"end_frame": 50})
    assert r.status_code == 409
    assert r.json()["detail"].startswith("This sample is under review, so its frames are fixed.")
    # A rename, or the range it already has, goes through.
    r = await owner.patch(f"/api/samples/{sid}", {"name": "Renamed", "start_frame": 0})
    assert r.status_code == 200, r.text
    assert (await _status(rev, sid, "approved")).status_code == 200
    r = await owner.patch(f"/api/samples/{sid}", {"start_frame": 5})
    assert r.status_code == 409
    assert r.json()["detail"].startswith("This sample is approved, so its frames are fixed.")
    sample = (await owner.get(f"/api/samples/{sid}")).json()
    assert (sample["start_frame"], sample["end_frame"]) == (0, None)


async def test_status_refusals_use_the_names_the_app_shows(project, make_user, add_member):
    """The loser of an Approve and a Request Changes pressed at once gets a
    message in the app's words, not "Cannot transition from 'approved' to
    'in_progress'"."""
    owner, (a1, a2), rev, sid = await _team(project, make_user, add_member)
    await _complete_all(sid, (a1, a2))
    assert (await _status(rev, sid, "review")).status_code == 200
    assert (await _status(rev, sid, "approved")).status_code == 200
    r = await _status(rev, sid, "in_progress")
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "A sample that is Approved cannot be moved to In Progress (from Approved it can go to "
        "In Review). If your page showed it otherwise, someone changed it a moment ago: reload "
        "to see where it stands."
    )
    assert (await _status(owner, sid, "review")).status_code == 200
    r = await _status(a1, sid, "approved")
    assert r.status_code == 403
    assert r.json()["detail"] == (
        "You annotate this sample, so you cannot approve it or send it back."
    )
    # Not finished, once the review has started.
    r = await _status(a1, sid, "in_progress")
    assert r.status_code == 403
    assert r.json()["detail"].startswith("The review has started")


async def test_a_manager_annotating_a_sample_is_told_why_they_cannot_approve_it(
    project, make_user, add_member
):
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1, rev, mgr = await make_user("A1"), await make_user("R"), await make_user("Mgr")
    for p in (a1, rev):
        await add_member(owner, slug, p, "annotator")
    await add_member(owner, slug, mgr, "manager")
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, mgr.id], "reviewer_ids": [rev.id]},
    )
    assert (await _status(a1, sid, "in_progress")).status_code == 200
    await _complete_all(sid, (a1, mgr))
    r = await _status(mgr, sid, "review")
    assert r.status_code == 403
    assert r.json()["detail"] == (
        "You annotate this sample, so you cannot start or re-open its review."
    )
    assert (await _status(rev, sid, "review")).status_code == 200
    r = await _status(mgr, sid, "approved")
    assert r.status_code == 403
    assert r.json()["detail"] == (
        "You annotate this sample, so you cannot approve it or send it back."
    )


async def test_a_sample_sent_back_shows_by_whom_and_when(project, make_user, add_member):
    owner, (a1, a2), rev, sid = await _team(project, make_user, add_member)
    assert (await owner.get(f"/api/samples/{sid}")).json()["sent_back"] is None
    await _complete_all(sid, (a1, a2))
    assert (await _status(rev, sid, "review")).status_code == 200
    r = await _status(rev, sid, "in_progress")
    assert r.status_code == 200, r.text
    assert r.json()["sent_back"]["by_name"] == "R"

    mine = (await a1.get(f"/api/samples/{sid}")).json()["sent_back"]
    assert mine["by_name"] == "R"
    assert datetime.fromisoformat(mine["at"])
    enriched = (await a1.get("/api/samples/mine/enriched")).json()
    assert next(s for s in enriched if s["id"] == sid)["sent_back"]["by_name"] == "R"
    listed = (await owner.get(f"/api/samples?dataset_id={project['ds']['id']}")).json()
    assert next(s for s in listed if s["id"] == sid)["sent_back"]["by_name"] == "R"
    # Still shown after one of them has finished again: it belongs to the sample.
    assert (await _status(a1, sid, "completed")).json()["sent_back"]["by_name"] == "R"

    # Once completed, and when re-opened for editing by a manager, it is not
    # "sent back".
    assert (await _status(a2, sid, "completed")).json()["sent_back"] is None
    r = await _status(owner, sid, "in_progress")
    assert r.status_code == 200
    assert r.json()["sent_back"] is None


async def test_approving_a_sample_whose_review_has_not_started_explains_what_comes_first(
    project, make_user, add_member
):
    """Approving a Completed sample explains that its review has not been
    started, rather than "Someone changed it a moment ago" when nobody had."""
    _owner, (a1, a2), rev, sid = await _team(project, make_user, add_member)
    await _complete_all(sid, (a1, a2))
    r = await _status(rev, sid, "approved")
    assert r.status_code == 400
    assert "from Completed it can go to In Progress or In Review" in r.json()["detail"]


async def test_an_annotator_cannot_send_a_shared_sample_back_to_pending(
    project, make_user, add_member
):
    """One annotator's Back to Pending would clear the others' Mark Complete,
    so only a manager may move a sample back to Pending."""
    owner, a1, a2, sid = await _two_annotators_started(project, make_user, add_member)
    r = await a1.put(f"/api/samples/{sid}/status", {"status": "completed"})
    assert r.status_code == 200, r.text
    r = await a2.put(f"/api/samples/{sid}/status", {"status": "pending"})
    assert r.status_code == 403, r.text
    sample = (await owner.get(f"/api/samples/{sid}")).json()
    assert sample["status"] == "in_progress"
    assert any(a["completed_at"] for a in sample["assignments"] if a["user_id"] == a1.id)
    # The manager may, and everyone starts again.
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "pending"})
    assert r.status_code == 200, r.text
    assert not any(a["completed_at"] for a in r.json()["assignments"])


async def test_a_deactivated_annotator_does_not_block_other_changes(
    project, make_user, add_member, superuser, password
):
    """A deactivated annotator stays on the sample (their work stays) and is
    not checked again with everyone else; otherwise every change to the
    sample's people would be refused with "One or more users not found or
    inactive"."""
    owner, a1, a2, sid = await _two_annotators_started(project, make_user, add_member)
    rev = await make_user("Rev")
    await add_member(owner, project["org"]["slug"], rev, "annotator")
    r = await superuser.patch(
        f"/api/admin/users/{a2.id}", {"is_active": False, "admin_password": password}
    )
    assert r.status_code == 200, r.text
    r = await owner.put(f"/api/samples/{sid}/assignments", {"reviewer_ids": [rev.id]})
    assert r.status_code == 200, r.text
    assert {a["user_id"] for a in r.json()["assignments"] if a["role"] == "annotator"} == {
        a1.id,
        a2.id,
    }
    # Adding someone deactivated is still refused, and the message names them.
    away = await make_user("Away")
    await add_member(owner, project["org"]["slug"], away, "annotator")
    r = await superuser.patch(
        f"/api/admin/users/{away.id}", {"is_active": False, "admin_password": password}
    )
    assert r.status_code == 200, r.text
    r = await owner.put(f"/api/samples/{sid}/assignments", {"reviewer_ids": [rev.id, away.id]})
    assert r.status_code in (400, 422), r.text
    assert "deactivated" in r.json()["detail"]
    assert "Away" in r.json()["detail"]


async def test_leaving_the_org_during_review_leaves_the_review_as_it_was(
    project, make_user, add_member, make_label, superuser, password
):
    """An annotator removed from the organization while the sample is under
    review keeps their place on it until it is sent back for changes. If they
    stopped counting, the final set would read "the annotators' work changed"
    and its rebuild would come out different, although nobody's work changed."""
    owner, a1, a2, sid = await _two_annotators_started(project, make_user, add_member)
    slug = project["org"]["slug"]
    label = await make_label(owner, project["ws"]["id"])
    for who, x in ((a1, 10), (a2, 300)):
        r = await who.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 0,
                "annotation_type": "bounding_box",
                "geometry": {"points": [[x, 0], [x + 100, 0], [x + 100, 100], [x, 100]]},
            },
        )
        assert r.status_code == 201, r.text
        assert (
            await who.put(f"/api/samples/{sid}/status", {"status": "completed"})
        ).status_code == 200
    assert (await owner.put(f"/api/samples/{sid}/status", {"status": "review"})).status_code == 200
    built = (await owner.post(f"/api/samples/{sid}/final/build", {})).json()
    assert built["result"]["annotators"] == 2

    # An account still counted by a review is work: deactivated, not deleted.
    r = await superuser.delete(f"/api/admin/users/{a2.id}", {"admin_password": password})
    assert r.status_code == 409, r.text
    assert "under review or approved" in r.json()["detail"]

    await _remove(owner, slug, a2.id)
    final = (await owner.get(f"/api/samples/{sid}/final")).json()
    assert final["stale"] is False, final
    agreement = (await owner.get(f"/api/agreement/{sid}")).json()
    assert agreement["annotator_count"] == 2
    # They reach nothing of it.
    assert (await a2.get(f"/api/samples/{sid}")).status_code == 403
    assert sid not in {s["id"] for s in (await a2.get("/api/samples/mine")).json()}
    # Sent back for changes: the new round is not theirs.
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200, r.text
    fresh = (await owner.get(f"/api/samples/{sid}")).json()
    assert {a["user_id"] for a in fresh["assignments"] if a["role"] == "annotator"} == {a1.id}
    assert {a["user_id"] for a in r.json()["assignments"] if a["role"] == "annotator"} == {a1.id}


async def test_not_finished_after_the_review_started_explains_that_it_has(
    project, make_user, add_member
):
    """Pressed just after the review started, "Not finished" is refused with a
    message saying the review has started, not "you cannot approve it or send
    it back", which the annotator had not asked."""
    owner, a1, a2, sid = await _two_annotators_started(project, make_user, add_member)
    for who in (a1, a2):
        assert (
            await who.put(f"/api/samples/{sid}/status", {"status": "completed"})
        ).status_code == 200
    assert (await owner.put(f"/api/samples/{sid}/status", {"status": "review"})).status_code == 200
    r = await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 403, r.text
    assert r.json()["detail"].startswith("The review has started")
