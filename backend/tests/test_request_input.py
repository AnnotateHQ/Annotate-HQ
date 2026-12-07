"""Checks on request input before any route runs: NUL characters, lone surrogates and
JSON content types, and the wording of a 422."""

import pytest

from tests.helpers import PASSWORD

# Written as the bytes a client sends: a JSON escape, not a Python character,
# since no encoder will write a lone surrogate.
LONE_HIGH = b'{"name": "ab\\ud800cd"}'
LONE_LOW = b'{"name": "ab\\udc00cd"}'


async def _raw(client, method, path, token, body: bytes):
    return await client.request(
        method,
        path,
        content=body,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )


@pytest.fixture
async def every_kind(project, make_label):
    label = await make_label(project["owner"], project["ws"]["id"])
    return {**project, "label": label}


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("/api/auth/login", {"email": "x@example.com", "password": "a\u0000b"}),
        (
            "/api/auth/register",
            {"email": "nul@example.com", "password": "Nul!passw0rd\u0000x", "full_name": "N"},
        ),
        (
            "/api/auth/register",
            {"email": "nul2@example.com", "password": PASSWORD, "full_name": "a\u0000b"},
        ),
    ],
)
async def test_a_nul_character_is_a_422_before_any_route_runs(client, path, body):
    """PostgreSQL cannot store it and bcrypt refuses it, so it is refused before
    any route runs; otherwise every route taking text, sign-in included, would
    answer 500."""
    r = await client.post(path, json=body)
    assert r.status_code == 422, r.text
    assert "NUL" in r.json()["detail"]


async def test_nul_is_refused_in_names_and_the_address_but_its_spelling_is_not(make_user):
    owner = await make_user("Owner")
    r = await owner.post("/api/organizations", {"name": "a\u0000b", "slug": "nul-org"})
    assert r.status_code == 422
    assert (await owner.get("/api/organizations?q=%00")).status_code == 422
    # The text "\u0000" written out (a backslash, then u0000) is ordinary text.
    r = await owner.patch("/api/auth/me", {"full_name": "back\\u0000slash"})
    assert r.status_code == 200, r.text
    assert r.json()["full_name"] == "back\\u0000slash"


async def test_a_422_names_the_field_without_repeating_what_was_sent(client):
    r = await client.post("/api/auth/login", json={"email": "x@example.com", "password": "p" * 200})
    assert r.status_code == 422
    assert "p" * 200 not in r.text
    assert r.json()["detail"][0]["loc"] == ["body", "password"]
    # Text the JSON writer cannot encode (a lone surrogate) is a 422 too.
    r = await client.post(
        "/api/auth/register",
        content=(
            b'{"email": "s@example.com", "password": "' + PASSWORD.encode() + b'", '
            b'"full_name": "\\ud800 lone"}'
        ),
        headers={"Content-Type": "application/json"},
    )
    assert r.status_code == 422, r.text


@pytest.mark.parametrize(
    ("method", "path_of", "field"),
    [
        ("PATCH", lambda p: "/api/auth/me", "full_name"),
        ("PATCH", lambda p: f"/api/organizations/{p['org']['slug']}", "name"),
        ("PATCH", lambda p: f"/api/workspaces/{p['ws']['id']}", "name"),
        ("PATCH", lambda p: f"/api/datasets/{p['ds']['id']}", "name"),
        ("PATCH", lambda p: f"/api/samples/{p['sample']['id']}", "name"),
        ("PATCH", lambda p: f"/api/labels/{p['label']['id']}", "name"),
        ("POST", lambda p: f"/api/datasets?workspace_id={p['ws']['id']}", "name"),
    ],
)
async def test_half_a_surrogate_pair_is_a_422_on_every_route(
    client, every_kind, method, path_of, field
):
    """asyncpg refuses it ("surrogates not allowed"), which would be a 500 on
    six PATCH routes, so it is refused once, before any route runs, like the
    NUL character."""
    path, token = path_of(every_kind), every_kind["owner"].token
    for body in (LONE_HIGH, LONE_LOW):
        r = await _raw(client, method, path, token, body.replace(b'"name"', f'"{field}"'.encode()))
        assert r.status_code == 422, r.text
        assert r.json()["detail"] == (
            "Text contains an invalid character (an unpaired surrogate). Remove it and try again."
        )


async def test_a_whole_pair_and_the_text_of_an_escape_still_pass(client, project):
    owner, sid = project["owner"], project["sample"]["id"]
    # An emoji, written as JSON writes a character past U+FFFF.
    r = await _raw(
        client, "PATCH", f"/api/samples/{sid}", owner.token, b'{"name": "Clip \\ud83d\\ude00"}'
    )
    assert r.status_code == 200, r.text
    assert r.json()["name"] == "Clip \U0001f600"
    # A backslash, then the letters "ud800": text, not an escape.
    r = await _raw(client, "PATCH", f"/api/samples/{sid}", owner.token, b'{"name": "a\\\\ud800"}')
    assert r.status_code == 200, r.text
    assert r.json()["name"] == "a\\ud800"
    # Half a pair after an escaped backslash is an escape again.
    r = await _raw(client, "PATCH", f"/api/samples/{sid}", owner.token, b'{"name": "a\\\\\\ud800"}')
    assert r.status_code == 422


async def test_a_surrogate_in_its_raw_bytes_is_refused_too(client, project):
    """Python's JSON reader decodes a body with surrogatepass, so the three
    bytes of an encoded surrogate would reach the database as well."""
    r = await _raw(
        client,
        "PATCH",
        f"/api/samples/{project['sample']['id']}",
        project["owner"].token,
        b'{"name": "ab\xed\xa0\x80cd"}',
    )
    assert r.status_code == 422, r.text


@pytest.mark.parametrize(
    "ctype",
    ["application/vnd.api+json", "application/merge-patch+json", "Application/JSON; charset=utf-8"],
)
async def test_every_type_read_as_json_is_checked(client, project, ctype):
    """FastAPI reads any application/...+json body as JSON, so the check covers
    all of those types, not only "application/json"; otherwise a NUL or half a
    surrogate pair sent so would fail in the database with a 500."""
    owner, sid = project["owner"], project["sample"]["id"]
    # JSON escapes (a bytes literal keeps the backslash): half a pair, and NUL.
    for body in (rb'{"name": "ab\ud800cd"}', rb'{"name": "a\u0000b"}'):
        r = await client.request(
            "PATCH",
            f"/api/samples/{sid}",
            content=body,
            headers={"Authorization": f"Bearer {owner.token}", "Content-Type": ctype},
        )
        assert r.status_code == 422, (ctype, body, r.text)


async def test_a_name_too_long_is_reported_in_characters(project):
    """The message counts characters, not "items": pydantic would count the
    limit on an optional text field as a list's ("at most 300 items")."""
    owner, sid = project["owner"], project["sample"]["id"]
    r = await owner.patch(f"/api/samples/{sid}", {"name": "x" * 301})
    assert r.status_code == 422, r.text
    detail = str(r.json()["detail"])
    assert "character" in detail, detail
    assert "item" not in detail, detail


async def test_two_content_types_cannot_get_a_nul_past_the_check(client, project):
    owner, sid = project["owner"], project["sample"]["id"]
    r = await client.request(
        "PATCH",
        f"/api/samples/{sid}",
        content=rb'{"name": "a\u0000b"}',
        headers=[
            ("Authorization", f"Bearer {owner.token}"),
            ("Content-Type", "application/json"),
            ("Content-Type", "text/plain"),
        ],
    )
    assert r.status_code == 422, r.text


async def test_a_streaming_upload_labelled_as_json_is_not_read_by_the_nul_check():
    """The video and model uploads read their own body, of any size. The NUL
    check passes them on before reading anything, so a body labelled as JSON
    cannot make it keep gigabytes in memory."""
    from src.middleware import RejectNulMiddleware

    reads = 0
    seen: list[int] = []

    async def receive():
        nonlocal reads
        reads += 1
        return {"type": "http.request", "body": b"x" * 1024, "more_body": reads < 3}

    async def inner(scope, receive, send):
        seen.append(reads)

    for path in ("/api/media/abc/upload", "/api/ai/finetune/models/upload"):
        scope = {
            "type": "http",
            "method": "POST",
            "path": path,
            "query_string": b"",
            "headers": [(b"content-type", b"application/json")],
        }
        await RejectNulMiddleware(inner)(scope, receive, None)
    assert seen == [0, 0]
