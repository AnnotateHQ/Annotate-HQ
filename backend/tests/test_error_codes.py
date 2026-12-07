"""The code each refusal a client acts on gives next to its message
({"detail": ..., "code": ...}), which clients read instead of the wording.

The codes of a few refusals are checked next to the rest of their behaviour:
password_required (test_role_grants.py), already_processing
(test_media_failure_paths.py), sample_in_review and sample_approved
(test_samples_workflow.py), stale_save (test_save_from_a_stale_tab.py),
label_gone (test_annotations_validation.py), label_kind_changed
(test_text_annotations.py), model_not_found (test_ai_routes.py,
test_detection.py), server_busy (test_server_busy.py), and the AI service's
codes (test_sam2_gateway.py, test_tracking_ai.py).
"""

import json
import uuid

import pytest

from src import error_codes
from src.main import refused
from src.services.errors import Refusal, ServiceRefused
from tests.helpers import PASSWORD


def _code(r) -> str | None:
    return r.json().get("code")


# ── Sessions ──


async def test_a_read_without_a_session_says_not_authenticated(client):
    r = await client.get("/api/organizations")
    assert r.status_code == 401
    assert r.json() == {"detail": "Not authenticated", "code": "not_authenticated"}


async def test_a_write_without_a_session_says_not_authenticated(client):
    r = await client.post("/api/organizations", json={"name": "A", "slug": "a"})
    assert r.status_code == 401
    assert r.json() == {"detail": "Not authenticated", "code": "not_authenticated"}


async def test_an_invalid_token_says_not_authenticated(client):
    r = await client.get("/api/organizations", headers={"Authorization": "Bearer not-a-token"})
    assert r.status_code == 401
    assert r.json() == {"detail": "Invalid or expired token", "code": "not_authenticated"}


async def test_a_refresh_without_its_cookie_says_not_authenticated(client):
    r = await client.post("/api/auth/refresh")
    assert r.status_code == 401
    assert _code(r) == "not_authenticated"


async def test_a_wrong_password_at_sign_in_has_no_code(client, make_user):
    user = await make_user("Signer")
    r = await client.post(
        "/api/auth/login", json={"email": user.email, "password": "Wrong!passw0rd123"}
    )
    assert r.status_code == 401
    assert r.json() == {"detail": "Invalid email or password"}


# ── Organizations and roles ──


async def test_someone_from_elsewhere_is_told_not_member(project, make_user):
    outsider = await make_user("Outsider")
    for r in (
        await outsider.get(f"/api/organizations/{project['org']['slug']}"),
        await outsider.get(f"/api/workspaces/{project['ws']['id']}"),
        await outsider.get(f"/api/workspaces?organization_id={project['org']['id']}"),
    ):
        assert r.status_code == 403, r.text
        assert r.json() == {"detail": "Not a member of this organization", "code": "not_member"}


async def test_a_role_too_low_says_insufficient_role(project, make_user, add_member):
    owner, slug = project["owner"], project["org"]["slug"]
    annotator = await make_user("Annotator")
    await add_member(owner, slug, annotator, "annotator")
    members = (await owner.get(f"/api/organizations/{slug}")).json()["members"]
    r = await annotator.patch(
        f"/api/organizations/{slug}/members/{members[0]['id']}", {"role": "annotator"}
    )
    assert r.status_code == 403
    assert r.json() == {"detail": "Insufficient permissions", "code": "insufficient_role"}
    r = await annotator.post(f"/api/datasets?workspace_id={project['ws']['id']}", {"name": "D"})
    assert r.status_code == 403
    assert _code(r) == "insufficient_role"


async def test_an_owner_only_action_says_owner_only(project, make_user, add_member):
    owner, slug = project["owner"], project["org"]["slug"]
    admin = await make_user("Admin")
    await add_member(owner, slug, admin, "admin")
    r = await admin.delete(f"/api/organizations/{slug}", json={"password": PASSWORD})
    assert r.status_code == 403
    assert r.json() == {
        "detail": "Only the owner can delete the organization",
        "code": "owner_only",
    }


async def test_an_admin_action_without_the_password_says_password_required(superuser, project):
    slug = project["org"]["slug"]
    r = await superuser.post(
        f"/api/admin/organizations/{slug}/members", {"user_id": project["owner"].id}
    )
    assert r.status_code == 403
    assert _code(r) == "password_required"
    r = await superuser.post(
        f"/api/admin/organizations/{slug}/members",
        {"user_id": project["owner"].id, "admin_password": "Wrong!passw0rd123"},
    )
    assert r.status_code == 403
    assert "code" not in r.json()


async def test_something_that_does_not_exist_says_which(project, superuser):
    owner = project["owner"]
    nowhere = uuid.uuid4()
    for r, code in (
        (await owner.get("/api/organizations/no-such-org"), "organization_not_found"),
        (await owner.get(f"/api/workspaces/{nowhere}"), "workspace_not_found"),
        (await owner.get(f"/api/datasets/{nowhere}"), "dataset_not_found"),
        (
            await superuser.delete(
                "/api/admin/organizations/no-such-org", json={"admin_password": PASSWORD}
            ),
            "organization_not_found",
        ),
    ):
        assert r.status_code == 404, r.text
        assert _code(r) == code


# ── Validation ──


@pytest.mark.parametrize(
    ("email", "code"),
    [
        ("a..b@example.com", "email_double_dot"),
        (".a@example.com", "email_edge_dot"),
        ("a.@example.com", "email_edge_dot"),
        ("a@example.test", "email_reserved"),
        ("a@" + "b" * 250 + ".com", "email_too_long"),
        ("nope", "email_invalid"),
        ("a@.example.com", "email_invalid"),
    ],
)
async def test_an_email_refused_says_why_with_a_code(client, email, code):
    """The reasons come from email-validator itself, so a change in its
    wording fails here rather than in the browser."""
    r = await client.post(
        "/api/auth/register", json={"email": email, "password": PASSWORD, "full_name": "A"}
    )
    assert r.status_code == 422
    (entry,) = [e for e in r.json()["detail"] if e["loc"][-1] == "email"]
    assert entry["code"] == code
    assert entry["type"] == "value_error"


async def test_other_validation_errors_have_no_code(client):
    r = await client.post("/api/auth/register", json={"email": "a@example.com"})
    assert r.status_code == 422
    assert all("code" not in e for e in r.json()["detail"])


# ── The handler ──


async def test_a_service_refusal_is_answered_with_its_code_or_without_one():
    with_code = await refused(None, ServiceRefused("Taken.", 409, error_codes.SAMPLE_IN_REVIEW))
    assert with_code.status_code == 409
    assert json.loads(with_code.body) == {"detail": "Taken.", "code": "sample_in_review"}
    without = await refused(None, ServiceRefused("No.", 400))
    assert json.loads(without.body) == {"detail": "No."}


async def test_a_refusal_keeps_its_headers():
    reply = await refused(
        None, Refusal(503, "Busy.", error_codes.AI_BUSY, headers={"Retry-After": "5"})
    )
    assert reply.status_code == 503
    assert reply.headers["Retry-After"] == "5"
    assert json.loads(reply.body) == {"detail": "Busy.", "code": "ai_busy"}


def test_every_code_is_a_short_lowercase_word_defined_once():
    values = [v for k, v in vars(error_codes).items() if k.isupper()]
    assert len(values) == len(set(values))
    assert all(v.replace("_", "").isalpha() and v == v.lower() for v in values)
