from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.audit import audit, email_tag
from src.config import settings
from src.db.session import get_db
from src.dependencies import get_current_user, require_same_site
from src.models.user import User
from src.schemas.auth import (
    AuthStatusResponse,
    TokenResponse,
    UserLoginRequest,
    UserRegisterRequest,
)
from src.schemas.user import PasswordChangeRequest, UserResponse, UserUpdateRequest
from src.services import token_revocation
from src.services.auth_service import (
    EmailTaken,
    WeakPassword,
    authenticate_user,
    change_email,
    change_password,
    create_access_token,
    create_refresh_token,
    decode_token,
    get_user_by_id,
    is_new_email,
    issued_before_password_change,
    new_session_id,
    register_user,
)
from src.services.errors import Refusal
from src.services.reauth import confirm_password

router = APIRouter(prefix="/auth", tags=["auth"])

# Where the refresh token lives in a browser. Any script that runs on the page
# can read localStorage, and the refresh token is the credential that matters:
# it is valid for three days and renewed on every use. An HttpOnly cookie is
# the only browser storage that JavaScript cannot read. The other attributes
# each block one kind of attack:
#
#   __Host- prefix      (production) a browser accepts a cookie of this name
#                       only from this exact host, over HTTPS, with Path=/
#                       and no Domain. Nothing else can set or overwrite it:
#                       not a sibling subdomain (which may otherwise set a
#                       cookie for the whole parent domain), not plain http.
#                       Without it, a planted second cookie could sign the
#                       person into another account, or out in a loop;
#   Path                /api/auth in development, where the prefix is not
#                       used (it needs HTTPS). In production the prefix
#                       requires Path=/, so the cookie travels with every
#                       request to the site; the API reads it on the three
#                       auth routes only, and nothing logs cookies;
#   SameSite=Strict     the browser never attaches it to a request another
#                       site started, which is what makes CSRF a non-issue for
#                       the routes that read it (require_same_site is a
#                       second check);
#   Secure              HTTPS only, outside dev. The app is served over HTTPS
#                       in production (09-aws-step-by-step.md); a browser silently
#                       drops a Secure cookie set over plain http, so a
#                       production deploy without TLS signs everyone out at
#                       their first refresh rather than running sessions in
#                       the clear.
#
# The access token is kept in memory and sent as a Bearer header: it lives
# fifteen minutes, and keeping it out of cookies makes every data route immune
# to CSRF.
REFRESH_COOKIE = "annotatehq_refresh"
_REFRESH_COOKIE_PATH = "/api/auth"
HOST_REFRESH_COOKIE = "__Host-annotatehq_refresh"


def refresh_cookie_name() -> str:
    """The refresh cookie's name: the __Host- one in production."""
    return REFRESH_COOKIE if settings.debug else HOST_REFRESH_COOKIE


def _cookie_path() -> str:
    return _REFRESH_COOKIE_PATH if settings.debug else "/"


def _clear_plain_named_cookie(response: Response) -> None:
    """Delete the refresh cookie under its plain name in production.

    Production uses only the __Host- name, and never reads a cookie under the
    plain name (the one development uses); deleting such a cookie means it
    does not stay in the browser for up to three days."""
    if not settings.debug:
        response.delete_cookie(
            REFRESH_COOKIE,
            path=_REFRESH_COOKIE_PATH,
            httponly=True,
            secure=True,
            samesite="strict",
        )


def set_refresh_cookie(response: Response, refresh_token: str) -> None:
    response.set_cookie(
        refresh_cookie_name(),
        refresh_token,
        max_age=settings.refresh_token_expire_days * 24 * 60 * 60,
        path=_cookie_path(),
        httponly=True,
        secure=not settings.debug,
        samesite="strict",
    )
    _clear_plain_named_cookie(response)


def clear_refresh_cookie(response: Response) -> None:
    # Same attributes as when it was set, or the browser treats it as a
    # different cookie and keeps the original.
    response.delete_cookie(
        refresh_cookie_name(),
        path=_cookie_path(),
        httponly=True,
        secure=not settings.debug,
        samesite="strict",
    )
    _clear_plain_named_cookie(response)


def _refresh_payload(request: Request) -> dict | None:
    """Return the verified claims of the refresh cookie, or None when there is
    no usable one (absent, malformed, expired, or a token of the wrong kind).

    Two refresh cookies at once are refused. This app sets exactly one; a
    second can only come from a sibling subdomain, which may set a cookie for
    the whole parent domain (SameSite treats it as the same site). The cookie
    parser keeps the last of the two, which is the planted one, so the next
    refresh would sign the victim into the attacker's account, and their
    uploads and annotations would go there. Refusing both signs the person
    out instead. (In production the __Host- name already keeps such a cookie
    out; this check covers development and is a second line of defence.)
    """
    name = refresh_cookie_name()
    raw = ";".join(request.headers.getlist("cookie"))
    planted = sum(1 for part in raw.split(";") if part.strip().startswith(f"{name}="))
    if planted > 1:
        return None
    token = request.cookies.get(name)
    if not token:
        return None
    return decode_token(token, expected_type="refresh")


@router.get("/status", response_model=AuthStatusResponse)
async def auth_status():
    """Public endpoint: tells the frontend whether self-registration is open."""
    return {"registration_open": settings.allow_registration}


@router.post("/register", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
async def handle_register(
    body: UserRegisterRequest, db: AsyncSession = Depends(get_db, scope="function")
):
    if not settings.allow_registration:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Public registration is disabled. Contact an administrator.",
        )
    # A weak password is a bad request, as on every other route that sets one;
    # a taken email is a conflict.
    try:
        user = await register_user(db, body.email, body.password, body.full_name)
    except WeakPassword as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except EmailTaken as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    # Committed explicitly before the 201, so a login straight after
    # registering always finds the new account (get_db also commits before
    # the reply).
    await db.commit()
    audit("register", actor=user.id)
    return user


@router.post("/login", response_model=TokenResponse, dependencies=[Depends(require_same_site)])
async def handle_login(
    body: UserLoginRequest, response: Response, db: AsyncSession = Depends(get_db, scope="function")
):
    # Guarded by the same-site check although it reads no cookie, because it
    # sets one. Without the check another site could sign this browser into an
    # account the attacker chose (login CSRF), and whatever the person did next
    # would go to that account.
    user = await authenticate_user(db, body.email, body.password)
    if user is None:
        audit("login_failed", account=email_tag(body.email))
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password",
        )
    session_id = new_session_id()
    audit("login", actor=user.id, session=session_id)
    set_refresh_cookie(
        response, create_refresh_token(str(user.id), user.password_changed_at, session_id)
    )
    return TokenResponse(
        access_token=create_access_token(str(user.id), user.password_changed_at, session_id)
    )


@router.post("/refresh", response_model=TokenResponse, dependencies=[Depends(require_same_site)])
async def handle_refresh(
    request: Request, response: Response, db: AsyncSession = Depends(get_db, scope="function")
):
    """Exchange the refresh cookie for a new access token, rotating the cookie.

    No body: the browser presents the cookie by itself, and nothing else is
    accepted. A refresh token that could be sent from a script would be a
    refresh token a script could have stolen.
    """
    payload = _refresh_payload(request)
    if payload is None:
        raise Refusal(
            status.HTTP_401_UNAUTHORIZED,
            "Invalid or expired refresh token",
            error_codes.NOT_AUTHENTICATED,
        )
    try:
        revoked = await token_revocation.is_revoked(payload)
    except token_revocation.RevocationStoreUnavailable as exc:
        raise _revocation_store_down() from exc
    lost_reply: str | None = None
    if revoked:
        # The token was already rotated but its successor has never been
        # used, so the reply to that rotation was lost (see _SUCCESSOR_PREFIX
        # in token_revocation). The same successor is sent again.
        lost_reply = await token_revocation.unused_successor(payload, _jti_of)
        if lost_reply is not None:
            audit("refresh_lost_reply", actor=payload.get("sub"), session=payload.get("sid"))
        else:
            # The token was signed out or already used. A rotated token that
            # is presented again is what a stolen copy looks like, so the whole
            # session ends, including the newer token, since whoever has that
            # token may be the one who copied it.
            audit("refresh_revoked_token", actor=payload.get("sub"), session=payload.get("sid"))
            await _end_session(payload)
            raise Refusal(
                status.HTTP_401_UNAUTHORIZED,
                "Refresh token has been revoked",
                error_codes.NOT_AUTHENTICATED,
            )
    user = await get_user_by_id(db, payload["sub"])
    if user is None or not user.is_active:
        raise Refusal(
            status.HTTP_401_UNAUTHORIZED,
            "User not found or inactive",
            error_codes.NOT_AUTHENTICATED,
        )
    # Reject refresh tokens issued before the last password change, by the
    # same rule get_current_user applies to access tokens (see
    # issued_before_password_change): one rule, so a session the API accepts
    # is never thrown out at its next refresh.
    if issued_before_password_change(payload, user):
        raise Refusal(
            status.HTTP_401_UNAUTHORIZED,
            "Refresh token invalidated by password change",
            error_codes.NOT_AUTHENTICATED,
        )
    # Rotate: revoke the presented refresh token before issuing the new pair
    # so a stolen copy cannot be replayed. The revoke is an atomic "set if
    # absent", and only the request that sets it rotates: two requests
    # presenting the same token at the same instant both pass the lookup
    # above, but only one of them issues a new token.
    # The session id is kept; a token without one starts a new session here.
    session_id = payload.get("sid") or new_session_id()
    successor = lost_reply
    if successor is None:
        successor = create_refresh_token(str(user.id), user.password_changed_at, session_id)
        try:
            # If the same token was presented twice at once, the request that
            # did not rotate returns the token the other one issued.
            earlier = await token_revocation.rotate(payload, successor)
        except token_revocation.RevocationStoreUnavailable as exc:
            raise _revocation_store_down() from exc
        if earlier is not None:
            successor = earlier
    set_refresh_cookie(response, successor)
    return TokenResponse(
        access_token=create_access_token(str(user.id), user.password_changed_at, session_id)
    )


def _jti_of(token: str) -> str | None:
    payload = decode_token(token, expected_type="refresh")
    return payload.get("jti") if payload else None


async def _end_session(payload: dict) -> None:
    """End the presented token's session when a refresh is refused as a replay.

    The refresh is refused even if the revocation store cannot record this."""
    try:
        await token_revocation.revoke_session(payload)
    except token_revocation.RevocationStoreUnavailable:
        pass


def _revocation_store_down() -> HTTPException:
    """Return the error for a refresh that cannot be checked against the
    revocation list.

    Nothing is issued, so a signed-out token gains nothing from an outage.
    The answer is a 503 ("try again shortly") rather than a 401, because a
    401 tells the browser the session is over: a Redis restart would then
    sign out every active user and lose unsaved editor work."""
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Sign-in service briefly unavailable, please retry",
        headers={"Retry-After": "5"},
    )


@router.post(
    "/logout", status_code=status.HTTP_204_NO_CONTENT, dependencies=[Depends(require_same_site)]
)
async def handle_logout(request: Request) -> Response:
    """Revoke the refresh cookie and clear it from the browser.

    Idempotent: 204 with no cookie, an expired one, or rubbish. The clearing
    header goes on every reply, whatever else happens, because a script cannot
    delete an HttpOnly cookie and this reply is the browser's only way to drop
    it. If the revocation store is unreachable the reply is a 503 but still
    clears the cookie, so the device is signed out. The token itself is NOT
    revoked: every refresh is refused while the store is down (is_revoked fails
    closed), but once it is back, a copy taken before the sign-out works until
    it expires. Nothing retries the revocation, so the 503 message asks the
    person to sign in and out again once the service is back.
    """
    payload = _refresh_payload(request)
    response: Response = Response(status_code=status.HTTP_204_NO_CONTENT)
    if payload is not None:
        audit("logout", actor=payload.get("sub"), session=payload.get("sid"))
        try:
            await token_revocation.revoke_jti(payload)
            # Revoke the whole session too, so a copy of the cookie that was
            # rotated elsewhere (a newer token than this one) also stops working.
            await token_revocation.revoke_session(payload)
        except token_revocation.RevocationStoreUnavailable:
            response = JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={
                    "detail": (
                        "Signed out on this device, but the server could not end the "
                        "session. Sign in and out again shortly to end it everywhere."
                    )
                },
            )
    clear_refresh_cookie(response)
    return response


@router.get("/me", response_model=UserResponse)
async def handle_me(current_user: User = Depends(get_current_user)):
    return current_user


@router.patch("/me", response_model=UserResponse)
async def handle_update_me(
    body: UserUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    if body.full_name is not None:
        current_user.full_name = body.full_name
    email_changed = body.email is not None and is_new_email(current_user, body.email)
    if email_changed:
        if not await confirm_password(current_user, body.current_password):
            # A wrong password and a missing one get different messages, as in
            # the admin routes, so the person knows which mistake they made.
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=(
                    "Incorrect password. Your email was not changed."
                    if body.current_password
                    else "Changing your email requires your current password"
                ),
            )
        try:
            await change_email(db, current_user, body.email or "")
        except EmailTaken as exc:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    await db.commit()
    if email_changed:
        audit("email_changed", target=current_user.id)
    await db.refresh(current_user)
    return current_user


@router.post("/me/password", status_code=status.HTTP_204_NO_CONTENT)
async def handle_change_password(
    body: PasswordChangeRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    if not await confirm_password(current_user, body.current_password):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Current password is incorrect"
        )
    try:
        await change_password(current_user, body.new_password)
    except WeakPassword as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    await db.commit()
    audit("password_changed", target=current_user.id)
