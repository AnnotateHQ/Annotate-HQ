"""The exceptions raised to refuse a request: the message shown to people, the
HTTP status that fits the reason and, for a refusal a client acts on, a
machine-readable code (src/error_codes.py). The handler in main.py turns both
into the reply {"detail": <message>, "code": <code>}."""

from collections.abc import Mapping
from typing import Any

from fastapi import HTTPException


class ServiceRefused(Exception):
    """A refused request, with the message to show, the HTTP status to answer
    with and, when a client acts on it, its code."""

    def __init__(self, message: str, status: int = 400, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


class Refusal(HTTPException):
    """An HTTPException whose reply also gives a code, for the refusals that
    routes raise themselves."""

    def __init__(
        self,
        status_code: int,
        detail: Any,
        code: str,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        super().__init__(status_code=status_code, detail=detail, headers=headers)
        self.code = code
