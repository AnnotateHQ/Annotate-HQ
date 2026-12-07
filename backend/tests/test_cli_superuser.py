"""create-superuser looks the account up before it asks for a password.

- For an existing administrator it reports that the account already is one,
  and --reset-password sets a new password.
- An ordinary account is promoted without being asked for a password, and the
  command reports that its password is unchanged.
- --reset-password for an address no account uses creates nothing.
- With no terminal and no password given, it says so plainly and creates
  nothing, rather than ending in a traceback.
"""

import pytest
from sqlalchemy import select

from src import cli
from src.db.engine import async_session_factory
from src.models.user import User
from src.services.auth_service import WeakPassword
from tests.helpers import PASSWORD

NEW = "Brand-new-Pass9"


@pytest.fixture
def factory(client):
    """Sessions on the test database, which the command works on too."""
    return async_session_factory


def asked_for(answer=NEW):
    calls: list[int] = []

    def ask() -> str:
        calls.append(1)
        return answer

    return ask, calls


async def _signs_in(client, email, password) -> bool:
    r = await client.post("/api/auth/login", json={"email": email, "password": password})
    return r.status_code == 200


async def test_an_administrator_is_told_so_and_not_asked_for_a_password(
    client, superuser, factory, capsys
):
    ask, calls = asked_for()
    await cli._create_superuser(superuser.email, "Admin", ask)
    assert calls == []
    out = capsys.readouterr().out
    assert "already a platform administrator" in out
    assert "--reset-password" in out
    assert await _signs_in(client, superuser.email, PASSWORD)


async def test_reset_password_gives_an_administrator_a_new_password(
    client, superuser, factory, capsys
):
    ask, calls = asked_for()
    await cli._create_superuser(superuser.email, "Admin", ask, reset_password=True)
    assert calls == [1]
    assert "New password set" in capsys.readouterr().out
    assert await _signs_in(client, superuser.email, NEW)
    assert not await _signs_in(client, superuser.email, PASSWORD)


async def test_reset_password_refuses_a_weak_one(client, superuser, factory):
    ask, _ = asked_for("weak")
    with pytest.raises(WeakPassword):
        await cli._create_superuser(superuser.email, "Admin", ask, reset_password=True)
    assert await _signs_in(client, superuser.email, PASSWORD)


async def test_an_ordinary_account_is_promoted_without_a_password(
    client, make_user, factory, capsys
):
    person = await make_user("Person")
    ask, calls = asked_for()
    await cli._create_superuser(person.email, "Admin", ask)
    assert calls == []
    assert "password is unchanged" in capsys.readouterr().out
    async with factory() as db:
        user = (await db.execute(select(User).where(User.email == person.email))).scalar_one()
        assert user.is_superuser
    assert await _signs_in(client, person.email, PASSWORD)


async def test_a_new_administrator_is_asked_for_a_password(client, factory, capsys):
    ask, calls = asked_for()
    await cli._create_superuser("new-admin@example.com", "Admin", ask)
    assert calls == [1]
    assert "created successfully" in capsys.readouterr().out
    assert await _signs_in(client, "new-admin@example.com", NEW)


async def test_reset_password_for_an_unknown_address_makes_no_account(client, factory):
    """--reset-password with a mistyped address asks for no password and does
    not create a second platform administrator under that address."""
    ask, calls = asked_for()
    with pytest.raises(ValueError, match="No account uses"):
        await cli._create_superuser("typo-admin@example.com", "Admin", ask, reset_password=True)
    assert calls == []
    async with factory() as session:
        found = await session.execute(select(User).where(User.email == "typo-admin@example.com"))
        assert found.scalar_one_or_none() is None


async def test_what_the_command_does_is_in_the_audit_log(client, factory, caplog):
    caplog.set_level("INFO", logger="annotatehq.audit")
    ask, _ = asked_for()
    await cli._create_superuser("audited-admin@example.com", "Admin", ask)
    await cli._create_superuser("audited-admin@example.com", "Admin", ask, reset_password=True)
    events = [m.split()[0] for m in caplog.messages if m.startswith("audit=")]
    assert events == ["audit=cli_superuser_created", "audit=cli_password_reset"]
    assert all("actor=cli" in m for m in caplog.messages if m.startswith("audit="))


# ── Addresses the login form refuses ──


@pytest.mark.parametrize("email", ["admin@corp.local", "admin@example.test", "not-an-address"])
async def test_no_administrator_is_made_with_an_address_sign_in_refuses(email):
    """The login form refuses some addresses, such as admin@example.test (a
    reserved name), so the command refuses them first and setup asks again.
    Otherwise it would make an administrator nobody could ever sign in as."""
    from src import cli

    with pytest.raises(ValueError, match="cannot be used to sign in"):
        await cli._create_superuser(email, "Admin", "Abcdefgh1234")


def test_an_ordinary_address_is_taken_for_the_administrator():
    from src import cli

    cli._check_email("admin@example.com")


def _no_terminal(prompt: str = "") -> str:
    raise EOFError


async def test_no_password_without_a_terminal_is_a_plain_error(client, factory, monkeypatch):
    monkeypatch.setattr(cli.getpass, "getpass", _no_terminal)
    with pytest.raises(ValueError, match="No password was given"):
        await cli._create_superuser("no-terminal@example.com", "Admin", cli._prompt_password)
    async with factory() as session:
        found = await session.execute(select(User).where(User.email == "no-terminal@example.com"))
        assert found.scalar_one_or_none() is None
