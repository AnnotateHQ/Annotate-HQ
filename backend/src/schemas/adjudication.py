import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field

from src.models.adjudication import AdjudicationVerdict
from src.schemas.common import CleanStr


class AdjudicationCreate(BaseModel):
    """An explicit decision about someone else's annotation.

    Only decisions that need to be stated get a row. Leaving an annotation alone
    means accepting it, and correcting one is expressed by the reviewer's own
    annotation pointing at it (``Annotation.adjudicates_id``), so neither needs
    to be recorded here. In practice that leaves rejection, which cannot be
    expressed any other way.
    """

    annotation_id: uuid.UUID
    verdict: AdjudicationVerdict
    note: CleanStr | None = Field(None, max_length=2000)


class AdjudicationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    annotation_id: uuid.UUID
    reviewer_id: uuid.UUID | None
    reviewer_name: str | None = None
    verdict: AdjudicationVerdict
    note: str | None
    #: The annotation that is currently this verdict's correction, looked up at
    #: read time (its author may have replaced it with another).
    correction_id: uuid.UUID | None = None
    created_at: datetime
