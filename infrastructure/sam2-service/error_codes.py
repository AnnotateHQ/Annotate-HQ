"""The codes the service puts next to an error message, as "code" in the JSON
body ({"error": "<message>", "code": "<code>"}).

The backend decides what to do from the code, never from the wording, so the
messages can change freely. Each code is defined here once; the backend maps
them in backend/src/services/sam2_gateway.py, and Documentation/03-request-lifecycle.md
lists them.
"""

# 503: no memory is free for this request right now; retry later (after
# "retry_after" seconds when the body gives it).
AI_BUSY = "ai_busy"
# 503: the service is still checking its model file; retry after "retry_after".
AI_STARTING = "ai_starting"
# 503: the model a request needs could not be loaded.
MODEL_NOT_LOADED = "model_not_loaded"
# 404: the fine-tuned model or detector named does not exist (or is another
# workspace's).
MODEL_NOT_FOUND = "model_not_found"
# 404: the video session named has expired or was closed.
SESSION_NOT_FOUND = "session_not_found"
# 404: the job named is unknown, usually because the service restarted.
JOB_NOT_FOUND = "job_not_found"
# 400: more frames than fit in memory or than the configured maximum; the body
# also gives "frames" (sent) and "max_frames" (that fit).
TOO_MANY_FRAMES = "too_many_frames"
# 500, or a job's error: the device ran out of memory during the work.
OUT_OF_MEMORY = "out_of_memory"
# A picture that could not be decoded.
BAD_IMAGE = "bad_image"
# A picture over the service's size limit.
IMAGE_TOO_LARGE = "image_too_large"
# 400: a frame of a new video session could not be decoded.
BAD_FRAME = "bad_frame"
# A video prompt on a frame that is not in the session's clip.
FRAME_NOT_IN_CLIP = "frame_not_in_clip"
# 400: a video prompt with no points, no box and no mask.
NO_PROMPT = "no_prompt"
