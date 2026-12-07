"""Who owns a SAM2 session.

The SAM2 service has no authentication of its own and is bound to loopback, so
the backend is the only thing standing between one user's segmentation session
and another's. A session id is a bearer capability: whoever presents it gets the
model state behind it, including the frames already pushed into it.

Ownership works by claim: the browser creates an id, and whoever presents an
unclaimed one first becomes its owner. An id that already has an owner is
refused to everyone else, in every mode. That is the property worth defending,
since the session contains the frames pushed into it.

The rules still differ between development and production where the ownership
store itself is concerned: production fails closed when Redis is unreachable,
development lets the request through so a missing Redis does not stop anyone
working. Only the development half is exercised by running the app locally, so
both halves are tested here. Production must still accept an id the server
never issued, since the browser creates it (see
test_an_unclaimed_session_is_claimed_not_refused).
"""

import pytest
from fastapi import HTTPException

from src.config import settings
from src.models.user import User
from src.services import sam2_gateway

OWNER_ID = "11111111-1111-1111-1111-111111111111"
OTHER_ID = "22222222-2222-2222-2222-222222222222"


class _FakeRedis:
    """Just enough Redis for the ownership check, plus a failure mode.

    ``set(nx=True)`` is modelled faithfully (it returns True only when the key
    was absent), because that atomicity is what stops two simultaneous first
    calls from both claiming one session.
    """

    def __init__(self, mapping: dict[str, str] | None = None, raises: bool = False):
        self._mapping = mapping or {}
        self._raises = raises
        self.leases: list[tuple[str, int]] = []

    async def expire(self, key: str, seconds: int):
        if self._raises:
            raise ConnectionError("redis is gone")
        self.leases.append((key, seconds))
        return True

    async def get(self, key: str):
        if self._raises:
            raise ConnectionError("redis is gone")
        return self._mapping.get(key)

    async def set(self, key: str, value: str, ex: int | None = None, nx: bool = False):
        if self._raises:
            raise ConnectionError("redis is gone")
        if nx and key in self._mapping:
            return None
        self._mapping[key] = value
        return True


def _user(uid: str = OWNER_ID) -> User:
    return User(id=uid, email="u@example.com", full_name="U", hashed_password="x")


def _store(**sessions: str) -> _FakeRedis:
    # The module's own prefix, not a copy of it: a test that hardcodes the key
    # format would pass while looking up nothing if the format changed.
    return _FakeRedis({f"{sam2_gateway._SESSION_KEY_PREFIX}{k}": v for k, v in sessions.items()})


@pytest.fixture
def redis_returns(monkeypatch):
    """Point the gateway at a stand-in ownership store."""

    def _install(fake):
        async def _get():
            return fake

        monkeypatch.setattr(sam2_gateway, "get_session_redis", _get)

    return _install


@pytest.fixture
def production(monkeypatch):
    monkeypatch.setattr(settings, "debug", False)


@pytest.fixture
def development(monkeypatch):
    monkeypatch.setattr(settings, "debug", True)


# ── The rule in every mode ──


@pytest.mark.parametrize("mode", ["production", "development"])
async def test_another_users_session_is_always_refused(mode, request, redis_returns):
    """The actual security property, and the one case with no dev exemption.

    Taking over a session would hand over the model state built from someone
    else's frames, so this must not soften in development.
    """
    request.getfixturevalue(mode)
    redis_returns(_store(abc=OTHER_ID))
    with pytest.raises(HTTPException) as exc:
        await sam2_gateway.assert_session_owner("abc", _user(OWNER_ID))
    assert exc.value.status_code == 403


@pytest.mark.parametrize("mode", ["production", "development"])
async def test_your_own_session_is_allowed(mode, request, redis_returns):
    request.getfixturevalue(mode)
    redis_returns(_store(abc=OWNER_ID))
    await sam2_gateway.assert_session_owner("abc", _user(OWNER_ID))  # no raise


async def test_using_your_session_renews_its_lease(production, redis_returns):
    """The claim lasts an hour from the LAST use, not from the first.

    A fixed hour would let a long working session lapse in the middle, and the
    next person to name the id would be handed it.
    """
    store = _store(abc=OWNER_ID)
    redis_returns(store)
    await sam2_gateway.assert_session_owner("abc", _user(OWNER_ID))
    key = f"{sam2_gateway._SESSION_KEY_PREFIX}abc"
    assert store.leases == [(key, sam2_gateway._SESSION_TTL_SECONDS)]


async def test_a_refused_caller_does_not_renew_someone_elses_lease(production, redis_returns):
    store = _store(abc=OTHER_ID)
    redis_returns(store)
    with pytest.raises(HTTPException):
        await sam2_gateway.assert_session_owner("abc", _user(OWNER_ID))
    assert store.leases == []


@pytest.mark.parametrize("mode", ["production", "development"])
async def test_no_session_id_is_not_a_session_to_own(mode, request, redis_returns):
    """The first call of a flow has no session yet; it must not be refused."""
    request.getfixturevalue(mode)
    redis_returns(_store())
    await sam2_gateway.assert_session_owner(None, _user())
    await sam2_gateway.assert_session_owner("", _user())


# ── Where the two modes deliberately part ways ──


@pytest.mark.parametrize("mode", ["production", "development"])
async def test_an_unclaimed_session_is_claimed_not_refused(mode, request, redis_returns):
    """The first call of a segmentation.

    The editor creates the session id in the browser and sends it on its first
    /segment call. Requiring ids to be registered beforehand would answer that
    call with a 404, so no session would ever be created and the next call
    would get a 404 too: AI segmentation would be impossible in production
    while working in development, where debug=True skips this check. So the
    case is tested in both modes.
    """
    request.getfixturevalue(mode)
    store = _store()
    redis_returns(store)
    await sam2_gateway.assert_session_owner("freshly-minted", _user(OWNER_ID))  # no raise
    # And it is now ours, so a second user cannot take it.
    assert store._mapping[f"{sam2_gateway._SESSION_KEY_PREFIX}freshly-minted"] == OWNER_ID


async def test_claiming_does_not_let_you_steal(production, redis_returns):
    """Only an id that has no owner can be claimed.

    This is the line between "convenient" and "broken": the moment an id has an
    owner, the claim must lose to it.
    """
    store = _store(taken=OTHER_ID)
    redis_returns(store)
    with pytest.raises(HTTPException) as exc:
        await sam2_gateway.assert_session_owner("taken", _user(OWNER_ID))
    assert exc.value.status_code == 403
    # Unchanged: a refused claim must not overwrite the real owner.
    assert store._mapping[f"{sam2_gateway._SESSION_KEY_PREFIX}taken"] == OTHER_ID


async def test_development_allows_an_unregistered_session(development, redis_returns):
    """So a developer without Redis can still segment."""
    redis_returns(_store())
    await sam2_gateway.assert_session_owner("never-minted", _user())  # no raise


async def test_production_refuses_when_the_store_is_missing(production, monkeypatch):
    """No ownership store means no way to tell sessions apart: fail closed."""

    async def _none():
        return None

    monkeypatch.setattr(sam2_gateway, "get_session_redis", _none)
    with pytest.raises(HTTPException) as exc:
        await sam2_gateway.assert_session_owner("abc", _user())
    assert exc.value.status_code == 503


async def test_development_continues_without_a_store(development, monkeypatch):
    async def _none():
        return None

    monkeypatch.setattr(sam2_gateway, "get_session_redis", _none)
    await sam2_gateway.assert_session_owner("abc", _user())  # no raise


async def test_production_refuses_when_the_store_errors(production, redis_returns):
    """A store that answers with an exception is no more trustworthy than none."""
    redis_returns(_FakeRedis(raises=True))
    with pytest.raises(HTTPException) as exc:
        await sam2_gateway.assert_session_owner("abc", _user())
    assert exc.value.status_code == 503


async def test_development_continues_when_the_store_errors(development, redis_returns):
    redis_returns(_FakeRedis(raises=True))
    await sam2_gateway.assert_session_owner("abc", _user())  # no raise


# ── Binding ──


async def test_binding_never_breaks_the_request_it_serves(monkeypatch):
    """Recording ownership is best-effort; losing Redis must not fail a segment.

    The call that mints a session has already done the expensive work by the
    time this runs, so an exception here would throw away a real result over
    bookkeeping.
    """

    class _Failing:
        async def set(self, *_a, **_kw):
            raise ConnectionError("redis is gone")

    async def _failing():
        return _Failing()

    monkeypatch.setattr(sam2_gateway, "get_session_redis", _failing)
    await sam2_gateway.bind_session("abc", OWNER_ID)  # no raise


async def test_binding_without_a_session_id_is_a_no_op(monkeypatch):
    async def _boom():  # must not even be consulted
        raise AssertionError("should not reach the store")

    monkeypatch.setattr(sam2_gateway, "get_session_redis", _boom)
    await sam2_gateway.bind_session("", OWNER_ID)
