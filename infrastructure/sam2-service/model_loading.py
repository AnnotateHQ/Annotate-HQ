"""The base SAM2 models: where their checkpoints come from, how a model is
built, and the base models loaded on demand (image and video, for each of
BASE_SIZES).

The default base is hiera_large (most accurate). A workspace can choose the
smaller hiera_small for faster inference, notably on machines with no GPU,
by sending base_model="small"; it is loaded the first time it is requested.
SurgiSAM2 ("surgisam2") is a SAM2 trained for surgical anatomy, offered beside
them.
"""

from __future__ import annotations

import logging
import os
import time
from pathlib import Path
from threading import Lock, Thread

import torch

import checkpoints
import gpu_watch
import memory

logger = logging.getLogger(__name__)

# Plain float32 maths, without TF32, except where a caller asks for half
# precision with autocast (propagation, detection).
torch.set_default_dtype(torch.float32)
torch.backends.cuda.matmul.allow_tf32 = False
torch.backends.cudnn.allow_tf32 = False

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"

CHECKPOINT_DIR = Path(os.environ.get("SAM2_CHECKPOINT_DIR", "/app/checkpoints"))
# The large base model: its config, its checkpoint and where to fetch it.
MODEL_CONFIG = os.environ.get("SAM2_MODEL_CONFIG", "sam2.1_hiera_l")
CHECKPOINT_NAME = os.environ.get("SAM2_CHECKPOINT_NAME", "sam2.1_hiera_large.pt")
CHECKPOINT_URL = os.environ.get(
    "SAM2_CHECKPOINT_URL",
    "https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_large.pt",
)
# The expected SHA-256 of the large checkpoint (see checkpoints.py). The
# published hash is used for the default file. A different file needs its hash
# set here, or it is refused.
CHECKPOINT_SHA256 = os.environ.get("SAM2_CHECKPOINT_SHA256")

# The small base model (about 46 million parameters), also the default size to
# fine-tune.
SMALL_CONFIG = "sam2.1_hiera_s"
SMALL_CHECKPOINT_NAME = "sam2.1_hiera_small.pt"
SMALL_CHECKPOINT_URL = os.environ.get(
    "SAM2_SMALL_CHECKPOINT_URL",
    "https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_small.pt",
)

# SurgiSAM2 (Kamtam et al., Scientific Reports 2025; code Apache-2.0 at
# github.com/Devanish31/SurgiSAM2): SAM2.1 hiera base+ whose image encoder and
# mask decoder were trained on frames of five public surgical datasets, for
# anatomy. The checkpoint is the one its authors publish on Figshare (item
# 28489961). At 911 MB it is fetched in the background after start-up
# (start_preparing), not by the first request that asks for it.
SURGISAM2_CONFIG = "sam2.1_hiera_b+"
SURGISAM2_CHECKPOINT_NAME = "SurgiSAM2_Curated400_checkpoint_26.pt"
SURGISAM2_CHECKPOINT_URL = os.environ.get(
    "SAM2_SURGISAM2_CHECKPOINT_URL", "https://ndownloader.figshare.com/files/52610765"
)

BASE_SIZES = ("large", "small", "surgisam2")

# Config overrides that build a SAM2 model as a video predictor.
VIDEO_OVERRIDES = [
    "++model._target_=sam2.sam2_video_predictor.SAM2VideoPredictor",
    "++model.binarize_mask_from_pts_for_mem_enc=true",
    "++model.fill_hole_area=8",
]


# ---------------------------------------------------------------------------
# Readiness of the main checkpoint
#
# The large checkpoint is fetched and checked when the service starts
# (gunicorn.conf.py calls start_preparing), not on the first request. Until
# it is verified, /health returns 503 and model loads are refused at once, so
# the page shows "starting up" and tries again.
# ---------------------------------------------------------------------------
_prep = {"state": "starting", "detail": "Fetching and checking the model checkpoint"}
_prep_running = False
_prep_lock = Lock()
# Seconds between retries after a failed download (no internet, or a file whose
# hash does not match).
_PREP_RETRY_SECONDS = 300


class CheckpointNotReady(RuntimeError):
    """The start-up fetch of the main checkpoint has not finished."""


def _fetch_main_checkpoint() -> Path:
    return checkpoints.ensure(
        CHECKPOINT_URL,
        CHECKPOINT_DIR / CHECKPOINT_NAME,
        checkpoints.expected_sha256(CHECKPOINT_NAME, CHECKPOINT_SHA256),
    )


def readiness() -> tuple[str, str]:
    """Return the state of the start-up checkpoint check ("ready", "starting"
    or "failed") and a detail message. A worker whose GPU stopped working is
    "starting": a new worker replaces it within seconds."""
    if gpu_watch.lost() is not None:
        return "starting", gpu_watch.RESTARTING
    with _prep_lock:
        return _prep["state"], _prep["detail"]


def download_checkpoint() -> Path:
    """Return the path of the main checkpoint, verified against its published
    SHA-256.

    While the start-up download is running (or failing), a request does not
    wait for it: CheckpointNotReady is raised, so the caller can say that the
    service is still starting."""
    with _prep_lock:
        waiting = _prep_running and _prep["state"] != "ready"
        detail = _prep["detail"]
    if waiting:
        raise CheckpointNotReady(detail)
    return _fetch_main_checkpoint()


def ensure_small_checkpoint() -> Path:
    """Return the path of the small checkpoint, verified against its published
    SHA-256 and downloaded the first time it is needed."""
    return checkpoints.ensure(
        SMALL_CHECKPOINT_URL,
        CHECKPOINT_DIR / SMALL_CHECKPOINT_NAME,
        checkpoints.expected_sha256(
            SMALL_CHECKPOINT_NAME, os.environ.get("SAM2_SMALL_CHECKPOINT_SHA256")
        ),
    )


def _fetch_surgisam2_checkpoint() -> Path:
    return checkpoints.ensure(
        SURGISAM2_CHECKPOINT_URL,
        CHECKPOINT_DIR / SURGISAM2_CHECKPOINT_NAME,
        checkpoints.expected_sha256(
            SURGISAM2_CHECKPOINT_NAME, os.environ.get("SAM2_SURGISAM2_CHECKPOINT_SHA256")
        ),
    )


# The background fetch of SurgiSAM2's checkpoint, started once the main one is
# ready: "waiting" until then, "fetching", "ready", or "failed" (retried).
_surgisam2 = {"state": "waiting"}


def surgisam2_fetch_state() -> str:
    with _prep_lock:
        return _surgisam2["state"]


def surgisam2_checkpoint() -> Path:
    """Return the path of SurgiSAM2's checkpoint, verified. Until the
    background fetch has it, CheckpointNotReady is raised: a request does not
    wait minutes for the download."""
    if surgisam2_fetch_state() != "ready":
        raise CheckpointNotReady("SurgiSAM2's model file is still being fetched")
    return _fetch_surgisam2_checkpoint()


def _prepare_surgisam2() -> None:
    while True:
        with _prep_lock:
            if _surgisam2["state"] != "failed":
                _surgisam2["state"] = "fetching"
        try:
            _fetch_surgisam2_checkpoint()
        except Exception:
            logger.exception("SurgiSAM2 checkpoint not ready")
            with _prep_lock:
                _surgisam2["state"] = "failed"
            time.sleep(_PREP_RETRY_SECONDS)
            continue
        with _prep_lock:
            _surgisam2["state"] = "ready"
        logger.info("SurgiSAM2 checkpoint ready")
        return


def start_preparing() -> None:
    """Download and verify the main checkpoint in a background thread at
    start-up, retrying every few minutes until it succeeds, then SurgiSAM2's."""
    global _prep_running
    with _prep_lock:
        if _prep_running:
            return
        _prep_running = True

    def run() -> None:
        while True:
            try:
                _fetch_main_checkpoint()
            except Exception as exc:
                logger.exception("Model checkpoint not ready")
                with _prep_lock:
                    _prep.update(state="failed", detail=f"Model checkpoint not ready: {exc}"[:500])
                time.sleep(_PREP_RETRY_SECONDS)
                continue
            with _prep_lock:
                _prep.update(state="ready", detail="")
            logger.info("Model checkpoint ready")
            _prepare_surgisam2()
            return

    Thread(target=run, name="checkpoint-prep", daemon=True).start()


def _drop_corrupt_checkpoint(err: Exception, path: Path) -> None:
    """If a load failed because the checkpoint is unreadable, delete it so the
    next load downloads a fresh copy."""
    msg = str(err).lower()
    if not any(
        k in msg for k in ("pytorchstreamreader", "central directory", "corrupt", "zip archive")
    ):
        return
    try:
        checkpoints.forget(path)
        if path.exists():
            path.unlink()
            logger.warning(
                f"Deleted corrupt checkpoint {path}; it will re-download on the next load"
            )
    except Exception:
        logger.exception("Failed to delete corrupt checkpoint")


# ---------------------------------------------------------------------------
# Building a model
# ---------------------------------------------------------------------------
# Guards the Hydra global config singleton inside build_sam2_model.
_hydra_build_lock = Lock()


def _get_sam2_config_dir() -> str:
    """Return the sam2 package's config directory for the SAM2 version of
    MODEL_CONFIG (sam2 or sam2.1)."""
    import sam2 as _sam2

    pkg_dir = Path(_sam2.__file__).parent / "configs"
    model_prefix = MODEL_CONFIG.split("_")[0]  # "sam2" or "sam2.1"
    candidates = [pkg_dir / model_prefix, pkg_dir / "sam2"]
    for c in candidates:
        if c.is_dir():
            return str(c)
    raise FileNotFoundError(
        f"Cannot find SAM2 config directory for '{MODEL_CONFIG}'. Searched: {candidates}"
    )


def _memory_in_working_precision(module, args, kwargs):
    """Forward pre-hook for SAM2's memory attention: cast the memory features
    to the dtype of the current frame's features."""
    curr = kwargs.get("curr")
    ref = curr[0] if isinstance(curr, (list, tuple)) else curr
    if ref is None:
        return None
    for name in ("memory", "memory_pos"):
        value = kwargs.get(name)
        if value is not None and value.dtype != ref.dtype:
            kwargs[name] = value.to(ref.dtype)
    return args, kwargs


def keep_memory_in_working_precision(model):
    """Make the model's memory attention cast memory features to the frame's
    dtype, and return the model.

    SAM2's video predictor stores its memory features in bfloat16. Outside
    bfloat16 autocast (on a CPU, and in the comparison after fine-tuning) they
    would meet float32 weights and raise a dtype error, so a forward pre-hook
    casts them first."""
    attention = getattr(model, "memory_attention", None)
    if attention is not None:
        attention.register_forward_pre_hook(_memory_in_working_precision, with_kwargs=True)
    return model


def build_sam2_model(config_name, ckpt_path, device, hydra_overrides_extra=None):
    """Build a SAM2 model from its config, then load its checkpoint.

    Composing the config is serialized on _hydra_build_lock, because Hydra's
    configuration state is a process-wide singleton: this clears it and
    re-initializes it, so two compositions at once corrupt each other. Reading
    the checkpoint and moving the model to its device happen outside the lock.
    """
    from hydra import compose, initialize_config_dir
    from hydra.core.global_hydra import GlobalHydra
    from hydra.utils import instantiate
    from omegaconf import OmegaConf

    cfg_dir = _get_sam2_config_dir()
    with _hydra_build_lock:
        GlobalHydra.instance().clear()
        with initialize_config_dir(config_dir=cfg_dir, version_base="1.2"):
            overrides = [
                "++model.sam_mask_decoder_extra_args.dynamic_multimask_via_stability=true",
                "++model.sam_mask_decoder_extra_args.dynamic_multimask_stability_delta=0.05",
                "++model.sam_mask_decoder_extra_args.dynamic_multimask_stability_thresh=0.98",
            ]
            if hydra_overrides_extra:
                overrides.extend(hydra_overrides_extra)
            cfg = compose(config_name=config_name, overrides=overrides)
            OmegaConf.resolve(cfg)
            model = keep_memory_in_working_precision(instantiate(cfg.model, _recursive_=True))

    # Without a checkpoint only the architecture is built, for a model whose
    # complete weights are loaded afterwards (an uploaded model).
    if ckpt_path is not None:
        sd = torch.load(ckpt_path, map_location="cpu", weights_only=True)["model"]
        model.load_state_dict(sd)
    return model.to(device).eval()


# ---------------------------------------------------------------------------
# The base models, loaded on demand
# ---------------------------------------------------------------------------
# (kind, size) -> the loaded model; kind is "image" or "video".
_loaded: dict[tuple[str, str], object] = {}
# One lock per size, so loading the small model never waits for the large
# model's download. The image and video builds of one size use the same
# checkpoint, so they share that size's lock.
_load_locks = {size: Lock() for size in BASE_SIZES}


def _base_checkpoint(size: str) -> tuple[str, Path]:
    """Return (config name, verified checkpoint path) for a base size."""
    if size == "small":
        return SMALL_CONFIG, ensure_small_checkpoint()
    if size == "surgisam2":
        return SURGISAM2_CONFIG, surgisam2_checkpoint()
    return MODEL_CONFIG, download_checkpoint()


def load_base(kind: str, size: str) -> bool:
    """Load a base model if it is not loaded yet, and return whether it is
    loaded. The routes validate ``size`` first (http_helpers.base_model_of)."""
    if size not in BASE_SIZES:
        raise ValueError(f"Unknown base model: {size}")
    key = (kind, size)
    if key in _loaded:
        return True
    with _load_locks[size]:
        if key in _loaded:
            return True
        what = f"SurgiSAM2 {kind} model" if size == "surgisam2" else f"SAM2 {size} {kind} model"
        logger.info(f"Loading {what} on {DEVICE}...")
        try:
            config, ckpt = _base_checkpoint(size)
        except CheckpointNotReady as exc:
            logger.info(f"{what} not loaded yet: {exc}")
            return False
        except Exception:
            logger.exception(f"Failed to fetch the checkpoint of the {what}")
            return False
        try:
            _loaded[key] = build_sam2_model(
                config, str(ckpt), DEVICE, VIDEO_OVERRIDES if kind == "video" else None
            )
        except Exception as e:
            logger.exception(f"Failed to load {what}: {e}")
            _drop_corrupt_checkpoint(e, ckpt)
            return False
        logger.info(
            f"{what} loaded on {DEVICE} (min-free VRAM={memory.MIN_FREE_VRAM_MB}MB, "
            f"min-free RAM={memory.MIN_FREE_RAM_MB}MB, free VRAM now={memory.free_vram_mb():.0f}MB)"
        )
        return True


def is_loaded(kind: str, size: str = "large") -> bool:
    return (kind, size) in _loaded


def loaded(kind: str, size: str):
    """Return a base model that is already loaded (load_base returned True),
    or None."""
    return _loaded.get((kind, size))


def base_image_model(size: str):
    """Return the base image model of a size, loading it if needed, or None if
    it cannot be loaded."""
    return loaded("image", size) if load_base("image", size) else None


def base_video_predictor(size: str):
    """Return the base video predictor of a size, loading it if needed, or None
    if it cannot be loaded."""
    return loaded("video", size) if load_base("video", size) else None


def model_input_side() -> int:
    """Return the side of the square that the model resizes frames to.

    It is read from a loaded video predictor when there is one; otherwise
    1024, the value in the SAM2 base configs."""
    for size in BASE_SIZES:
        side = getattr(loaded("video", size), "image_size", None)
        if isinstance(side, int) and side > 0:
            return side
    return 1024
