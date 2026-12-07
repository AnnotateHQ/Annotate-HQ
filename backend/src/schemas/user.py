import uuid
from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, BeforeValidator, EmailStr, Field

from src.schemas.common import NewPassword, OptionalPassword, Password, clean_name


class UserResponse(BaseModel):
    id: uuid.UUID
    email: EmailStr
    full_name: str
    is_active: bool
    is_superuser: bool
    created_at: datetime

    model_config = {"from_attributes": True}


class UserUpdateRequest(BaseModel):
    # Same bounds as registration and the column, so an over-long name is a 422
    # rather than a database error, and an empty name is refused.
    full_name: (
        Annotated[str, Field(min_length=1, max_length=200), BeforeValidator(clean_name)] | None
    ) = None
    email: EmailStr | None = None
    # Required when the email changes. The email is the sign-in name: someone
    # with a borrowed session could otherwise point the account at an address
    # of their own, and the real owner could no longer sign in.
    current_password: OptionalPassword = None


class PasswordChangeRequest(BaseModel):
    current_password: Password
    new_password: NewPassword
