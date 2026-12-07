from pydantic import BaseModel, EmailStr, Field

from src.schemas.common import NameStr, NewPassword, Password


class UserRegisterRequest(BaseModel):
    email: EmailStr
    password: NewPassword
    full_name: NameStr = Field(min_length=1, max_length=200)


class UserLoginRequest(BaseModel):
    email: EmailStr
    password: Password


class TokenResponse(BaseModel):
    """The access token, and only that.

    The refresh token never appears in a response body. It travels in an
    HttpOnly cookie that the browser attaches to the auth routes by itself, so
    no script running on the page can read it (see ``routes/auth.py``).
    """

    access_token: str
    token_type: str = "bearer"


class AuthStatusResponse(BaseModel):
    """What the sign-in page needs before anyone signs in."""

    registration_open: bool
