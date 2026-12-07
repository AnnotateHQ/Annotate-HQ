"""The codes the API puts next to a refusal's message, as "code" in the JSON
body ({"detail": "<message>", "code": "<code>"}).

Clients decide what to do from the code, never from the wording, so the
messages can change freely. Each code is defined here once (the frontend's
copy is frontend/src/lib/errorCodes.ts), and Documentation/03-request-lifecycle.md
lists them. A refusal raised with ``Refusal`` or ``ServiceRefused``
(services/errors.py) gets its code into the reply through the handler in
main.py.
"""

# ── Sessions ──
# 401: no session token, or one that is invalid, expired or revoked.
NOT_AUTHENTICATED = "not_authenticated"

# ── Organizations and roles ──
# 403: the caller is not a member of the organization.
NOT_MEMBER = "not_member"
# 403: the caller's role in the organization is not high enough.
INSUFFICIENT_ROLE = "insufficient_role"
# 403: only the organization's owner may do this.
OWNER_ONLY = "owner_only"
# 403: the action needs the caller's password, and none was sent.
PASSWORD_REQUIRED = "password_required"
# 404: the organization, workspace or dataset does not exist (it may have just
# been deleted).
ORGANIZATION_NOT_FOUND = "organization_not_found"
WORKSPACE_NOT_FOUND = "workspace_not_found"
DATASET_NOT_FOUND = "dataset_not_found"

# ── Samples, annotations and videos ──
# 409: the sample is under review, or approved, so its annotators are fixed.
SAMPLE_IN_REVIEW = "sample_in_review"
SAMPLE_APPROVED = "sample_approved"
# 409: the annotations changed since the page loaded them (the reply's detail
# is an object that lists them).
STALE_SAVE = "stale_save"
# 400: annotations use a label that is not in the workspace (it may have been
# deleted), or a label whose type has changed.
LABEL_GONE = "label_gone"
LABEL_KIND_CHANGED = "label_kind_changed"
# 409: the dataset's video is already being processed.
ALREADY_PROCESSING = "already_processing"

# ── The server ──
# 503: no database connection came free in time; retry in a moment.
SERVER_BUSY = "server_busy"

# ── The AI service ──
# These are the AI service's own codes (infrastructure/sam2-service/error_codes.py):
# services/sam2_gateway.py passes them on, and turns a refusal of the input
# into a 422 with a message of its own.
# 503: no memory is free for this request right now; retry later.
AI_BUSY = "ai_busy"
# 503: the AI service is still checking its model file; retry in a moment.
AI_STARTING = "ai_starting"
# 503: the model a request needs could not be loaded.
MODEL_NOT_LOADED = "model_not_loaded"
# 404: the fine-tuned model or detector named does not exist in the workspace.
MODEL_NOT_FOUND = "model_not_found"
# 404: the video session or job named is unknown to the AI service (it
# expired, or the service restarted).
SESSION_NOT_FOUND = "session_not_found"
JOB_NOT_FOUND = "job_not_found"
# 400: more frames than fit in the AI service's memory.
TOO_MANY_FRAMES = "too_many_frames"
# 500, or a job's error: the AI service ran out of memory during the work.
OUT_OF_MEMORY = "out_of_memory"
# 422: a picture that could not be decoded, or one over the size limit.
BAD_IMAGE = "bad_image"
IMAGE_TOO_LARGE = "image_too_large"
# 422: a frame of a clip that could not be decoded.
BAD_FRAME = "bad_frame"
# 422: a video prompt on a frame that is not in the clip.
FRAME_NOT_IN_CLIP = "frame_not_in_clip"
# 422: a video prompt with nothing to prompt with.
NO_PROMPT = "no_prompt"
# 503: the gateway could not reach the AI service (the gateway's own code).
AI_UNREACHABLE = "ai_unreachable"

# ── Validation (422) ──
# A 422's detail is a list with one entry per field. An email the server
# refuses gets one of these as the entry's "code", next to pydantic's "type".
EMAIL_DOUBLE_DOT = "email_double_dot"
EMAIL_EDGE_DOT = "email_edge_dot"
EMAIL_RESERVED = "email_reserved"
EMAIL_TOO_LONG = "email_too_long"
EMAIL_INVALID = "email_invalid"
