"""Downloads named in any script (src/content_disposition.py)."""

from urllib.parse import unquote

import httpx
import pytest
from fastapi.responses import JSONResponse

from src.content_disposition import ascii_filename, attachment
from src.services import sam2_gateway

CJK_NAME = "肝臓モデル.zip"


def test_a_plain_name_is_sent_as_it_is():
    assert attachment("statistics.zip") == 'attachment; filename="statistics.zip"'


def test_a_name_in_another_script_goes_in_filename_star():
    value = attachment(CJK_NAME)
    value.encode("latin-1")  # what Starlette does with every header
    assert 'filename="download.zip"' in value
    star = value.split("filename*=UTF-8''", 1)[1]
    assert unquote(star) == CJK_NAME


@pytest.mark.parametrize(
    ("name", "plain"),
    [
        ("Modèle cœur.zip", "Modele cur.zip"),
        ("肝臓_v2.zip", "v2.zip"),
        ('a"b\\c.zip', "a_b_c.zip"),
        ("模型", "download"),
    ],
)
def test_the_ascii_stand_in(name, plain):
    assert ascii_filename(name) == plain


async def test_a_model_download_named_in_another_script(project, monkeypatch):
    """A fine-tuned model named in Japanese downloads under that name, with
    a header that stays Latin-1."""
    ws_id = project["ws"]["id"]
    model_id = "0a1b2c3d-0000-4000-8000-000000000002"

    async def fake_get(path, timeout=None):
        return JSONResponse(
            {"models": [{"model_id": model_id, "workspace_id": ws_id, "name": "肝臓モデル"}]}
        )

    async def fake_send_get(path, timeout, *, stream=False):
        return httpx.Response(200, content=b"PK\x03\x04")

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    monkeypatch.setattr(sam2_gateway, "_send_get", fake_send_get)

    r = await project["owner"].get(
        f"/api/ai/finetune/models/{model_id}/download?workspace_id={ws_id}"
    )

    assert r.status_code == 200, r.text
    assert r.content == b"PK\x03\x04"
    header = r.headers["content-disposition"]
    assert unquote(header.split("filename*=UTF-8''", 1)[1]) == CJK_NAME
