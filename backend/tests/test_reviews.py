"""Review (issue) lifecycle and permissions."""

import pytest_asyncio


@pytest_asyncio.fixture
async def review_scene(project, make_user, add_member):
    """owner (manager) + annotator a1 + reviewer rev, all members.
    a1 authors a review on the sample."""
    a1 = await make_user("Ann")
    rev = await make_user("Rev")
    for u in (a1, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id], "reviewer_ids": [rev.id]},
    )
    r = await a1.post("/api/reviews", {"sample_id": sid, "text": "Looks off", "frame_number": 3})
    assert r.status_code == 201, r.text
    return {**project, "a1": a1, "rev": rev, "sid": sid, "review": r.json()}


async def test_anyone_with_a_role_on_the_sample_can_create_a_review(project, make_user, add_member):
    """Raising an issue needs a role on the sample, the same bar as opening it.
    Org membership alone is not enough: otherwise a member with no part in a
    sample could read and post in its issue thread (test_access_hardening.py)."""
    member = await make_user("M")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    sid = project["sample"]["id"]
    body = {"sample_id": sid, "text": "hi"}
    assert (await member.post("/api/reviews", body)).status_code == 403
    await project["owner"].put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [member.id], "reviewer_ids": []}
    )
    assert (await member.post("/api/reviews", body)).status_code == 201


async def test_non_member_cannot_create_review(project, make_user):
    outsider = await make_user("O")
    r = await outsider.post("/api/reviews", {"sample_id": project["sample"]["id"], "text": "hi"})
    assert r.status_code == 403


async def test_list_and_filter_reviews(review_scene):
    sid = review_scene["sid"]
    r = await review_scene["rev"].get(f"/api/reviews?sample_id={sid}")
    assert r.status_code == 200
    assert len(r.json()) == 1
    # filter by resolved=false
    r = await review_scene["rev"].get(f"/api/reviews?sample_id={sid}&resolved=false")
    assert len(r.json()) == 1


async def test_author_can_resolve(review_scene):
    rid = review_scene["review"]["id"]
    r = await review_scene["a1"].put(f"/api/reviews/{rid}/resolve", {"resolved": True})
    assert r.status_code == 200
    assert r.json()["resolved"] is True


async def test_reviewer_can_resolve(review_scene):
    rid = review_scene["review"]["id"]
    r = await review_scene["rev"].put(f"/api/reviews/{rid}/resolve", {"resolved": True})
    assert r.status_code == 200


async def test_unrelated_member_cannot_resolve(review_scene, make_user, add_member):
    bystander = await make_user("By")
    await add_member(review_scene["owner"], review_scene["org"]["slug"], bystander, "annotator")
    rid = review_scene["review"]["id"]
    r = await bystander.put(f"/api/reviews/{rid}/resolve", {"resolved": True})
    assert r.status_code == 403


async def test_comment_thread(review_scene):
    rid = review_scene["review"]["id"]
    r = await review_scene["rev"].post(f"/api/reviews/{rid}/comments", {"text": "agreed"})
    assert r.status_code == 201
    detail = await review_scene["rev"].get(f"/api/reviews/{rid}")
    assert any(c["text"] == "agreed" for c in detail.json()["comments"])


async def test_reviews_expose_names_not_emails(review_scene):
    """Review threads identify people by display name; emails never leave the API."""
    rid = review_scene["review"]["id"]
    await review_scene["rev"].post(f"/api/reviews/{rid}/comments", {"text": "agreed"})
    body = (await review_scene["rev"].get(f"/api/reviews/{rid}")).json()
    assert body["created_by_name"] == "Ann"
    assert "created_by_email" not in body
    assert all("user_email" not in c and c["user_name"] for c in body["comments"])


async def test_only_author_can_delete_review(review_scene):
    rid = review_scene["review"]["id"]
    # reviewer (not author) cannot delete
    assert (await review_scene["rev"].delete(f"/api/reviews/{rid}")).status_code == 403
    # author can
    assert (await review_scene["a1"].delete(f"/api/reviews/{rid}")).status_code == 204


# ── Issue comments and an issue's frame and region ──


def test_an_issues_comments_come_in_the_order_they_were_written():
    from src.models.review import Review

    order = Review.comments.property.order_by
    assert order, "no order: Postgres returned them as they lay on disk"
    assert [c.name for c in order] == ["created_at", "id"]


async def test_an_issue_is_on_one_of_the_samples_frames_and_inside_the_picture(
    project, set_dataset_row
):
    """A region of 1e200, or frame 5000 of a 90-frame video, is refused."""
    await set_dataset_row(project["ds"]["id"], frame_count=90)
    owner, sid = project["owner"], project["sample"]["id"]

    async def issue(sample_id, **fields):
        return await owner.post("/api/reviews", {"sample_id": sample_id, "text": "x", **fields})

    for region in (
        {"x": 1e200, "y": 0, "width": 1, "height": 1},
        {"x": 0, "y": 0, "width": 1e7, "height": 1},
        {"x": 0, "y": 0, "width": -1, "height": 1},
    ):
        assert (await issue(sid, region=region)).status_code == 422, region
    assert (
        await issue(sid, region={"x": -5, "y": 3, "width": 40, "height": 20})
    ).status_code == 201
    for frame in (90, 5000):
        r = await issue(sid, frame_number=frame)
        assert r.status_code == 422, r.text
        assert r.json()["detail"] == f"Frame {frame} is not part of this sample (frames 0 to 89)."
    assert (await issue(sid, frame_number=89)).status_code == 201
    # A frame-range sample's own frames.
    r = await owner.post(
        f"/api/samples?dataset_id={project['ds']['id']}",
        {"name": "Range", "start_frame": 10, "end_frame": 20},
    )
    ranged = r.json()["id"]
    assert (await issue(ranged, frame_number=5)).status_code == 422
    assert (await issue(ranged, frame_number=15)).status_code == 201
