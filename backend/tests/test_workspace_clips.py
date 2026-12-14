"""Create clips on the workspace page: one sample of an event's clips in each
video of the workspace where the event is tagged, from the samples and the
layer chosen (as for a fine-tune)."""

import uuid

import pytest_asyncio

from src.models.dataset import Dataset
from src.services.insights_service import cut_at_clips, joined_events, joined_parts, kept_events
from src.services.sample_clips import merged_clips
from src.services.workspace_clips import sampled_stretches, tag_span
from tests.helpers import create_project, to_review, two_annotators


def test_tags_on_neighbouring_sampled_frames_make_one_stretch():
    frames = [0, 30, 60, 90, 120, 150]
    # 60 and 90 are tagged: one stretch, to just before 120. 150 is the last
    # sampled frame: its stretch runs to the end.
    assert sampled_stretches([(60, 60), (90, 90), (150, 150)], frames, 179) == [
        (60, 119),
        (150, 179),
    ]


def test_a_tag_on_no_sampled_frame_keeps_its_frames():
    assert sampled_stretches([(31, 40)], [0, 30, 60], 89) == [(31, 40)]


def test_a_tag_covers_its_stored_span_or_its_own_frame():
    assert tag_span(7, {"points": [], "frame_start": 30, "frame_end": 10}) == (10, 30)
    assert tag_span(7, {"points": [], "frame_start": 30}) == (7, 7)
    assert tag_span(7, None) == (7, 7)


def test_without_an_end_the_last_stretch_ends_at_the_last_sampled_frame():
    assert sampled_stretches([(60, 60)], [60, 0, 30], None) == [(60, 60)]


def tag(sample_id, label_id, first, last=None):
    body = {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": first,
        "annotation_type": "tag",
        "geometry": {"points": []},
    }
    if last is not None:
        body["geometry"] = {"points": [], "frame_start": first, "frame_end": last}
    return body


async def save(owner, sample_id, items):
    r = await owner.put(f"/api/annotations/save/{sample_id}", {"annotations": items})
    assert r.status_code == 200, r.text[:300]


@pytest_asyncio.fixture
async def scene(project, make_label, set_dataset_row):
    owner, ws = project["owner"], project["ws"]
    bleeding = await make_label(owner, ws["id"], name="Bleeding")
    smoke = await make_label(owner, ws["id"], name="Smoke")
    # A: a full video, tagged on two samples.
    a = project["ds"]
    await set_dataset_row(a["id"], video_status="ready", frame_count=1000, fps=30.0)
    r = await owner.post(f"/api/samples?dataset_id={a['id']}", {"name": "S2"})
    assert r.status_code == 201, r.text
    a_other = r.json()
    await save(
        owner,
        project["sample"]["id"],
        [
            tag(project["sample"]["id"], bleeding["id"], 100, 199),
            tag(project["sample"]["id"], smoke["id"], 10, 20),
        ],
    )
    await save(
        owner,
        a_other["id"],
        [tag(a_other["id"], bleeding["id"], 150, 250), tag(a_other["id"], bleeding["id"], 400)],
    )
    # B: a sample at 1 fps of a 30 fps video of 300 frames.
    r = await owner.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "B"})
    assert r.status_code == 201, r.text
    b = r.json()
    await set_dataset_row(b["id"], video_status="ready", frame_count=300, fps=30.0)
    r = await owner.post(
        f"/api/samples?dataset_id={b['id']}",
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert r.status_code == 201, r.text
    b_sample = r.json()
    assert b_sample["keyframes"]["frames"][:3] == [0, 30, 60]
    await save(
        owner,
        b_sample["id"],
        [tag(b_sample["id"], bleeding["id"], f) for f in (60, 90, 270)],
    )
    # C: no tags.
    r = await owner.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "C"})
    assert r.status_code == 201, r.text
    await set_dataset_row(r.json()["id"], video_status="ready", frame_count=500, fps=30.0)
    return {
        **project,
        "a": a,
        "b": b,
        "bleeding": bleeding,
        "smoke": smoke,
        "url": f"/api/workspaces/{ws['id']}/event-clips",
    }


def per_sample(event):
    return [
        (s["dataset_name"], s["sample_name"], s["layer"], s["clips"], s["frames"])
        for s in event["samples"]
    ]


async def test_each_event_lists_its_clips_in_each_sample(scene):
    r = await scene["owner"].get(scene["url"])
    assert r.status_code == 200, r.text
    events = r.json()
    assert [e["name"] for e in events] == ["Bleeding", "Smoke"]
    bleeding, smoke = events
    assert bleeding["label_id"] == scene["bleeding"]["id"]
    # The owner tagged alone: the default layer is their own.
    assert per_sample(bleeding) == [
        ("B", "1 fps", "mine", [[60, 119], [270, 299]], 60 + 30),
        ("DS", "S1", "mine", [[100, 199]], 100),
        ("DS", "S2", "mine", [[150, 250], [400, 400]], 101 + 1),
    ]
    assert per_sample(smoke) == [("DS", "S1", "mine", [[10, 20]], 11)]
    # Who tagged it, with their own tags: one on S1, two on S2, three on B.
    assert [(p["id"], p["tags"]) for p in bleeding["people"]] == [(scene["owner"].id, 6)]


async def test_only_the_chosen_samples_give_clips(scene):
    owner = scene["owner"]
    s2 = next(
        s for s in (await owner.get(scene["url"])).json()[0]["samples"] if s["sample_name"] == "S2"
    )
    r = await owner.post(
        scene["url"],
        {"label_id": scene["bleeding"]["id"], "name": "From S2", "sample_ids": [s2["sample_id"]]},
    )
    assert r.status_code == 201, r.text
    [made] = r.json()["samples"]
    assert (made["dataset_name"], made["clips"], made["frames"]) == ("DS", 2, 102)
    listed = (await owner.get(f"/api/samples?dataset_id={scene['a']['id']}")).json()
    sample = next(s for s in listed if s["id"] == made["sample_id"])
    assert sample["keyframes"]["clips"] == [[150, 250], [400, 400]]
    # Video B had no chosen sample: nothing made there.
    assert all(
        s["name"] != "From S2"
        for s in (await owner.get(f"/api/samples?dataset_id={scene['b']['id']}")).json()
    )
    # A chosen sample without the event gives nothing to make.
    r = await owner.post(
        scene["url"],
        {"label_id": scene["smoke"]["id"], "name": "x", "sample_ids": [s2["sample_id"]]},
    )
    assert r.status_code == 400
    assert r.json()["detail"] == "No clips of this label in the chosen samples."


async def test_the_layer_is_chosen_as_for_a_fine_tune(
    project, make_user, add_member, make_label, set_dataset_row
):
    owner, a1, a2, rev, sid, _ = await two_annotators(project, make_user, add_member, make_label)
    ws_id = project["ws"]["id"]
    await set_dataset_row(project["ds"]["id"], video_status="ready", frame_count=1000, fps=30.0)
    bleeding = await make_label(owner, ws_id, name="Bleeding")
    await save(a1, sid, [tag(sid, bleeding["id"], 100, 199)])
    await save(a2, sid, [tag(sid, bleeding["id"], 150, 250)])
    url = f"/api/workspaces/{ws_id}/event-clips"

    async def layer(query=""):
        r = await owner.get(url + query)
        assert r.status_code == 200, r.text
        [event] = r.json()
        return event

    # The default: no final set yet, so what the workspace's rule (majority:
    # with two annotators, both) keeps of their tags.
    got = await layer()
    assert [(s["layer"], s["rule"], s["layers"], s["clips"]) for s in got["samples"]] == [
        ("rule", "majority", 2, [[150, 199]])
    ]
    assert [(p["name"], p["tags"]) for p in got["people"]] == [("Ann One", 1), ("Ann Two", 1)]
    every = await layer("?source=all")
    assert [(s["layer"], s["clips"]) for s in every["samples"]] == [("all", [[100, 250]])]
    one = await layer(f"?source=person&person_id={a1.id}")
    assert [(s["layer"], s["clips"]) for s in one["samples"]] == [("person", [[100, 199]])]
    # For one sample, as the editor asks: that sample only.
    r = await owner.get(f"{url}?source=all&sample_id={every['samples'][0]['sample_id']}")
    assert r.status_code == 200, r.text
    assert [(e["name"], [s["clips"] for s in e["samples"]]) for e in r.json()] == [
        ("Bleeding", [[[100, 250]]])
    ]
    # A sample of another workspace, or none: nothing is listed.
    r = await owner.get(f"{url}?source=all&sample_id=00000000-0000-0000-0000-000000000000")
    assert (r.status_code, r.json()) == (200, [])
    # Nobody chosen yet: the event is listed, with no sample.
    assert (await layer("?source=person"))["samples"] == []
    # The owner tagged nothing; no final set yet: the sample is listed, with
    # no clips and why.
    for query, why in (
        ("?source=mine", "You have no tags of this label in it."),
        ("?source=final", "It has no final set."),
    ):
        assert [
            (s["sample_name"], s["clips"], s["no_clips"]) for s in (await layer(query))["samples"]
        ] == [("S1", [], why)], query

    # Once the reviewer builds the final set, the default takes it.
    await to_review(owner, sid)
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    for query in ("", "?source=final"):
        got = await layer(query)
        assert [(s["layer"], s["clips"]) for s in got["samples"]] == [("final", [[150, 199]])]

    # Made from the chosen layer.
    r = await owner.post(url, {"label_id": bleeding["id"], "name": "Every", "source": "all"})
    assert r.status_code == 201, r.text
    [made] = r.json()["samples"]
    assert (made["clips"], made["frames"]) == (1, 151)
    r = await owner.post(url, {"label_id": bleeding["id"], "name": "x", "source": "person"})
    assert r.status_code == 400
    assert r.json()["detail"] == "Choose whose tags to use."
    assert (await owner.get(url + "?source=nobody")).status_code == 422


async def test_create_makes_one_sample_of_clips_in_each_video(scene):
    """One sample of clips in each video, from its samples ticked, which are
    at one rate; the sample made keeps that rate."""
    owner, a, b = scene["owner"], scene["a"], scene["b"]

    async def create(name, ids=None):
        body = {"label_id": scene["bleeding"]["id"], "name": name}
        if ids is not None:
            body["sample_ids"] = ids
        return await owner.post(scene["url"], body)

    async def made_in(dataset, made):
        listed = (await owner.get(f"/api/samples?dataset_id={dataset['id']}")).json()
        return next(s for s in listed if s["id"] == made["sample_id"])

    other = next(
        s["id"]
        for s in (await owner.get(f"/api/samples?dataset_id={a['id']}")).json()
        if s["name"] == "S2"
    )
    (b_sample,) = (await owner.get(f"/api/samples?dataset_id={b['id']}")).json()

    # Every sample: each video gets its own sample, so two videos need not be
    # at the same rate. The two of DS give one sample with the clips of both,
    # and B's, at 1 fps, a sample at 1 fps.
    r = await create("Every sample")
    assert r.status_code == 201, r.text
    in_a, in_b = sorted(r.json()["samples"], key=lambda m: m["dataset_name"] != "DS")
    assert (await made_in(a, in_a))["keyframes"]["clips"] == [[100, 250], [400, 400]]
    assert (await made_in(b, in_b))["sample_type"] == "reduced_fps"
    # The samples of one video are at one rate.
    r = await owner.post(
        f"/api/samples?dataset_id={a['id']}",
        {"name": "Slow", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert r.status_code == 201, r.text
    slow = r.json()["id"]
    await save(owner, slow, [tag(slow, scene["bleeding"]["id"], 600)])
    r = await create("x", [other, slow])
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "The samples of one video must be at the same frame rate. "
        "Those of DS are at every frame, 1 fps."
    )

    r = await create("Bleeding clips", [other])
    assert r.status_code == 201, r.text
    made = r.json()
    assert made["left_out"] == []
    (created,) = made["samples"]
    sample = await made_in(a, created)
    assert sample["name"] == "Bleeding clips"
    assert sample["sample_type"] == "clips"
    assert sample["keyframes"] == {"clips": [[150, 250], [400, 400]], "event": "Bleeding"}

    # From the 1 fps sample: a sample at 1 fps, on its frames inside the clips.
    r = await create("Bleeding at 1 fps", [b_sample["id"]])
    assert r.status_code == 201, r.text
    (created,) = r.json()["samples"]
    sample = await made_in(b, created)
    assert sample["sample_type"] == "reduced_fps"
    meta = sample["keyframes"]
    assert meta["clips"] == [[60, 119], [270, 299]]
    assert meta["frames"] == [60, 90, 270]
    assert (meta["event"], meta["fps"], meta["stride"]) == ("Bleeding", 1.0, 30)
    assert (sample["start_frame"], sample["end_frame"]) == (60, 299)


async def test_an_event_tagged_nowhere_is_refused(scene, make_label):
    other = await make_label(scene["owner"], scene["ws"]["id"], name="Never")
    r = await scene["owner"].post(scene["url"], {"label_id": other["id"], "name": "x"})
    assert r.status_code == 400
    assert r.json()["detail"] == "No clips of this label in the chosen samples."


async def test_only_those_who_manage_the_workspace_see_or_create(scene, make_user, add_member):
    annotator = await make_user("Ann")
    await add_member(scene["owner"], scene["org"]["slug"], annotator, "annotator")
    assert (await annotator.get(scene["url"])).status_code == 403
    body = {"label_id": scene["bleeding"]["id"], "name": "x"}
    assert (await annotator.post(scene["url"], body)).status_code == 403


async def test_another_workspace_sees_none_of_these_tags(scene, make_user):
    other = await create_project(make_user)
    r = await other["owner"].get(f"/api/workspaces/{other['ws']['id']}/event-clips")
    assert r.status_code == 200
    assert r.json() == []
    # Nor can its owner read this workspace's.
    assert (await other["owner"].get(scene["url"])).status_code in (403, 404)
    # A sample of another workspace, named here, gives nothing.
    r = await scene["owner"].post(
        scene["url"],
        {
            "label_id": scene["bleeding"]["id"],
            "name": "x",
            "sample_ids": [other["sample"]["id"]],
        },
    )
    assert r.status_code == 400
    assert r.json()["detail"] == "No clips of this label in the chosen samples."


async def new_sample(owner, dataset_id, body):
    r = await owner.post(f"/api/samples?dataset_id={dataset_id}", body)
    assert r.status_code == 201, r.text
    return r.json()


async def clips_of(owner, workspace_id, label_name):
    """Each video's clips of the event: those of its samples, joined."""
    r = await owner.get(f"/api/workspaces/{workspace_id}/event-clips")
    assert r.status_code == 200, r.text
    event = next(e for e in r.json() if e["name"] == label_name)
    spans: dict[str, list] = {}
    for s in event["samples"]:
        spans.setdefault(s["dataset_name"], []).extend(s["clips"])
    out = {}
    for name, found in spans.items():
        clips = merged_clips(found, 0, 2**31 - 1)
        out[name] = (len(clips), sum(b - a + 1 for a, b in clips))
    return out


async def test_every_kind_of_sample_gives_the_stretches_its_tags_stand_for(
    project, make_label, set_dataset_row
):
    """Tags saved as the editor saves them: one row per range on a full video,
    a frame range or a sample of clips; one row per sampled frame on a sample
    of sampled frames."""
    owner, ws = project["owner"], project["ws"]
    label = await make_label(owner, ws["id"], name="Smoke")

    async def video(name, frames=1000):
        r = await owner.post(f"/api/datasets?workspace_id={ws['id']}", {"name": name})
        assert r.status_code == 201, r.text
        ds = r.json()
        await set_dataset_row(ds["id"], video_status="ready", frame_count=frames, fps=30.0)
        return ds

    ranged = await new_sample(
        owner,
        (await video("Range"))["id"],
        {"name": "R", "sample_type": "frame_range", "start_frame": 200, "end_frame": 599},
    )
    await save(owner, ranged["id"], [tag(ranged["id"], label["id"], 250, 299)])

    clipped = await new_sample(
        owner,
        (await video("Clips"))["id"],
        {"name": "C", "sample_type": "clips", "clips": [[100, 199], [400, 499]]},
    )
    # A range across two clips is saved as one tag per clip.
    await save(
        owner,
        clipped["id"],
        [tag(clipped["id"], label["id"], 150, 199), tag(clipped["id"], label["id"], 400, 450)],
    )

    even = await new_sample(
        owner,
        (await video("Even", frames=100))["id"],
        {"name": "E", "sampling_mode": "even", "sampling_percent": 10},
    )
    picked = even["keyframes"]["frames"]
    assert len(picked) >= 3
    await save(owner, even["id"], [tag(even["id"], label["id"], f) for f in picked[1:3]])

    found = await clips_of(owner, ws["id"], "Smoke")
    assert found["Range"] == (1, 50)
    assert found["Clips"] == (2, 50 + 51)
    # The two tagged sampled frames, up to just before the next one sampled.
    assert found["Even"] == (1, picked[3] - picked[1])


async def test_a_ct_scan_gives_its_slice_ranges(ct_project, make_label, set_dataset_row):
    owner, ws, ds = ct_project["owner"], ct_project["ws"], ct_project["ds"]
    await set_dataset_row(ds["id"], video_status="ready", frame_count=300, media_kind="ct")
    mark = await make_label(owner, ws["id"], name="Liver")
    sid = ct_project["sample"]["id"]
    await save(owner, sid, [tag(sid, mark["id"], 120, 159)])
    evenly = await new_sample(
        owner, ds["id"], {"name": "Even", "sampling_mode": "even", "sampling_percent": 10}
    )
    slices = evenly["keyframes"]["frames"]
    await save(owner, evenly["id"], [tag(evenly["id"], mark["id"], slices[-1])])

    assert await clips_of(owner, ws["id"], "Liver") == {"DS": (2, 40 + 300 - slices[-1])}
    url = f"/api/workspaces/{ws['id']}/event-clips"
    r = await owner.post(url, {"label_id": mark["id"], "name": "Liver slices"})
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "The samples of one scan must be at the same rate. "
        "Those of DS are at every slice, 10% evenly spaced."
    )
    for name, ids in (("Liver slices", [sid]), ("Liver even", [evenly["id"]])):
        r = await owner.post(url, {"label_id": mark["id"], "name": name, "sample_ids": ids})
        assert r.status_code == 201, r.text
    listed = {s["name"]: s for s in (await owner.get(f"/api/samples?dataset_id={ds['id']}")).json()}
    assert listed["Liver slices"]["keyframes"] == {"clips": [[120, 159]], "event": "Liver"}
    even = listed["Liver even"]
    assert even["sample_type"] == "keyframes"
    assert {k: even["keyframes"][k] for k in ("clips", "frames", "mode", "event")} == {
        "clips": [[slices[-1], 299]],
        "frames": [slices[-1]],
        "mode": "even",
        "event": "Liver",
    }


def test_a_tag_on_a_sample_of_clips_at_a_reduced_rate_ends_with_its_clip():
    """Frames 60 and 90 in the clip 60 to 119, frame 270 in the clip 270 to
    299: a tag on 90 stands for the video up to the end of its clip, not up to
    the next sampled frame across the gap. The same in Insights."""
    clips = [[60, 119], [270, 299]]
    assert sampled_stretches([(90, 90)], [60, 90, 270], 299, clips) == [(90, 119)]
    assert sampled_stretches([(90, 90), (270, 270)], [60, 90, 270], 299, clips) == [
        (90, 119),
        (270, 299),
    ]
    label = uuid.uuid4()
    spans = joined_events(kept_events([(label, 90, 90)], [60, 90, 270], 299))
    assert cut_at_clips(spans, [(60, 119), (270, 299)]) == [(label, 90, 119)]


def test_insights_cuts_the_events_of_a_sample_of_clips_at_its_clips():
    """Tags of one label in two clips are two events, and a tag that goes on
    across the gap between two clips, which is not part of the sample, is cut
    at each clip."""
    label = uuid.uuid4()
    spans = joined_events([(label, 10, 29), (label, 100, 119)])
    assert spans == [(label, 10, 29), (label, 100, 119)]
    assert cut_at_clips(spans, [(10, 29), (100, 119)]) == spans
    across = [(label, 10, 119)]
    assert cut_at_clips(across, [(10, 29), (100, 119)]) == spans
    assert cut_at_clips(across, None) == across


def test_insights_cuts_the_events_of_a_joined_video_at_its_clips():
    """Clips that follow one another in a video joined from clips come from
    different places: tags at the end of one and the start of the next are
    two events."""
    ds = Dataset(
        made_from={
            "parts": [
                {"at": 0, "first": 10, "last": 29, "frames": 20},
                {"at": 20, "first": 100, "last": 119, "frames": 20},
            ]
        }
    )
    assert joined_parts(ds) == [(0, 19), (20, 39)]
    assert joined_parts(Dataset()) is None
    label = uuid.uuid4()
    spans = joined_events([(label, 0, 19), (label, 20, 39)])
    assert cut_at_clips(spans, joined_parts(ds)) == [(label, 0, 19), (label, 20, 39)]
