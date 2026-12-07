"""Names are cleaned before they are checked, but keep the joiners that change
what is drawn.

A zero-width joiner is kept between two emoji or symbols: the health-worker
emoji is a woman, a joiner and the staff of Aesculapius, and without the
joiner it falls apart into a woman beside a medical symbol (a family emoji
into three faces). Either joiner is kept between two letters of a script
whose letters join, since a Persian word typed with its non-joiner is
otherwise respelled. Anywhere else (Latin, Greek or Cyrillic text, where a
joiner shows nothing and would make look-alike names) it is removed, with the
other invisible characters.
"""

import pytest

from src.schemas.common import clean_text


def _chars(*codes: int) -> str:
    return "".join(map(chr, codes))


ZWJ, ZWNJ, ZWSP = _chars(0x200D), _chars(0x200C), _chars(0x200B)
WOMAN, MAN, GIRL = _chars(0x1F469), _chars(0x1F468), _chars(0x1F467)
HEALTH_WORKER = WOMAN + ZWJ + _chars(0x2695, 0xFE0F)
FAMILY = ZWJ.join([MAN, WOMAN, GIRL])
PERSIAN = _chars(0x645, 0x6CC) + ZWNJ + _chars(0x62E, 0x648, 0x627, 0x647, 0x645)
# Two Cyrillic letters, then two more: they do not join.
CYRILLIC_A, CYRILLIC_B = _chars(0x41B, 0x438), _chars(0x441, 0x430)


@pytest.mark.parametrize("name", [f"Dr {HEALTH_WORKER} {PERSIAN}", FAMILY * 3, PERSIAN])
def test_a_joiner_that_changes_what_is_drawn_is_kept(name):
    assert clean_text(name) == name


@pytest.mark.parametrize(
    ("name", "stored"),
    [
        ("Li" + ZWNJ + "ver", "Liver"),
        ("Li" + ZWJ + "ver", "Liver"),
        # The same look-alike risk as in Latin.
        (CYRILLIC_A + ZWNJ + CYRILLIC_B, CYRILLIC_A + CYRILLIC_B),
        ("a" + ZWJ + WOMAN, "a" + WOMAN),
        (WOMAN + ZWJ + "a", WOMAN + "a"),
        (ZWJ + "Liver" + ZWNJ, "Liver"),
        ("Li" + ZWSP + "ver", "Liver"),
        (ZWJ + ZWNJ, ""),
    ],
)
def test_any_other_joiner_is_still_removed(name, stored):
    assert clean_text(name) == stored


async def test_a_dataset_name_keeps_its_emoji_and_its_persian(project):
    owner, ws = project["owner"], project["ws"]["id"]
    name = f"Dr {HEALTH_WORKER} {PERSIAN}"
    r = await owner.post(f"/api/datasets?workspace_id={ws}", {"name": name})
    assert r.status_code == 201, r.text
    assert r.json()["name"] == name


# ── Names are cleaned before they are checked ──


async def test_names_are_stored_without_invisible_or_reordering_characters(make_user):
    owner = await make_user("Owner")
    r = await owner.patch("/api/auth/me", {"full_name": "  Ann​ ‮Lee‬  "})
    assert r.status_code == 200, r.text
    assert r.json()["full_name"] == "Ann Lee"
    for blank in ("   ", "​​", "\t\n", "‮"):
        r = await owner.patch("/api/auth/me", {"full_name": blank})
        assert r.status_code == 422, blank


async def test_one_name_spelled_two_ways_is_stored_one_way(project, make_label):
    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"], name="Piéton")
    assert label["name"] == "Piéton"


@pytest.mark.parametrize(
    ("path_of", "body"),
    [
        (lambda p: f"/api/datasets?workspace_id={p['ws']['id']}", {"name": "​​"}),
        (lambda p: f"/api/samples?dataset_id={p['ds']['id']}", {"name": "   "}),
        (
            lambda p: f"/api/workspaces?organization_id={p['org']['id']}",
            {"name": "⁦⁩", "slug": "blank-ws"},
        ),
    ],
)
async def test_a_name_empty_once_cleaned_is_refused(project, path_of, body):
    r = await project["owner"].post(path_of(project), body)
    assert r.status_code == 422, r.text


# ── A name is on one line ──


@pytest.mark.parametrize(
    "name", ["Liver\nsegment", "Liver\tsegment", "Liver\r\nsegment", "A" + chr(0x2028) + "B"]
)
async def test_a_name_with_a_line_break_or_a_tab_is_refused(project, make_label, name):
    owner, ws = project["owner"], project["ws"]["id"]
    for path, body in [
        (f"/api/datasets?workspace_id={ws}", {"name": name}),
        (f"/api/samples?dataset_id={project['ds']['id']}", {"name": name}),
        ("/api/labels", {"workspace_id": ws, "name": name, "color": "#ff0000"}),
    ]:
        r = await owner.post(path, body)
        assert r.status_code == 422, (path, r.text)
        assert "line breaks or tabs" in r.text
    label = await make_label(owner, ws, name="Liver")
    r = await owner.patch(f"/api/labels/{label['id']}", {"name": name})
    assert r.status_code == 422, r.text
    r = await owner.patch("/api/auth/me", {"full_name": name})
    assert r.status_code == 422, r.text


async def test_a_description_keeps_its_line_breaks(project):
    owner, ws = project["owner"], project["ws"]["id"]
    r = await owner.post(
        f"/api/datasets?workspace_id={ws}", {"name": "Scans", "description": "First\nSecond"}
    )
    assert r.status_code == 201, r.text
    assert r.json()["description"] == "First\nSecond"


def test_stored_names_passed_on_are_put_on_one_line():
    """A sample's name sent with a training was saved before names were
    refused with line breaks: it is passed on with spaces instead."""
    from src.schemas.ai import FineTuneStartRequest

    req = FineTuneStartRequest(
        images=["aGVsbG8="] * 2,
        masks=["aGVsbG8="] * 2,
        name="Model",
        label_name="Liver\nold",
        workspace_id="00000000-0000-4000-8000-000000000001",
        samples=["Case\n\t12", "Case 13"],
    )
    assert req.label_name == "Liver old"
    assert req.samples == ["Case 12", "Case 13"]
