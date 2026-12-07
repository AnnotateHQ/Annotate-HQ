"""Requests to the AI routes (routes/ai.py): SAM2 segmentation, propagation
and fine-tuning."""

import uuid
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, Field, model_validator

from src.schemas.common import (
    MAX_INT32,
    MODEL_ID_PATTERN,
    FiniteFloat,
    FrameB64,
    NameStr,
    OneLineStr,
    clean_text,
)

# Limits on prompts, boxes and frames: far above anything the editor produces,
# but low enough that a malicious signed-in client cannot overload the GPU
# service.
MAX_PROMPT_POINTS = 500
#: A shape's frame plus the 600 after it, so a propagation range of 600
#: frames can be entered.
MAX_CLIP_FRAMES = 601

Box = Annotated[list[FiniteFloat], Field(min_length=4, max_length=4)]
SessionId = Annotated[str, Field(min_length=1, max_length=128)]
#: A picture as the editor sends it (a data URL or plain base64).
ImageB64 = Annotated[str, Field(max_length=8_000_000)]
#: A fine-tuned model id, in the format the AI service generates.
FineTuneModelId = Annotated[str, Field(pattern=MODEL_ID_PATTERN)]
#: The built-in model: SAM2 "large" (the default) or "small" (faster,
#: CPU-friendly), or "surgisam2" (a SAM2 trained for surgical anatomy).
BaseModelName = Literal["large", "small", "surgisam2"]
FrameIndex = Annotated[int, Field(ge=0, le=MAX_INT32)]


class PointPrompt(BaseModel):
    x: FiniteFloat
    y: FiniteFloat
    label: int = Field(1, ge=0, le=1)  # SAM2: 1 = foreground, 0 = background


class SegmentPointRequest(BaseModel):
    image_base64: ImageB64
    points: list[PointPrompt] = Field(..., min_length=1, max_length=MAX_PROMPT_POINTS)
    return_polygon: bool = True
    session_id: SessionId | None = None
    # When set, segment with this fine-tuned model instead of the base SAM2.
    # The model must belong to `workspace_id`, and the caller to that workspace.
    finetune_model_id: FineTuneModelId | None = None
    workspace_id: uuid.UUID | None = None
    base_model: BaseModelName | None = None


class SegmentBoxRequest(BaseModel):
    image_base64: ImageB64
    box: Box
    return_polygon: bool = True
    session_id: SessionId | None = None
    base_model: BaseModelName | None = None


class SegmentCombinedRequest(BaseModel):
    image_base64: ImageB64
    points: list[PointPrompt] | None = Field(None, max_length=MAX_PROMPT_POINTS)
    box: Box | None = None
    return_polygon: bool = True
    session_id: SessionId | None = None
    base_model: BaseModelName | None = None


class SessionReleaseRequest(BaseModel):
    session_id: SessionId


class VideoInitRequest(BaseModel):
    frames: list[FrameB64] = Field(..., min_length=1, max_length=MAX_CLIP_FRAMES)
    frame_indices: list[FrameIndex] | None = Field(None, max_length=MAX_CLIP_FRAMES)
    # When set, propagation uses the label's fine-tuned model instead of base SAM2.
    # The model must belong to `workspace_id`, and the caller to that workspace.
    finetune_model_id: FineTuneModelId | None = None
    workspace_id: uuid.UUID | None = None
    base_model: BaseModelName | None = None

    @model_validator(mode="after")
    def _one_index_per_frame(self) -> "VideoInitRequest":
        # Exactly one frame number per frame sent, with no repeats. With fewer
        # numbers, real frame numbers and positions in the clip would be mixed
        # up in the results, and a repeated number would merge several frames
        # into one.
        if self.frame_indices is not None:
            if len(self.frame_indices) != len(self.frames):
                raise ValueError("frame_indices must give one frame number for each frame sent")
            if len(set(self.frame_indices)) != len(self.frame_indices):
                raise ValueError("frame_indices must not repeat a frame")
        return self


class VideoPromptRequest(BaseModel):
    session_id: SessionId
    frame_idx: FrameIndex
    object_id: int | None = Field(None, ge=0, le=MAX_INT32)
    points: list[PointPrompt] | None = Field(None, max_length=MAX_PROMPT_POINTS)
    box: Box | None = None
    # Base64 PNG mask; when present the SAM2 service seeds with the exact shape.
    mask: ImageB64 | None = None

    @model_validator(mode="after")
    def _something_to_seed(self) -> "VideoPromptRequest":
        # The service needs one of the three to seed the object.
        if not self.points and self.box is None and not self.mask:
            raise ValueError("Give at least one point, a box or a mask to seed the object.")
        return self


#: The most shapes a propagation may be given to take on the way, as in the AI
#: service (MAX_PICK_UP in routes_video.py).
MAX_PICK_UP = 2_000


class PickUpShape(BaseModel):
    """A shape the person drew on a frame of the clip, which the propagation
    takes as its object if it reaches it there: an outline as a mask, or a box,
    which SAM2 is given as a box prompt."""

    object_id: int = Field(ge=0, le=MAX_INT32)
    frame_idx: FrameIndex
    # Base64 PNG mask, at the size of the clip's frames.
    mask: ImageB64 | None = None
    # [x1, y1, x2, y2] in the pixels of the clip's frames.
    box: Box | None = None

    @model_validator(mode="after")
    def _mask_or_box(self) -> "PickUpShape":
        if (self.mask is None) == (self.box is None):
            raise ValueError("Give a mask or a box.")
        return self


class VideoPropagateRequest(BaseModel):
    session_id: SessionId
    object_ids: list[FrameIndex] | None = Field(None, max_length=256)
    return_polygons: bool = True
    direction: Literal["forward", "backward", "both"] = "both"
    pick_up: list[PickUpShape] | None = Field(None, max_length=MAX_PICK_UP)


class VideoCloseRequest(BaseModel):
    session_id: SessionId


class FineTuneEvalClip(BaseModel):
    """An ordered clip (one video, one object) kept apart from training,
    used only to score the fine-tuned model against base SAM2 for propagation."""

    frames: list[FrameB64] = Field(default_factory=list, max_length=300)
    masks: list[FrameB64] = Field(default_factory=list, max_length=300)


class FineTuneStartRequest(BaseModel):
    # base64 frame images + matching binary masks (captured by the editor)
    images: list[FrameB64] = Field(..., min_length=2, max_length=600)
    masks: list[FrameB64] = Field(..., min_length=2, max_length=600)
    name: NameStr = Field(..., min_length=1, max_length=100)
    # Stable label id (pairings key on this so renames don't break them) + a
    # display name snapshot at training time.
    label_id: str | None = Field(None, max_length=64)
    label_name: OneLineStr = Field(..., max_length=100)
    workspace_id: uuid.UUID
    # Display names of the samples the training frames came from, stored in
    # the model's metadata so managers can see what a model was trained on.
    samples: list[OneLineStr] = Field(default_factory=list, max_length=600)
    # The size of SAM2 to fine-tune: large is the heavy model and needs a GPU
    # (the AI service refuses it otherwise), small trains faster. MedSAM2 (SAM2
    # tiny retrained on medical images, for research use only) is accepted only
    # where the AI service offers it (finetune_sizes in its status).
    size: Literal["small", "large", "medsam2"] = "large"
    # A generous upper bound on epochs; the trainer stops earlier once the
    # validation IoU (on frames kept apart) stops improving, so the number of
    # epochs actually run fits the data.
    epochs: int = Field(40, ge=1, le=80)
    # Optional clip for the base-vs-fine-tuned evaluation (best-effort).
    eval_clip: FineTuneEvalClip | None = None


class FineTuneActivateRequest(BaseModel):
    workspace_id: uuid.UUID
    active: bool = True


class ModelChoiceRequest(BaseModel):
    """Which SAM2 model a workspace uses for every label (no ``label_id``)
    or for one label. No ``model_id`` is plain SAM2; ``same_as_all`` makes the
    label use the model for every label. ``base_model`` is the size of plain
    SAM2: for one label, its own size; for every label, the workspace's size
    (``default_base_model``)."""

    workspace_id: uuid.UUID
    label_id: uuid.UUID | None = None
    model_id: FineTuneModelId | None = None
    same_as_all: bool = False
    base_model: BaseModelName | None = None

    @model_validator(mode="after")
    def _size_for_plain_sam2_only(self) -> "ModelChoiceRequest":
        if self.base_model is not None and (self.model_id is not None or self.same_as_all):
            raise ValueError("base_model is for plain SAM2 only")
        return self


#: What a model is for, as a manager describes it: at most as long as a
#: label's description. Empty removes it.
ModelDescription = Annotated[str, Field(max_length=500), BeforeValidator(clean_text)]


class ModelDescriptionRequest(BaseModel):
    workspace_id: uuid.UUID
    description: ModelDescription = ""


class ModelDeleteRequest(BaseModel):
    # The caller's own password: a trained model cannot be rebuilt without
    # its training run, and deleting it is permanent.
    password: str = Field(min_length=1, max_length=128)
