"""A worker whose database connections are all in use answers that it is busy.

With a hundred people at once on one worker, a request can wait 30 s for a
connection, on any route, a save among them. It then gets a 503 saying the
server is busy and nothing was changed, not a 500 "Internal server error".
"""

from sqlalchemy.exc import TimeoutError as PoolTimeout

from src.services import annotation_service


async def test_no_free_connection_is_a_503_saying_busy(project, monkeypatch):
    async def busy(*_args, **_kwargs):
        raise PoolTimeout("QueuePool limit of size 8 overflow 7 reached, connection timed out")

    monkeypatch.setattr(annotation_service, "list_annotations_json", busy)
    r = await project["owner"].get(f"/api/annotations?sample_id={project['sample']['id']}")
    assert r.status_code == 503
    assert r.headers["retry-after"] == "5"
    assert r.json() == {
        "detail": "The server is busy. Nothing was changed: try again in a moment.",
        "code": "server_busy",
    }
