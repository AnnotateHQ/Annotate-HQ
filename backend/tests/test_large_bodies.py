"""Large request bodies: nginx's token check before one is read, one large body
at a time per process, and the size a save may have."""

import asyncio
import uuid


async def test_a_body_over_64_mb_waits_for_the_one_slot_per_process(project, monkeypatch):
    """Each such body costs about four times its size while parsed; one at a
    time per process keeps the four processes inside the memory ceiling."""
    from src.middleware import EarlyAuthMiddleware

    monkeypatch.setattr(EarlyAuthMiddleware, "_LARGE_BODY_WAIT_SECONDS", 0.2)
    monkeypatch.setattr(EarlyAuthMiddleware, "_huge_body_slots", asyncio.Semaphore(0))
    owner = project["owner"]
    big = str(65 * 1024 * 1024)
    r = await owner._client.post(
        "/api/ai/finetune/start",
        content=b"{}",
        headers={**owner._h, "Content-Type": "application/json", "Content-Length": big},
    )
    assert r.status_code == 503, r.text
    # Not above 256 MB at all.
    r = await owner._client.post(
        "/api/ai/video/init",
        content=b"{}",
        headers={
            **owner._h,
            "Content-Type": "application/json",
            "Content-Length": str(257 * 1024 * 1024),
        },
    )
    assert r.status_code == 413, r.text


async def test_the_token_check_nginx_asks_before_a_large_body(project, client):
    """nginx asks this before reading a save, a frame or a training set
    (auth_request): only a valid access token passes, and nothing is read
    from the database, so it costs the API almost nothing."""
    from src.services.auth_service import create_refresh_token

    owner = project["owner"]
    url = "/api/internal/token-check"
    r = await owner._client.get(url, headers=owner._h)
    assert r.status_code == 204
    # The account, which nginx counts each account's large bodies by.
    assert r.headers["X-AnnotateHQ-Account"] == owner.id
    assert (await client.get(url)).status_code == 401
    assert (await client.get(url, headers={"Authorization": "Bearer nonsense"})).status_code == 401
    assert (await client.get(url, headers={"Authorization": "Basic abc"})).status_code == 401
    # A refresh token is not an access token.
    refresh = create_refresh_token(str(uuid.uuid4()))
    r = await client.get(url, headers={"Authorization": f"Bearer {refresh}"})
    assert r.status_code == 401


async def test_a_large_imported_save_is_not_refused_for_its_size(project):
    """A COCO import keeps full-precision coordinates, so 5,000 detailed
    polygons need about 40 MB: a 40 MB save is accepted, 49 MB is refused."""
    owner, sid = project["owner"], project["sample"]["id"]
    headers = {**owner._h, "Content-Type": "application/json"}
    r = await owner._client.put(
        f"/api/annotations/save/{sid}",
        content=b'{"annotations": []}',
        headers={**headers, "Content-Length": str(40 * 1024 * 1024)},
    )
    assert r.status_code != 413, r.text
    r = await owner._client.put(
        f"/api/annotations/save/{sid}",
        content=b'{"annotations": []}',
        headers={**headers, "Content-Length": str(49 * 1024 * 1024)},
    )
    assert r.status_code == 413, r.text


async def test_one_account_sends_one_large_body_at_a_time_and_others_are_not_held_up(
    project, make_user, monkeypatch
):
    """A slow sender keeps its slot while its body arrives. Each account has
    one such slot per process, so it delays only its own next large save,
    not other people's."""
    from src.middleware import EarlyAuthMiddleware

    monkeypatch.setattr(EarlyAuthMiddleware, "_LARGE_BODY_WAIT_SECONDS", 0.2)
    owner, sid = project["owner"], project["sample"]["id"]
    other = await make_user("Other")
    large = str(2 * 1024 * 1024)

    async def save(member):
        return await member._client.put(
            f"/api/annotations/save/{sid}",
            content=b'{"annotations": []}',
            headers={**member._h, "Content-Type": "application/json", "Content-Length": large},
        )

    # The owner's slow body is still arriving.
    slot = EarlyAuthMiddleware._account_slot(owner.id)
    await slot.acquire()
    try:
        r = await save(owner)
        assert r.status_code == 503, r.text
        # Another account is not held up (it is refused for not being a member).
        assert (await save(other)).status_code == 403
    finally:
        slot.release()
        EarlyAuthMiddleware._account_slot_done(owner.id)
    assert EarlyAuthMiddleware._account_slots == {}
    assert EarlyAuthMiddleware._account_requests == {}


async def test_a_body_with_transfer_encoding_counts_as_of_unstated_length(project, client):
    """Its length is what its chunks say, not what Content-Length says (RFC
    9112, 6.3), so it is refused like any body of unstated length."""
    owner = project["owner"]
    both = {"Content-Type": "application/json", "Content-Length": "2"}
    both["Transfer-Encoding"] = "chunked"
    r = await owner._client.put(
        f"/api/annotations/save/{project['sample']['id']}",
        content=b"{}",
        headers={**owner._h, **both},
    )
    assert r.status_code == 413, r.text
    r = await client.post("/api/auth/login", content=b"{}", headers=both)
    assert r.status_code == 413, r.text
