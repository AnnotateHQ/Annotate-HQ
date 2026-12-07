"""
CLI utilities for Annotate HQ.

Usage:
    python -m src.cli create-superuser --email admin@example.com --name "Admin"
    python -m src.cli create-superuser --email admin@example.com --reset-password
"""

import argparse
import asyncio
import getpass
import os
import sys
from collections.abc import Callable
from datetime import UTC, datetime

from pydantic import EmailStr, TypeAdapter, ValidationError
from sqlalchemy import select

from src.audit import audit
from src.config import settings
from src.db.engine import async_session_factory, engine
from src.middleware import configure_logging
from src.models.user import User
from src.services.auth_service import hash_password, validate_password_strength


def _check_email(email: str) -> None:
    """Refuse an address that sign-in would refuse (the same check as the
    login form), since an account made with it could never be signed in to.
    That covers the reserved names, such as an address ending in .local or
    .test."""
    try:
        TypeAdapter(EmailStr).validate_python(email)
    except ValidationError:
        raise ValueError(
            f"'{email}' cannot be used to sign in. Use an ordinary email address."
        ) from None


async def _create_superuser(
    email: str,
    full_name: str,
    password: str | Callable[[], str],
    *,
    create_only: bool = False,
    reset_password: bool = False,
) -> None:
    """Create a platform administrator, or promote an ordinary account.

    ``password`` may be a function that prompts for it. It is then called
    only when the password will be used (a new account, or
    ``reset_password``), so nobody is asked for a password that would be
    ignored."""

    def _password() -> str:
        return password() if callable(password) else password

    def _set_password(user: User) -> None:
        # Moving password_changed_at signs out sessions that used the old
        # password.
        new_password = _password()
        validate_password_strength(new_password)
        user.hashed_password = hash_password(new_password)
        user.password_changed_at = datetime.now(UTC)

    # Looked up as it is stored (lowercase). Searching for a mixed-case
    # address as typed would miss the stored row and then collide with it.
    email = email.strip().lower()
    _check_email(email)
    async with async_session_factory() as session:
        existing = await session.execute(select(User).where(User.email == email))
        user = existing.scalar_one_or_none()
        if user is not None:
            if user.is_superuser and not reset_password:
                print(
                    f"'{email}' is already a platform administrator."
                    if create_only
                    else f"'{email}' is already a platform administrator. Its password is "
                    "unchanged. To set a new one, run this again with --reset-password."
                )
                return
            if user.is_superuser:
                _set_password(user)
                await session.commit()
                audit("cli_password_reset", actor="cli", target=user.id)
                print(f"New password set for '{email}'.")
                return
            if create_only:
                # The automatic run at container start. Promoting here would
                # make whoever owns an account with this address a superuser,
                # without knowing its password: anyone can change their own
                # email to it while it is free, and would become superuser at
                # the next restart.
                print(
                    f"An ordinary account already uses '{email}'; it was NOT made a "
                    "superuser. Promote it by hand if that is intended.",
                    file=sys.stderr,
                )
                return
            user.is_superuser = True
            said = "Its password is unchanged."
            if reset_password:
                _set_password(user)
                said = "Its password is the new one."
            await session.commit()
            audit(
                "cli_superuser_promoted", actor="cli", target=user.id, new_password=reset_password
            )
            print(f"Existing account '{email}' is now a platform administrator. {said}")
            return

        if reset_password:
            # Refused rather than creating an account, so a mistyped address
            # does not make a second administrator.
            raise ValueError(
                f"No account uses '{email}', so no password was changed. Check the address, "
                "or run this without --reset-password to create the account."
            )
        new_password = _password()
        validate_password_strength(new_password)
        user = User(
            email=email,
            hashed_password=hash_password(new_password),
            full_name=full_name,
            is_superuser=True,
        )
        session.add(user)
        await session.commit()
        audit("cli_superuser_created", actor="cli", target=user.id)
        print(f"Superuser '{email}' created successfully.")


def _prompt_password() -> str:
    while True:
        try:
            p1 = getpass.getpass("Password (min 12 chars, upper+lower+digit): ")
            p2 = getpass.getpass("Confirm password: ")
        except EOFError:
            # No terminal and nothing left to read, as with "docker compose exec -T".
            raise ValueError(
                "No password was given. Run this in a terminal, or use --password-from-env."
            ) from None
        if p1 != p2:
            print("Passwords do not match. Try again.")
            continue
        try:
            validate_password_strength(p1)
        except ValueError as exc:
            print(str(exc))
            continue
        return p1


def _worker_check() -> None:
    """Check the video worker's database account before Celery starts.

    Run by the worker's container. A worker without its database rights would
    take jobs and fail each one, with nothing visible but the failed uploads,
    so it stops here instead, and the container's restarts and this message
    show why. In production it also refuses an account that can reach
    anything beyond its job (the user accounts, the annotations, an
    administrator's powers): the worker opens uploaded files with ffmpeg, and
    if a file exploits it, that account is what the attacker gets."""
    from src.db import worker_role

    async def _inspect() -> tuple[str, list[str], list[str]]:
        try:
            return await worker_role.inspect_worker_account(engine)
        finally:
            await engine.dispose()

    try:
        user, missing, overreach = asyncio.run(_inspect())
    except Exception as exc:  # noqa: BLE001 any failure is one message and exit code 1
        print(
            f"worker-check: cannot use the database as the worker's account ({type(exc).__name__}: "
            f"{exc}). Does the account exist? See "
            "infrastructure/scripts/ensure-app-db-role.sh.",
            file=sys.stderr,
        )
        sys.exit(1)
    if missing:
        print(
            f"worker-check: the account '{user}' lacks {', '.join(missing)}. The API grants "
            "them when it starts. If it is running already (its grant can give way to a "
            "backup in progress), grant them now: docker compose exec backend python -m "
            "src.cli grant-worker (with the same -f files), then restart celery.",
            file=sys.stderr,
        )
        sys.exit(1)
    if overreach:
        message = (
            f"worker-check: the worker signs in as '{user}', which can do more than its "
            f"job ({'; '.join(overreach)}). Give it its own account: ANNOTATEHQ_WORKER_DB_PASSWORD "
            "and ANNOTATEHQ_WORKER_DATABASE_URL (Documentation/15-settings-reference.md)."
        )
        if not settings.debug:
            print(message + " Refusing to start in production.", file=sys.stderr)
            sys.exit(1)
        print("WARNING: " + message, file=sys.stderr)
    print(f"worker-check: '{user}' can do the worker's job")


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="annotatehq-cli", description="Annotate HQ management CLI"
    )
    sub = parser.add_subparsers(dest="command")

    su = sub.add_parser("create-superuser", help="Create or promote a superuser account")
    su.add_argument("--email", required=True, help="Superuser email address")
    su.add_argument("--name", default="Admin", help="Full name (default: Admin)")
    su.add_argument("--password", default=None, help="Password (prompted if omitted)")
    su.add_argument(
        "--password-from-env",
        default=None,
        metavar="VAR",
        help="Read the password from this environment variable (keeps it out of "
        "the process list, where --password would show it)",
    )
    su.add_argument(
        "--create-only",
        action="store_true",
        help="Never promote an existing account; only create a new one",
    )
    su.add_argument(
        "--reset-password",
        action="store_true",
        help="Give an existing administrator a new password (asked twice)",
    )

    sub.add_parser(
        "grant-worker",
        help="Give the video worker's database account its rights (run at every start)",
    )

    sub.add_parser(
        "worker-check",
        help="Check the video worker's database account before it starts (exits 1 if unfit)",
    )

    tag = sub.add_parser(
        "email-tag",
        help="Print the fingerprint the audit log uses for an email address",
    )
    tag.add_argument("email")

    args = parser.parse_args()

    if args.command == "email-tag":
        from src.audit import email_tag

        print(email_tag(args.email))
        return

    if args.command == "grant-worker":
        from src.db.worker_role import grant_worker_role

        async def _grant() -> bool:
            try:
                return await grant_worker_role(engine)
            finally:
                await engine.dispose()

        if asyncio.run(_grant()):
            print(
                "grant-worker: annotatehq_worker may read datasets and write the processing "
                "state of those being processed"
            )
        else:
            print("grant-worker: no annotatehq_worker account here, nothing to do")
        return

    if args.command == "worker-check":
        _worker_check()
        return

    if args.command != "create-superuser":
        parser.print_help()
        sys.exit(1)

    given = os.environ.get(args.password_from_env, "") if args.password_from_env else args.password
    # Creating or promoting an administrator is a security event, logged as
    # the API logs them (src/audit.py).
    configure_logging(debug=settings.debug, sql_echo=False)

    async def _run() -> None:
        # Create AND dispose inside one event loop. With two asyncio.run() calls
        # the second would reach into connections whose loop has already closed
        # and print "RuntimeError: Event loop is closed" after a bootstrap that
        # succeeded. This is the first command anyone runs on a new server, and a
        # traceback there looks like a failed install.
        try:
            await _create_superuser(
                args.email,
                args.name,
                given or _prompt_password,
                create_only=args.create_only,
                reset_password=args.reset_password,
            )
        finally:
            await engine.dispose()

    try:
        asyncio.run(_run())
    except ValueError as exc:
        # A weak password or an unusable address is the likely operator error
        # here; print it plainly and exit non-zero rather than showing a stack
        # trace (setup then asks again).
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
