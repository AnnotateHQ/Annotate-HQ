"""Models people upload: a SAM2 or a YOLOX checkpoint of their own (routes/ai.py
and routes/detection.py; the AI service checks the file itself).

The rules checked here: only a manager of the workspace uploads; a SAM2 model
is for a shape label of that workspace; the file is passed on whole, with its
type, and nothing the server knows (the label's name, who uploaded) is taken
from the client; a YOLOX file's classes are matched to shape labels of the
workspace, or left out; only a manager describes a model; and these routes are not limited to the small request
bodies of the other AI routes.
"""

import uuid

import pytest
from fastapi import HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy import update
from starlette.requests import Request

from src.db.engine import async_session_factory
from src.dependencies import upload_length
from src.middleware import EarlyAuthMiddleware
from src.models.workspace import Workspace
from src.services import sam2_gateway


@pytest.fixture
def ai(monkeypatch):
    """The AI service's side: files received, and posts made."""
    rec: dict = {"uploads": [], "posts": []}

    async def fake_upload(path, params, body, length):
        data = b"".join([chunk async for chunk in body])
        rec["uploads"].append({"path": path, "params": params, "data": data, "length": length})
        if path == "/detector/models/upload":
            return JSONResponse(
                {"pending_id": str(uuid.uuid4()), "model_size": "s", "num_classes": 3},
                status_code=200,
            )
        return JSONResponse({"model": {"model_id": str(uuid.uuid4())}}, status_code=201)

    async def fake_post(path, payload, timeout=None):
        rec["posts"].append({"path": path, "payload": payload})
        return JSONResponse({"model": {"model_id": str(uuid.uuid4())}}, status_code=201)

    monkeypatch.setattr(sam2_gateway, "forward_upload", fake_upload)
    monkeypatch.setattr(sam2_gateway, "forward_post", fake_post)
    return rec


async def _send(actor, path, data: bytes, **params):
    return await actor._client.post(
        path,
        params=params,
        content=data,
        headers={**actor._h, "Content-Type": "application/octet-stream"},
    )


@pytest.fixture
async def labels(project, make_label):
    owner, ws = project["owner"], project["ws"]["id"]
    tool = await make_label(owner, ws, "Tool")
    r = await owner.post(
        "/api/labels",
        {"workspace_id": ws, "name": "Bleeding", "color": "#00ff00", "label_type": "event"},
    )
    assert r.status_code == 201, r.text
    return {"tool": tool, "event": r.json()}


# ── SAM2 ──


async def test_a_manager_uploads_a_sam2_model_for_a_shape_label(project, labels, ai):
    owner, ws = project["owner"], project["ws"]["id"]
    data = b"weights" * 1000

    r = await _send(
        owner,
        "/api/ai/finetune/models/upload",
        data,
        workspace_id=ws,
        label_id=labels["tool"]["id"],
        model_size="base_plus",
        filename="‮sam2.1_hiera_base_plus.pt",
        name=" Mine​",
        description="  Anatomy only​ ",
        use="label",
    )

    assert r.status_code == 201, r.text
    sent = ai["uploads"][-1]
    assert sent["path"] == "/finetune/models/upload"
    assert sent["data"] == data
    assert sent["length"] == len(data)
    params = sent["params"]
    assert params["label_name"] == "Tool"
    assert params["model_size"] == "base_plus"
    assert params["workspace_id"] == ws
    assert params["use"] == "label"
    assert params["description"] == "Anatomy only"
    assert (params["name"], params["filename"]) == ("Mine", "sam2.1_hiera_base_plus.pt")
    assert params["created_by_id"] == owner.id


async def test_a_sam2_model_can_be_uploaded_for_every_label(project, labels, ai):
    """No label, and the size found from the file: the defaults."""
    owner, ws = project["owner"], project["ws"]["id"]
    r = await _send(owner, "/api/ai/finetune/models/upload", b"w", workspace_id=ws, use="all")
    assert r.status_code == 201, r.text
    params = ai["uploads"][-1]["params"]
    assert (params["label_id"], params["label_name"]) == ("", "")
    assert (params["model_size"], params["use"]) == ("auto", "all")
    r = await _send(owner, "/api/ai/finetune/models/upload", b"w", workspace_id=ws)
    assert r.status_code == 201, r.text
    assert ai["uploads"][-1]["params"]["use"] == ""


async def test_a_sam2_model_for_its_label_needs_a_label(project, labels, ai):
    owner, ws = project["owner"], project["ws"]["id"]
    r = await _send(owner, "/api/ai/finetune/models/upload", b"w", workspace_id=ws, use="label")
    assert r.status_code == 422
    assert ai["uploads"] == []


# ── Which model the workspace uses ──


@pytest.fixture
def choice_service(monkeypatch):
    rec: dict = {"gets": [], "posts": []}

    async def fake_get(path, timeout=None):
        rec["gets"].append(path)
        return JSONResponse({"all": None, "labels": {}})

    async def fake_post(path, payload, timeout=None):
        rec["posts"].append({"path": path, "payload": payload})
        return JSONResponse({"all": payload["model_id"], "labels": {}})

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    monkeypatch.setattr(sam2_gateway, "forward_post", fake_post)
    return rec


async def test_every_member_reads_the_choice_and_a_manager_sets_it(
    project, labels, choice_service, make_user, add_member
):
    owner, ws = project["owner"], project["ws"]["id"]
    annotator = await make_user("Annotator")
    await add_member(owner, project["org"]["slug"], annotator, "annotator")
    model = str(uuid.uuid4())

    r = await annotator.get(f"/api/ai/finetune/choice?workspace_id={ws}")
    assert r.status_code == 200, r.text
    assert choice_service["gets"] == [f"/finetune/choice?workspace_id={ws}"]
    r = await annotator._client.put(
        "/api/ai/finetune/choice",
        json={"workspace_id": ws, "model_id": model},
        headers=annotator._h,
    )
    assert r.status_code == 403

    r = await owner._client.put(
        "/api/ai/finetune/choice", json={"workspace_id": ws, "model_id": model}, headers=owner._h
    )
    assert r.status_code == 200, r.text
    tool = labels["tool"]["id"]
    r = await owner._client.put(
        "/api/ai/finetune/choice",
        json={"workspace_id": ws, "label_id": tool, "same_as_all": True},
        headers=owner._h,
    )
    assert r.status_code == 200, r.text
    assert [p["payload"] for p in choice_service["posts"]] == [
        {
            "workspace_id": ws,
            "label_id": None,
            "model_id": model,
            "same_as_all": False,
            "base_model": None,
        },
        {
            "workspace_id": ws,
            "label_id": tool,
            "model_id": None,
            "same_as_all": True,
            "base_model": None,
        },
    ]


async def test_a_size_for_one_label_goes_to_the_ai_service(project, labels, choice_service):
    owner, ws = project["owner"], project["ws"]["id"]
    tool = labels["tool"]["id"]
    r = await owner._client.put(
        "/api/ai/finetune/choice",
        json={"workspace_id": ws, "label_id": tool, "base_model": "small"},
        headers=owner._h,
    )
    assert r.status_code == 200, r.text
    assert choice_service["posts"][-1]["payload"]["base_model"] == "small"
    # The workspace's own size is left as it is.
    r = await owner.get(f"/api/workspaces/{ws}")
    assert r.json()["default_base_model"] == "large"


async def test_a_size_for_every_label_is_the_workspaces_size(project, labels, choice_service):
    owner, ws = project["owner"], project["ws"]["id"]
    r = await owner._client.put(
        "/api/ai/finetune/choice",
        json={"workspace_id": ws, "base_model": "small"},
        headers=owner._h,
    )
    assert r.status_code == 200, r.text
    payload = choice_service["posts"][-1]["payload"]
    assert (payload["label_id"], payload["model_id"], payload["base_model"]) == (None, None, None)
    r = await owner.get(f"/api/workspaces/{ws}")
    assert r.json()["default_base_model"] == "small"


async def test_surgisam2_for_every_label_is_the_workspaces_model(project, labels, choice_service):
    owner, ws = project["owner"], project["ws"]["id"]
    r = await owner._client.put(
        "/api/ai/finetune/choice",
        json={"workspace_id": ws, "base_model": "surgisam2"},
        headers=owner._h,
    )
    assert r.status_code == 200, r.text
    r = await owner.get(f"/api/workspaces/{ws}")
    assert r.json()["default_base_model"] == "surgisam2"


async def test_a_size_for_every_label_is_written_when_it_changed_meanwhile(
    project, labels, monkeypatch
):
    """Another choice that set the size while the AI service answered does not
    keep this one from being written."""
    owner, ws = project["owner"], project["ws"]["id"]

    async def meanwhile(path, payload, timeout=None):
        async with async_session_factory() as db:
            await db.execute(
                update(Workspace)
                .where(Workspace.id == uuid.UUID(ws))
                .values(default_base_model="small")
            )
            await db.commit()
        return JSONResponse({"all": None, "labels": {}})

    monkeypatch.setattr(sam2_gateway, "forward_post", meanwhile)
    r = await owner._client.put(
        "/api/ai/finetune/choice",
        json={"workspace_id": ws, "base_model": "large"},
        headers=owner._h,
    )
    assert r.status_code == 200, r.text
    r = await owner.get(f"/api/workspaces/{ws}")
    assert r.json()["default_base_model"] == "large"


async def test_a_size_is_for_plain_sam2_only(project, labels, choice_service):
    owner, ws = project["owner"], project["ws"]["id"]
    tool = labels["tool"]["id"]
    for body in (
        {"label_id": tool, "model_id": str(uuid.uuid4()), "base_model": "small"},
        {"label_id": tool, "same_as_all": True, "base_model": "small"},
        {"label_id": tool, "base_model": "medium"},
    ):
        r = await owner._client.put(
            "/api/ai/finetune/choice", json={"workspace_id": ws, **body}, headers=owner._h
        )
        assert r.status_code == 422, body
    assert choice_service["posts"] == []


async def test_the_workspaces_size_is_kept_when_the_ai_service_refuses(
    project, labels, monkeypatch
):
    owner, ws = project["owner"], project["ws"]["id"]

    async def refuse(path, payload, timeout=None):
        return JSONResponse({"error": "Model not found"}, status_code=404)

    monkeypatch.setattr(sam2_gateway, "forward_post", refuse)
    r = await owner._client.put(
        "/api/ai/finetune/choice",
        json={"workspace_id": ws, "base_model": "small"},
        headers=owner._h,
    )
    assert r.status_code == 404
    r = await owner.get(f"/api/workspaces/{ws}")
    assert r.json()["default_base_model"] == "large"


async def test_a_label_choice_is_for_a_shape_label_of_the_workspace(
    project, labels, choice_service
):
    owner, ws = project["owner"], project["ws"]["id"]
    for label in (labels["event"]["id"], str(uuid.uuid4())):
        r = await owner._client.put(
            "/api/ai/finetune/choice",
            json={"workspace_id": ws, "label_id": label, "model_id": None},
            headers=owner._h,
        )
        assert r.status_code == 422
    r = await owner._client.put(
        "/api/ai/finetune/choice",
        json={"workspace_id": ws, "model_id": "../x"},
        headers=owner._h,
    )
    assert r.status_code == 422
    assert choice_service["posts"] == []


async def test_a_sam2_upload_is_refused_for_a_label_it_cannot_outline(
    project, labels, ai, make_user, make_label
):
    owner, ws = project["owner"], project["ws"]["id"]
    common = {"workspace_id": ws, "model_size": "small"}
    r = await _send(
        owner, "/api/ai/finetune/models/upload", b"x", label_id=labels["event"]["id"], **common
    )
    assert r.status_code == 422
    assert "Shape" in r.json()["detail"]
    r = await _send(
        owner, "/api/ai/finetune/models/upload", b"x", label_id=str(uuid.uuid4()), **common
    )
    assert r.status_code == 422
    assert "not in this workspace" in r.json()["detail"]
    r = await _send(
        owner,
        "/api/ai/finetune/models/upload",
        b"x",
        label_id=labels["tool"]["id"],
        workspace_id=ws,
        model_size="giant",
    )
    assert r.status_code == 422
    assert ai["uploads"] == []


async def test_only_a_manager_uploads_a_model(project, labels, ai, make_user, add_member):
    annotator = await make_user("Annotator")
    await add_member(project["owner"], project["org"]["slug"], annotator, "annotator")
    ws = project["ws"]["id"]
    r = await _send(
        annotator,
        "/api/ai/finetune/models/upload",
        b"x",
        workspace_id=ws,
        label_id=labels["tool"]["id"],
        model_size="small",
    )
    assert r.status_code == 403
    r = await _send(annotator, "/api/ai/detector/models/upload", b"x", workspace_id=ws)
    assert r.status_code == 403
    assert ai["uploads"] == []


def _request(length: str | None) -> Request:
    headers = [] if length is None else [(b"content-length", length.encode())]
    return Request({"type": "http", "method": "POST", "headers": headers})


def test_an_upload_must_state_its_size_and_be_at_most_2_gb():
    assert upload_length(_request("1234")) == 1234
    for said, code in ((None, 411), ("0", 411), ("abc", 411), (str(2 * 1024**3 + 1), 413)):
        with pytest.raises(HTTPException) as ei:
            upload_length(_request(said))
        assert ei.value.status_code == code


def test_the_upload_routes_take_large_bodies_other_ai_routes_do_not():
    for path in ("/api/ai/finetune/models/upload", "/api/ai/detector/models/upload"):
        assert EarlyAuthMiddleware._route_limit(path) is None
    assert EarlyAuthMiddleware._route_limit("/api/ai/detector/models/x/upload") == 1024 * 1024


# ── YOLOX ──


async def test_a_detector_is_read_then_kept_with_its_classes_matched_to_labels(project, labels, ai):
    owner, ws = project["owner"], project["ws"]["id"]
    r = await _send(
        owner, "/api/ai/detector/models/upload", b"yolox", workspace_id=ws, filename="yolox_s.pth"
    )
    assert r.status_code == 200, r.text
    pending = r.json()["pending_id"]
    assert ai["uploads"][-1]["params"]["filename"] == "yolox_s.pth"

    r = await owner.post(
        f"/api/ai/detector/models/upload/{pending}/finish",
        {
            "workspace_id": ws,
            "name": "COCO tools",
            "description": " Scissors only ",
            "classes": [None, labels["tool"]["id"], None],
        },
    )

    assert r.status_code == 201, r.text
    post = ai["posts"][-1]
    assert post["path"] == f"/detector/models/upload/{pending}/finish"
    assert post["payload"]["description"] == "Scissors only"
    assert post["payload"]["classes"] == [
        None,
        {"label_id": labels["tool"]["id"], "label_name": "Tool"},
        None,
    ]


async def test_a_detectors_classes_must_be_shape_labels_of_the_workspace(project, labels, ai):
    owner, ws = project["owner"], project["ws"]["id"]
    url = f"/api/ai/detector/models/upload/{uuid.uuid4()}/finish"
    for classes, said in (
        ([None, None], "at least one class"),
        ([labels["event"]["id"]], "Shape"),
        ([str(uuid.uuid4())], "not in this workspace"),
    ):
        r = await owner.post(url, {"workspace_id": ws, "classes": classes})
        assert r.status_code == 422, r.text
        assert said in r.json()["detail"], r.text
    assert ai["posts"] == []


async def test_the_ai_services_refusal_is_passed_on_as_the_routes_own(project, labels, monkeypatch):
    async def gone(path, payload, timeout=None):
        return JSONResponse(
            {"error": "The file is no longer waiting. Upload it again."}, status_code=404
        )

    monkeypatch.setattr(sam2_gateway, "forward_post", gone)
    owner, ws = project["owner"], project["ws"]["id"]
    r = await owner.post(
        f"/api/ai/detector/models/upload/{uuid.uuid4()}/finish",
        {"workspace_id": ws, "classes": [labels["tool"]["id"]]},
    )
    assert r.status_code == 404
    assert r.json()["detail"].startswith("The file is no longer waiting")
    r = await owner.post(
        f"/api/ai/detector/models/upload/{uuid.uuid4()}/cancel", {"workspace_id": ws}
    )
    assert r.status_code == 404


# ── Description ──


@pytest.mark.parametrize(
    ("route", "service"),
    [
        ("/api/ai/finetune/models/{id}/description", "/finetune/models/{id}/description"),
        ("/api/ai/detector/models/{id}/description", "/detector/models/{id}/description"),
    ],
)
async def test_a_manager_describes_a_model_and_an_annotator_cannot(
    project, ai, make_user, add_member, route, service
):
    owner, ws = project["owner"], project["ws"]["id"]
    model_id = str(uuid.uuid4())
    url = route.format(id=model_id)
    r = await owner.put(url, {"workspace_id": ws, "description": " Anatomy only "})
    assert r.status_code == 201, r.text
    assert ai["posts"][-1] == {
        "path": service.format(id=model_id),
        "payload": {"workspace_id": ws, "description": "Anatomy only"},
    }
    # Emptied, it is removed; too long, it is refused before the AI service.
    r = await owner.put(url, {"workspace_id": ws})
    assert ai["posts"][-1]["payload"]["description"] == ""
    r = await owner.put(url, {"workspace_id": ws, "description": "x" * 501})
    assert r.status_code == 422
    annotator = await make_user("Annotator")
    await add_member(owner, project["org"]["slug"], annotator, "annotator")
    r = await annotator.put(url, {"workspace_id": ws, "description": "Mine"})
    assert r.status_code == 403
    assert len(ai["posts"]) == 2


# ── Model names are cleaned like every other name ──

SPOOF = "\u202eexe.txt"  # shown as "txt.exe"
BLANK = "\u200b\u200b"  # shown as nothing
FRAME = "aGVsbG8="


async def test_model_and_sample_names_lose_invisible_and_reordering_characters():
    from src.schemas.ai import FineTuneStartRequest
    from src.schemas.detection import DetectorStartRequest, DetectorUploadFinish

    ws = uuid.uuid4()
    sam2 = FineTuneStartRequest(
        images=[FRAME, FRAME],
        masks=[FRAME, FRAME],
        name=SPOOF,
        label_name=SPOOF,
        workspace_id=ws,
        samples=[SPOOF],
    )
    assert (sam2.name, sam2.label_name, sam2.samples) == ("exe.txt", "exe.txt", ["exe.txt"])
    det = DetectorStartRequest(
        frames=[{"image": FRAME}, {"image": FRAME}],
        label_ids=[uuid.uuid4()],
        name=SPOOF,
        workspace_id=ws,
        samples=[SPOOF],
    )
    assert (det.name, det.samples) == ("exe.txt", ["exe.txt"])
    assert DetectorUploadFinish(workspace_id=ws, name=SPOOF, classes=[None]).name == "exe.txt"


async def test_a_model_name_made_only_of_invisible_characters_is_refused():
    from pydantic import ValidationError

    from src.schemas.ai import FineTuneStartRequest

    with pytest.raises(ValidationError):
        FineTuneStartRequest(
            images=[FRAME, FRAME],
            masks=[FRAME, FRAME],
            name=BLANK,
            label_name="Tool",
            workspace_id=uuid.uuid4(),
        )


async def test_one_person_uploads_one_model_at_a_time(
    project, labels, monkeypatch, make_user, add_member
):
    """Each model file forwarded takes one of the AI service's few request
    threads until it has all arrived: a second sent by the same person
    meanwhile is refused at once, and anyone else's still goes through."""
    import asyncio

    owner, ws = project["owner"], project["ws"]["id"]
    gate = asyncio.Event()
    forwarded: list[str] = []

    async def held_upload(path, params, body, length):
        forwarded.append(params["created_by_id"])
        await gate.wait()
        return JSONResponse({"model": {"model_id": str(uuid.uuid4())}}, status_code=201)

    monkeypatch.setattr(sam2_gateway, "forward_upload", held_upload)
    first = asyncio.create_task(
        _send(owner, "/api/ai/finetune/models/upload", b"w", workspace_id=ws)
    )
    for _ in range(200):
        if forwarded:
            break
        await asyncio.sleep(0.01)

    sam2 = await _send(owner, "/api/ai/finetune/models/upload", b"w", workspace_id=ws)
    yolo = await _send(owner, "/api/ai/detector/models/upload", b"w", workspace_id=ws)
    assert sam2.status_code == yolo.status_code == 409
    assert sam2.json()["detail"] == "A model you sent is still being uploaded."
    assert len(forwarded) == 1

    colleague = await make_user("Colleague")
    await add_member(owner, project["org"]["slug"], colleague, "manager")
    theirs = asyncio.create_task(
        _send(colleague, "/api/ai/finetune/models/upload", b"w", workspace_id=ws)
    )
    for _ in range(200):
        if len(forwarded) == 2:
            break
        await asyncio.sleep(0.01)
    assert forwarded == [owner.id, colleague.id]

    gate.set()
    assert (await first).status_code == 201
    assert (await theirs).status_code == 201
    after = await _send(owner, "/api/ai/finetune/models/upload", b"w", workspace_id=ws)
    assert after.status_code == 201
