"""
On-demand SAM2 fine-tuning for the segmentation service.

Given (image, binary mask) pairs (the annotations of one label in a video, sent
by the editor), this fine-tunes a SAM2 checkpoint: hiera_small or hiera_large,
or MedSAM2 when research models are enabled. The recipe: train the mask decoder
and prompt encoder (the image encoder also receives gradients) with point
prompts sampled from each mask, optimize binary cross-entropy plus a small
score loss, and save the best ``state_dict`` as a named checkpoint that
segmentation can load later.

Training runs in a background thread and reports progress so the UI can poll it.
Only one job runs at a time, because fine-tuning takes the whole GPU.
"""

import contextlib
import gc
import logging
import os
import shutil
import tempfile
import threading
import time
import traceback
import uuid
from collections import OrderedDict
from pathlib import Path

import cv2
import numpy as np
import torch
from PIL import Image

import checkpoints
import finetune_eval as fe
import gpu_watch
import jobs
import memory
import model_loading
import model_store
import propagation
from image_utils import decode_image, decode_mask, image_error_code

logger = logging.getLogger(__name__)

# Fine-tuned and uploaded SAM2 models, stored at the top level of the model store.
STORE = model_store.ModelStore(model_store.MODELS_DIR, ".torch")

# The small model (about 46 million parameters) is fine-tuned by default. The
# large model is the one the service runs for segmentation: it is slower to
# train, and a saved fine-tuned model is about 900 MB instead of 184 MB.
SMALL_CONFIG = model_loading.SMALL_CONFIG
SMALL_CHECKPOINT_NAME = model_loading.SMALL_CHECKPOINT_NAME
LARGE_CONFIG = model_loading.MODEL_CONFIG
LARGE_CHECKPOINT_NAME = model_loading.CHECKPOINT_NAME

# MedSAM2 (bowang-lab/MedSAM2, code Apache-2.0): SAM2.1 hiera tiny retrained
# on medical images (CT, MRI, ultrasound) at 512 px. Its weights "can only be
# used for research and education purposes" (their model card), so it is
# offered for fine-tuning only where SAM2_RESEARCH_MODELS is on, which no
# customer install sets. Fetched from one fixed revision, and checked against
# the hash Hugging Face publishes for it (checkpoints.PUBLISHED_SHA256).
MEDSAM2_CHECKPOINT_NAME = "MedSAM2_latest.pt"
MEDSAM2_CHECKPOINT_URL = (
    "https://huggingface.co/wanglab/MedSAM2/resolve/"
    "e4a6f35edd7e091619cbc0750f462f1574e23955/MedSAM2_latest.pt"
)
# Its config (sam2.1_hiera_t512.yaml in the MedSAM2 repository) is SAM2.1
# tiny's config with these three values changed: 512 px images, and the memory
# attention's feature map size to match (a sixteenth of the image side).
MEDSAM2_CONFIG = "sam2.1_hiera_t"
MEDSAM2_OVERRIDES = [
    "++model.image_size=512",
    "++model.memory_attention.layer.self_attention.feat_sizes=[32,32]",
    "++model.memory_attention.layer.cross_attention.feat_sizes=[32,32]",
]
RESEARCH_MODELS = os.environ.get("SAM2_RESEARCH_MODELS", "").strip().lower() in {
    "1",
    "true",
    "yes",
    "on",
}

# The SAM2 sizes the service knows: the base models a fine-tune can start
# from, and two sizes accepted only for uploaded models. Each model records its
# size in its metadata ("model_size"), and every code path that loads a model
# builds that architecture. A model whose metadata has no size is small. A
# research-only base is always loadable, so a model trained from it keeps
# working, but it is offered for training only when research models are
# enabled.
MODEL_SIZES = {
    "small": {"name": "hiera_small", "config": SMALL_CONFIG, "checkpoint": SMALL_CHECKPOINT_NAME},
    "large": {"name": "hiera_large", "config": LARGE_CONFIG, "checkpoint": LARGE_CHECKPOINT_NAME},
    "medsam2": {
        "name": "MedSAM2 (research only)",
        "config": MEDSAM2_CONFIG,
        "checkpoint": MEDSAM2_CHECKPOINT_NAME,
        "overrides": MEDSAM2_OVERRIDES,
        "research_only": True,
    },
    # SAM2.1's other two sizes, accepted only for uploaded models. Nothing is
    # trained from them here, so their base checkpoints are never downloaded.
    "tiny": {
        "name": "hiera_tiny",
        "config": "sam2.1_hiera_t",
        "checkpoint": None,
        "upload_only": True,
    },
    "base_plus": {
        "name": "hiera_base_plus",
        "config": "sam2.1_hiera_b+",
        "checkpoint": None,
        "upload_only": True,
    },
}


def trainable_sizes() -> list[str]:
    """Return the base models a fine-tune can start from on this machine.

    The large model is left out on a machine without a GPU, where training it
    would take days."""
    gpu = torch.cuda.is_available()
    return [
        k
        for k, v in MODEL_SIZES.items()
        if not v.get("upload_only")
        and (RESEARCH_MODELS or not v.get("research_only"))
        and (gpu or k != "large")
    ]


def uploadable_sizes() -> list[str]:
    """Return the SAM2 sizes an uploaded model can have: every SAM2.1 size,
    plus MedSAM2 when research models are enabled."""
    return [k for k, v in MODEL_SIZES.items() if RESEARCH_MODELS or not v.get("research_only")]


JOBS = jobs.sam2_jobs
# The most epochs one run may train when the caller names no other cap; it
# usually stops earlier, once the validation IoU stops improving.
MAX_EPOCHS = 40
# The most frames one training may use, as the backend allows.
MAX_TRAINING_PAIRS = 600
# The size of each model still being trained, by model id. The metadata (where
# the size is normally recorded) is written last, after the comparison against
# the base model, and that comparison already has to load the model at the
# right size.
_training_sizes: dict[str, str] = {}
_training_sizes_lock = threading.Lock()


def _resize_max(img: np.ndarray, mask: np.ndarray, max_dim: int = 1024):
    """Resize image and mask so the longest side is at most ``max_dim`` (the
    mask with nearest-neighbour interpolation)."""
    h, w = img.shape[:2]
    if mask.shape[:2] != (h, w):
        mask = cv2.resize(mask, (w, h), interpolation=cv2.INTER_NEAREST)
    r = min(max_dim / w, max_dim / h, 1.0)
    if r < 1.0:
        img = cv2.resize(img, (int(w * r), int(h * r)))
        mask = cv2.resize(mask, (int(w * r), int(h * r)), interpolation=cv2.INTER_NEAREST)
    return img, mask


def _sample_points(mask: np.ndarray, n_points: int = 1) -> np.ndarray:
    """Sample `n_points` interior points (eroded to avoid the boundary) as [x, y]."""
    eroded = cv2.erode(mask, np.ones((5, 5), np.uint8), iterations=1)
    coords = np.argwhere(eroded > 0)
    if len(coords) == 0:
        coords = np.argwhere(mask > 0)
    if len(coords) == 0:
        return np.empty((0, 2), dtype=np.float32)
    k = min(n_points, len(coords))
    idx = np.random.choice(len(coords), k, replace=False)
    return np.array([[coords[i][1], coords[i][0]] for i in idx], dtype=np.float32)


def _ensure_checkpoint(size: str) -> Path:
    """Return the path of the verified base checkpoint of this size,
    downloading it first if needed."""
    if MODEL_SIZES[size].get("upload_only"):
        raise ValueError(f"No base checkpoint is kept for {size}: its models are uploaded whole.")
    if size == "large":
        return model_loading.download_checkpoint()
    if size == "medsam2":
        return checkpoints.ensure(
            MEDSAM2_CHECKPOINT_URL,
            model_loading.CHECKPOINT_DIR / MEDSAM2_CHECKPOINT_NAME,
            checkpoints.expected_sha256(MEDSAM2_CHECKPOINT_NAME, None),
        )
    return model_loading.ensure_small_checkpoint()


def build_model(
    size: str,
    device: str,
    extra_overrides: list[str] | None = None,
    *,
    base_weights: bool = True,
):
    """Build the base model of this size and load its weights.

    The size's own config overrides (MedSAM2 has three) are applied, plus any
    the caller adds (a video predictor's). With ``base_weights=False`` only the
    architecture is built, for a model whose complete weights are loaded
    afterwards (an uploaded model), and no checkpoint is downloaded."""
    spec = MODEL_SIZES[size]
    overrides = [*spec.get("overrides", []), *(extra_overrides or [])]
    ckpt = str(_ensure_checkpoint(size)) if base_weights else None
    return model_loading.build_sam2_model(spec["config"], ckpt, device, overrides or None)


def is_uploaded(model_id: str) -> bool:
    """Return whether a model was uploaded as a file. An uploaded model has
    complete weights, so no base checkpoint is needed to build it."""
    return bool((STORE.meta(model_id) or {}).get("uploaded"))


def image_predictor(model):
    """Return a SAM2 image predictor for ``model`` at the model's own image size.

    SAM2ImagePredictor assumes 1024 px images. Its feature maps are a quarter,
    an eighth and a sixteenth of the image side, so for MedSAM2 (512 px) they
    must be half the default size."""
    from sam2.sam2_image_predictor import SAM2ImagePredictor

    predictor = SAM2ImagePredictor(model)
    side = int(model.image_size)
    predictor._bb_feat_sizes = [(side // 4,) * 2, (side // 8,) * 2, (side // 16,) * 2]
    return predictor


def _build_trainable_predictor(device: str, size: str = "small"):
    """Build a fresh SAM2 image predictor of this size, set up for training."""
    predictor = image_predictor(build_model(size, device))
    predictor.model.sam_mask_decoder.train(True)
    predictor.model.sam_prompt_encoder.train(True)
    return predictor


def _kept_mask_scores(prd_logits, prd_scores, gt) -> tuple[float, float]:
    """Return IoU and Dice against `gt` of the mask a prediction would use: of
    SAM2's three candidate masks, the one with the highest predicted score
    (predict_with_model picks the same one).

    `prd_logits` is (n, 3, H, W) mask logits, `prd_scores` (n, 3), `gt` (H, W).
    """
    with torch.no_grad():
        idx = torch.argmax(prd_scores, dim=1)
        rows = torch.arange(prd_logits.shape[0], device=prd_logits.device)
        kept = (prd_logits[rows, idx] > 0.0).float()
        inter = (gt * kept).sum()
        total = gt.sum() + kept.sum()
        iou = inter / (total - inter + 1e-6)
        dice = (2 * inter) / (total + 1e-6)
    return float(iou), float(dice)


def _forward_loss(predictor, image: np.ndarray, mask: np.ndarray):
    """Run a forward pass on one sample and return (loss, dice, iou, iou_first).

    The loss trains the FIRST of SAM2's three candidate masks (and its score).
    A prediction, however, uses the candidate with the highest score, so `iou`
    and `dice` are measured on that candidate: they reflect what the model
    returns in use. Measured on the first candidate alone, the score can be far
    below what the model really achieves (after a short run the first candidate
    may still be poor while the highest-scored one is already good), and the
    best checkpoint would be picked on a mask that predictions may never use.
    `iou_first` measures the trained (first) candidate, which the stopping rule
    also watches."""
    pts = _sample_points(mask, n_points=1)
    if pts.shape[0] == 0:
        return None
    input_point = np.expand_dims(pts, axis=1)  # (n, 1, 2)
    input_label = np.ones((pts.shape[0], 1), dtype=np.float32)

    predictor.set_image(image)
    _, unnorm_coords, labels, _ = predictor._prep_prompts(
        input_point, input_label, box=None, mask_logits=None, normalize_coords=True
    )
    if unnorm_coords is None or labels is None or unnorm_coords.shape[0] == 0:
        return None

    sparse, dense = predictor.model.sam_prompt_encoder(
        points=(unnorm_coords, labels), boxes=None, masks=None
    )
    batched = unnorm_coords.shape[0] > 1
    high_res = [f[-1].unsqueeze(0) for f in predictor._features["high_res_feats"]]
    low_res_masks, prd_scores, _, _ = predictor.model.sam_mask_decoder(
        image_embeddings=predictor._features["image_embed"][-1].unsqueeze(0),
        image_pe=predictor.model.sam_prompt_encoder.get_dense_pe(),
        sparse_prompt_embeddings=sparse,
        dense_prompt_embeddings=dense,
        multimask_output=True,
        repeat_image=batched,
        high_res_features=high_res,
    )
    prd = predictor._transforms.postprocess_masks(low_res_masks, predictor._orig_hw[-1])
    gt = torch.tensor(mask.astype(np.float32), device=prd.device)
    prd_mask = torch.sigmoid(prd[:, 0])

    seg_loss = (
        -gt * torch.log(prd_mask + 1e-6) - (1 - gt) * torch.log((1 - prd_mask) + 1e-6)
    ).mean()
    inter = (gt * (prd_mask > 0.5)).sum()
    union = gt.sum() + (prd_mask > 0.5).sum() - inter
    iou_first = inter / (union + 1e-6)
    score_loss = torch.abs(prd_scores[:, 0] - iou_first).mean()
    loss = seg_loss + 0.05 * score_loss
    iou, dice = _kept_mask_scores(prd.detach(), prd_scores.detach(), gt)
    return loss, dice, iou, float(iou_first)


# ---------------------------------------------------------------------------
# Post-training evaluation: is the fine-tuned model actually better than base?
#
# The training curve only proves the model fits its own frames. These helpers
# run the base SAM2 the workspace would otherwise use AND the fine-tuned model
# on the SAME validation frames with the SAME prompts, so the only difference is
# the weights. Two tests: single-frame prompted IoU, and propagation over an
# ordered clip (the one that matters most). A failure in either test is logged
# and skipped, so a fine-tune still succeeds even when it cannot be scored.
# ---------------------------------------------------------------------------


def _predict_iou(predictor, image: np.ndarray, point_xy, gt_mask: np.ndarray, lock=None):
    """Prompt `predictor` at a single positive point, return IoU vs `gt_mask`.
    ``lock`` is the predictor's own lock when other requests share it."""
    pts = np.array([[point_xy[0], point_xy[1]]], dtype=np.float32)
    lbl = np.array([1], dtype=np.int32)
    with lock or contextlib.nullcontext(), torch.no_grad():
        predictor.set_image(image)
        masks, scores, _ = predictor.predict(
            point_coords=pts, point_labels=lbl, multimask_output=True
        )
    best = int(np.argmax(scores))
    return fe.mask_iou(masks[best], gt_mask > 0)


def _propagation_ious(video_model, clip: list) -> list:
    """Mask-prompt frame 0, propagate the ordered clip, IoU vs GT on frames 1..n.

    `clip` is a list of (image, mask) in frame order. Mirrors the real
    propagation path (add_new_mask on the seed frame, then propagate_in_video).
    """
    tmp = tempfile.mkdtemp(prefix="sam2_eval_")
    try:
        for i, (img, _m) in enumerate(clip):
            Image.fromarray(img).save(os.path.join(tmp, f"{i:05d}.jpg"), "JPEG", quality=95)
        state = video_model.init_state(video_path=tmp)
        video_model.add_new_mask(
            inference_state=state, frame_idx=0, obj_id=1, mask=(clip[0][1] > 0)
        )
        preds: dict = {}
        for frame_idx, _obj_ids, mask_logits in video_model.propagate_in_video(
            state, start_frame_idx=0
        ):
            preds[frame_idx] = (mask_logits[0, 0] > 0.0).cpu().numpy()
        ious = []
        for i in range(1, len(clip)):
            pred = preds.get(i)
            if pred is None:
                continue
            ious.append(fe.mask_iou(pred, clip[i][1] > 0))
        return ious
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        memory.empty_gpu_cache()


def _run_evaluation(
    model_id: str, base_model: str, val_pairs: list, eval_clip: list
) -> dict | None:
    """Score the fine-tuned model against base SAM2 on validation data.

    Uses the evaluation clip when present (which also enables the propagation
    test), else falls back to the internal validation frames for the prompted
    test only.
    Returns the evaluation dict for the model metadata, or None if nothing ran.
    """
    eval_frames = eval_clip if eval_clip else val_pairs
    if not eval_frames:
        return None

    prompted = None
    propagated = None

    # ---- Prompted A/B (base image predictor vs fine-tuned image predictor) ----
    try:
        base_img_model = model_loading.base_image_model(base_model)
        ft = get_finetuned_predictor(model_id)
        if base_img_model is not None and ft is not None:
            ft_pred, ft_lock = ft
            # A predictor of this comparison's own, used by no request.
            base_pred = image_predictor(base_img_model)
            base_ious, ft_ious = [], []
            for img, msk in eval_frames:
                pt = fe.deterministic_point(msk)
                if pt is None:
                    continue
                base_ious.append(_predict_iou(base_pred, img, pt, msk))
                ft_ious.append(_predict_iou(ft_pred, img, pt, msk, ft_lock))
            prompted = fe.summarize(base_ious, ft_ious)
    except Exception:
        logger.exception("Prompted A/B evaluation failed; skipping it")

    # ---- Propagation A/B (needs an ordered clip of >= 2 frames) ----
    if eval_clip and len(eval_clip) >= 2:
        try:
            # Serialize on the GPU exactly like real propagations so a user job
            # can't race the shared video predictor while we evaluate.
            with propagation.prop_active:
                base_video = model_loading.base_video_predictor(base_model)
                ft_video = get_finetuned_video_predictor(model_id)
                if base_video is not None and ft_video is not None:
                    base_prop = _propagation_ious(base_video, eval_clip)
                    ft_prop = _propagation_ious(ft_video, eval_clip)
                    propagated = fe.summarize(base_prop, ft_prop)
        except Exception:
            logger.exception("Propagation A/B evaluation failed; skipping it")

    if prompted is None and propagated is None:
        return None
    return {
        "base_model": base_model,
        "eval_frames": len(eval_frames),
        "prompted": prompted,
        "propagation": propagated,
        "verdict": fe.verdict(prompted, propagated),
    }


def _free_gpu_cache() -> None:
    """Give the GPU memory PyTorch keeps cached, and no tensor uses, back to
    the GPU, for the predictors of the people using AI."""
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def _train(
    job_id: str,
    samples: list[tuple[np.ndarray, np.ndarray]],
    eval_clip: list[tuple[np.ndarray, np.ndarray]],
    params: dict,
):
    device = "cuda" if torch.cuda.is_available() else "cpu"
    # This run's checkpoint, and whether its metadata has been written. Models
    # are listed by their metadata file, so a checkpoint without one is
    # invisible and nothing else would ever delete it (180 to 900 MB per
    # cancelled or failed run). The finally block below removes it.
    ckpt_out: Path | None = None
    meta_written = False
    size = params.get("model_size") or "small"
    with _training_sizes_lock:
        _training_sizes[params["model_id"]] = size
    try:
        # People using AI from the editor go first: start once they have not
        # used it for a while (jobs.wait_for_people).
        if not jobs.wait_for_people(JOBS, job_id, "start"):
            JOBS.set(job_id, status="cancelled", message="Cancelled")
            return
        JOBS.set(
            job_id,
            status="building",
            progress=0.0,
            message=f"Loading {MODEL_SIZES[size]['name']}…",
        )
        predictor = _build_trainable_predictor(device, size)
        optimizer = torch.optim.AdamW(
            predictor.model.parameters(),
            lr=float(params.get("learning_rate", 1e-5)),
            weight_decay=2e-5,
        )

        # Small validation split for picking the best epoch (none with fewer
        # than 5 samples).
        n = len(samples)
        rng = np.random.default_rng(0)
        order = rng.permutation(n)
        n_val = max(1, int(n * 0.15)) if n >= 5 else 0
        val_idx = set(order[:n_val].tolist())
        train = [samples[i] for i in range(n) if i not in val_idx]
        val = [samples[i] for i in val_idx]

        # Instead of a fixed number of epochs, train until the validation IoU
        # stops improving (see the epoch-boundary check below), which finds a
        # suitable number of epochs for this data. `epochs` is only a generous
        # safety cap; the learning rate decays over it so the model settles.
        # With too few frames for a validation set, fall back to a short fixed run.
        max_epochs = int(params.get("epochs", MAX_EPOCHS))
        if not val:
            max_epochs = min(max_epochs, 15)
        val_patience = int(params.get("val_patience", 5))  # epochs without val gain before stopping
        val_min_delta = 0.001
        batch_size = min(int(params.get("batch_size", 4)), len(train))
        steps_per_epoch = max(1, len(train) // max(1, batch_size))
        total_steps = max_epochs * steps_per_epoch
        scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
            optimizer, T_max=max_epochs, eta_min=1e-7
        )

        JOBS.set(
            job_id,
            status="training",
            total_steps=total_steps,
            # The stopping rule, for the curves the training view draws: at
            # most this many epochs, and stop after this many epochs without
            # gain on the validation frames.
            epochs=max_epochs,
            patience=val_patience if val else None,
            history=[],
            # Each example is one object on one frame. The count is the number
            # the user selected, minus the validation examples.
            message=(
                f"Training on {len(train)} example{'s' if len(train) != 1 else ''}"
                + (
                    f", {len(val)} kept aside to check it, up to {max_epochs} epochs "
                    "(stops when the score on them stops improving)…"
                    if val
                    else f" ({max_epochs} epochs; too few to keep any aside)…"
                )
            ),
        )

        best_metric = -1.0
        best_first = -1.0
        epochs_no_improve = 0
        epochs_run = 0
        converged = False
        model_id = params["model_id"]
        ckpt_out = STORE.new_checkpoint(model_id)

        predictor.model.train()
        # Per-epoch training curve (saved with the model for the downloadable report).
        history: list[dict] = []
        epoch_losses: list[float] = []
        epoch_ious: list[float] = []
        epoch_dices: list[float] = []
        for step in range(1, total_steps + 1):
            # Someone uses AI from the editor: pause until they have not for a
            # while, with the GPU's spare memory given back meanwhile.
            if not jobs.wait_for_people(JOBS, job_id, "pause", _free_gpu_cache):
                JOBS.set(job_id, status="cancelled", message="Cancelled")
                return
            if JOBS.flag(job_id, "cancel"):
                JOBS.set(job_id, status="cancelled", message="Cancelled")
                return
            # The user asked to stop and keep the best epoch so far
            # (JobRegistry.finish): leave the loop, and the best checkpoint is
            # compared and recorded below as after the last epoch.
            if JOBS.flag(job_id, "finishing"):
                break
            optimizer.zero_grad()
            batch = [train[i] for i in rng.choice(len(train), batch_size, replace=False)]
            losses, dices, ious, firsts, valid = [], [], [], [], 0
            for img, msk in batch:
                out = _forward_loss(predictor, img, msk)
                if out is None:
                    continue
                loss, dice, iou, iou_first = out
                loss.backward()
                losses.append(float(loss))
                dices.append(dice)
                ious.append(iou)
                firsts.append(iou_first)
                valid += 1
            if valid:
                torch.nn.utils.clip_grad_norm_(predictor.model.parameters(), 1.0)
                optimizer.step()
            if step % steps_per_epoch == 0:
                scheduler.step()

            epoch_losses.append(float(np.mean(losses)) if losses else 0.0)
            epoch_ious.append(float(np.mean(ious)) if ious else 0.0)
            epoch_dices.append(float(np.mean(dices)) if dices else 0.0)

            JOBS.set(
                job_id,
                step=step,
                progress=round(step / total_steps, 4),
                loss=round(float(np.mean(losses)) if losses else 0.0, 4),
                dice=round(float(np.mean(dices)) if dices else 0.0, 4),
                iou=round(float(np.mean(ious)) if ious else 0.0, 4),
            )

            # Evaluate + checkpoint at each epoch boundary.
            if step % steps_per_epoch == 0:
                metric = float(np.mean(ious)) if ious else 0.0
                first_metric = float(np.mean(firsts)) if firsts else 0.0
                val_loss = None
                if val:
                    predictor.model.eval()
                    with torch.no_grad():
                        vo = [_forward_loss(predictor, im, mk) for im, mk in val]
                        vo = [x for x in vo if x is not None]
                    if vo:
                        metric = float(np.mean([x[2] for x in vo]))
                        first_metric = float(np.mean([x[3] for x in vo]))
                        val_loss = float(np.mean([float(x[0]) for x in vo]))
                    predictor.model.train()
                history.append(
                    {
                        "epoch": step // steps_per_epoch,
                        "train_loss": round(
                            float(np.mean(epoch_losses)) if epoch_losses else 0.0, 4
                        ),
                        "train_iou": round(float(np.mean(epoch_ious)) if epoch_ious else 0.0, 4),
                        "train_dice": round(float(np.mean(epoch_dices)) if epoch_dices else 0.0, 4),
                        "val_iou": round(metric, 4),
                        # The training loss, computed on the validation frames.
                        "val_loss": round(val_loss, 4) if val_loss is not None else None,
                        # IoU of the trained (first) candidate, for the report:
                        # it shows training progress even while predictions
                        # still pick another candidate.
                        "val_iou_first_mask": round(first_metric, 4),
                    }
                )
                epoch_losses, epoch_ious, epoch_dices = [], [], []
                epochs_run = step // steps_per_epoch
                # Training counts as improving while either measure improves.
                # The trained (first) mask can improve for several epochs
                # before predictions start choosing it, and stopping on the
                # chosen mask alone would end training too early.
                improved = (
                    metric > best_metric + val_min_delta
                    or first_metric > best_first + val_min_delta
                )
                best_first = max(best_first, first_metric)
                # Save the checkpoint whose predictions (highest-scored
                # candidate) score best.
                if metric >= best_metric:
                    best_metric = metric
                    torch.save(predictor.model.state_dict(), ckpt_out)
                    JOBS.set(job_id, best_iou=round(best_metric, 4), best_epoch=epochs_run)
                # The curves so far, for the training view.
                JOBS.set(job_id, history=list(history), epoch=epochs_run)
                # Stop once both measures have stopped improving on the
                # validation frames. Without a validation split this never
                # triggers, so the epoch cap applies.
                epochs_no_improve = 0 if improved else epochs_no_improve + 1
                if val and epochs_no_improve >= val_patience:
                    converged = True
                    break

        # Always have a saved file even if every epoch metric was 0.
        if not ckpt_out.exists():
            torch.save(predictor.model.state_dict(), ckpt_out)

        # Free the training model so the base, fine-tuned and video predictors
        # that the evaluation loads have enough VRAM. The optimizer and its
        # scheduler keep references to the weights, their gradients and the
        # optimizer state, so they are released too; otherwise deleting the
        # predictor frees nothing (about 3.6 GB for the large model).
        optimizer = scheduler = None
        del predictor
        gc.collect()
        _free_gpu_cache()

        # The comparison uses the GPU too: it waits for the people using AI.
        if not jobs.wait_for_people(JOBS, job_id, "pause"):
            JOBS.set(job_id, status="cancelled", message="Cancelled")
            return
        # Compare against base SAM2 on validation data, prompted and (when a
        # clip exists) with propagation, to answer "did this fine-tune help?".
        JOBS.set(
            job_id,
            status="evaluating",
            progress=0.99,
            message="Comparing against base SAM2…",
        )
        evaluation = None
        try:
            evaluation = _run_evaluation(
                model_id, params.get("base_model", "large"), val, eval_clip
            )
        except Exception:
            logger.exception("Evaluation step failed; continuing without it")

        meta = {
            "model_id": model_id,
            "name": params.get("name", model_id),
            "label_id": params.get("label_id"),
            "label_name": params.get("label_name"),
            "workspace_id": params.get("workspace_id"),
            # Provenance: who trained it and on which samples (display names).
            "created_by": params.get("created_by"),
            "created_by_id": params.get("created_by_id"),
            "samples": params.get("samples") or [],
            "model_size": size,
            "base_checkpoint": MODEL_SIZES[size]["checkpoint"],
            "config": MODEL_SIZES[size]["config"],
            "research_only": bool(MODEL_SIZES[size].get("research_only")),
            "num_frames": n,
            "train_frames": len(train),
            "val_frames": len(val),
            "epochs_run": epochs_run,
            "max_epochs": max_epochs,
            "converged": converged,
            "best_iou": round(best_metric, 4),
            # Base-vs-fine-tuned comparison + verdict (None if it couldn't run).
            "evaluation": evaluation,
            "created_at": time.time(),
            "file": ckpt_out.name,
            # Per-epoch curve for the downloadable training report (stripped from
            # the model list to keep it lightweight).
            "training_history": history,
        }
        # Cancelled during the comparison against base (or its workspace was
        # deleted meanwhile): record nothing, and the finally block deletes the
        # checkpoint.
        if JOBS.flag(job_id, "cancel"):
            JOBS.set(job_id, status="cancelled", message="Cancelled")
            return
        STORE.write_meta(meta)
        meta_written = True
        verdict_note = ""
        if evaluation and evaluation.get("verdict"):
            verdict_note = ". " + evaluation["verdict"].get("headline", "")
        JOBS.set(
            job_id,
            status="done",
            progress=1.0,
            best_iou=round(best_metric, 4),
            model=meta,
            evaluation=evaluation,
            message=(
                f"Done. Best IoU {best_metric:.3f} after {epochs_run} epochs"
                + (" (val converged)" if converged else "")
                + verdict_note
            ),
        )
    except torch.cuda.OutOfMemoryError as exc:
        # Report the out-of-memory error plainly, with what to do next: torch's
        # own message is a long list of allocator figures.
        JOBS.set(
            job_id,
            status="error",
            message=(
                f"The GPU ran out of memory while training the {size} model, so nothing "
                "was kept. Stop other AI work and try again"
                + (", or train the small model." if size == "large" else ".")
            ),
            traceback=str(exc),
        )
    except Exception as exc:  # noqa: BLE001
        gpu_lost = gpu_watch.check_after(exc)
        JOBS.set(
            job_id,
            status="error",
            message=gpu_watch.RESTARTING if gpu_lost else str(exc),
            traceback=traceback.format_exc(),
        )
    finally:
        with _training_sizes_lock:
            _training_sizes.pop(params["model_id"], None)
        if not meta_written:
            # The comparison against base may have cached predictors of a
            # model that is not kept.
            forget_cached(params["model_id"])
        if ckpt_out is not None and not meta_written:
            # Only this run's own file, and only when no model was recorded
            # for it: a finished model always has its metadata written first.
            try:
                ckpt_out.unlink(missing_ok=True)
            except OSError:
                logger.warning("Could not remove the unfinished checkpoint %s", ckpt_out)
        memory.empty_gpu_cache()
        jobs.TRAINING_SLOT.release()


def _decode_ordered_clip(clip_data: dict | None) -> list[tuple[np.ndarray, np.ndarray]]:
    """Decode the evaluation clip for the propagation test: ordered (image, mask) pairs.

    Order is preserved (propagation walks it frame by frame). Returns [] (no
    propagation test) if the clip is missing, too short, or its seed frame has
    an empty mask (nothing to prompt frame 0 with).
    """
    if not clip_data:
        return []
    frames = clip_data.get("frames") or []
    masks = clip_data.get("masks") or []
    if len(frames) < 2 or len(frames) != len(masks):
        return []
    clip: list[tuple[np.ndarray, np.ndarray]] = []
    for img_b64, msk_b64 in zip(frames, masks, strict=True):
        img = decode_image(img_b64)
        msk = decode_mask(msk_b64)
        img, msk = _resize_max(img, msk)
        clip.append((img, msk))
    if clip[0][1].sum() == 0:
        return []
    return clip


def start_finetune(
    images_b64: list[str],
    masks_b64: list[str],
    params: dict,
    eval_clip_data: dict | None = None,
) -> tuple[dict, int]:
    """Validate, decode the data, and kick off a background training job.

    Returns ``(body, http_status)``: 202 on success, 400 for invalid input, 409
    when another training is running.
    """
    if not images_b64 or len(images_b64) != len(masks_b64):
        return {"error": "images and masks must be non-empty and the same length"}, 400
    size = params.get("model_size") or "small"
    if size == "large" and not torch.cuda.is_available():
        # On a CPU this would take days.
        return {
            "error": "Fine-tuning the large model needs a GPU, and this computer has none. "
            "Train the small model instead."
        }, 400
    if size not in trainable_sizes():
        return {
            "error": f"This model cannot be fine-tuned here: {size}. "
            f"Choose {' or '.join(trainable_sizes())}."
        }, 400
    if not jobs.TRAINING_SLOT.acquire(blocking=False):
        return jobs.busy_refusal()

    try:
        samples: list[tuple[np.ndarray, np.ndarray]] = []
        for img_b64, msk_b64 in zip(images_b64, masks_b64, strict=True):
            img = decode_image(img_b64)
            msk = decode_mask(msk_b64)
            img, msk = _resize_max(img, msk)
            if msk.sum() == 0:
                continue  # empty mask: nothing to learn from this frame
            samples.append((img, msk))
        if len(samples) < 2:
            jobs.TRAINING_SLOT.release()
            return {"error": "Need at least 2 annotated frames with a non-empty mask."}, 400
        # The evaluation clip for the base-vs-fine-tuned test (optional, best-effort).
        eval_clip = _decode_ordered_clip(eval_clip_data)
    except Exception as exc:  # noqa: BLE001
        jobs.TRAINING_SLOT.release()
        code = image_error_code(exc)
        return {
            "error": f"Failed to decode training data: {exc}",
            **({"code": code} if code else {}),
        }, 400

    job_id = str(uuid.uuid4())
    model_id = str(uuid.uuid4())
    params = {**params, "model_id": model_id}
    JOBS.add(
        job_id,
        {
            "job_id": job_id,
            "model_id": model_id,
            "status": "queued",
            "progress": 0.0,
            "num_frames": len(samples),
            "name": params.get("name"),
            "label_name": params.get("label_name"),
            # The workspace this job belongs to. The backend checks it before
            # it forwards a status, cancel or finish request, so a manager of
            # one workspace cannot act on another workspace's job.
            # cancel_workspace also matches on it.
            "workspace_id": params.get("workspace_id"),
            # Who started it, for the training views to show (jobs.current_job).
            "created_by": params.get("created_by"),
            "created_by_id": params.get("created_by_id"),
            "model_size": params.get("model_size"),
            "created_at": time.time(),
        },
    )
    threading.Thread(target=_train, args=(job_id, samples, eval_clip, params), daemon=True).start()
    return {"job_id": job_id, "model_id": model_id, "num_frames": len(samples)}, 202


def model_size(model_id: str) -> str:
    """Return the SAM2 size a model was fine-tuned from, which is the
    architecture to build before loading its weights. A model whose metadata
    has no size is small."""
    with _training_sizes_lock:
        training = _training_sizes.get(model_id)
    if training:
        return training
    return (STORE.meta(model_id) or {}).get("model_size") or "small"


# ---------------------------------------------------------------------------
# Which model AI Segment and tracking use in each workspace
# ---------------------------------------------------------------------------
# One file per workspace, in the store's choices/ folder:
#   {"all": model id or null, "labels": {label id: model id or null},
#    "sizes": {label id: one of BASE_SIZES}}
# "all" is the model for every label, null for plain SAM2 at the workspace's
# size (its default_base_model, kept by the backend). A label listed in
# "labels" uses its own entry instead (null: plain SAM2), so a label can keep
# plain SAM2 while the others use a model. A label not listed uses "all".
# "sizes" gives a label on plain SAM2 its own size; a label on plain SAM2
# without one uses the workspace's size.
# Workspace and label ids are the backend's uuids; anything else is refused
# (model_store.is_choice_id), so an id never reaches outside the folder.

#: The sizes of plain SAM2 a label can use.
BASE_SIZES = model_loading.BASE_SIZES


class NoLabel(ValueError):
    """The model has no label of its own to be chosen for."""


_valid_choice_id = model_store.is_choice_id


def _read_choice(workspace_id: str, models: list[dict]) -> dict:
    """Return the workspace's choice, keeping only models of the workspace
    that still exist (a label whose model was deleted uses the model for every
    label). A workspace without a file, whose models were paired before this
    choice existed, uses for each label the model marked active for it."""
    own = {
        m["model_id"]
        for m in models
        if m.get("workspace_id") == workspace_id and isinstance(m.get("model_id"), str)
    }
    saved = STORE.read_choice(workspace_id)
    sizes: object = {}
    if saved is not None:
        everything = saved.get("all")
        labels = saved.get("labels")
        if not isinstance(labels, dict):
            labels = {}
        sizes = saved.get("sizes")
    else:
        everything = None
        labels = {
            m["label_id"]: m["model_id"]
            for m in sorted(models, key=lambda m: m.get("created_at", 0))
            if m.get("workspace_id") == workspace_id and m.get("active") and m.get("label_id")
        }
    kept = {
        label: model
        for label, model in labels.items()
        if _valid_choice_id(label) and (model is None or (isinstance(model, str) and model in own))
    }
    return {
        "all": everything if isinstance(everything, str) and everything in own else None,
        "labels": kept,
        # A size only for a label on plain SAM2 of its own.
        "sizes": {
            label: size
            for label, size in (sizes.items() if isinstance(sizes, dict) else ())
            if label in kept and kept[label] is None and size in BASE_SIZES
        },
    }


def _with_use(meta: dict, choice: dict) -> dict:
    """Add to a model's metadata what its workspace uses it for: "active"
    (chosen for its own label), "used_for_all" and "used_for_labels" (the
    labels that chose it themselves)."""
    model_id = meta.get("model_id")
    labels = choice["labels"]
    own = meta.get("label_id")
    meta["active"] = bool(own) and labels.get(own) == model_id
    meta["used_for_all"] = choice["all"] == model_id
    meta["used_for_labels"] = sorted(label for label, m in labels.items() if m == model_id)
    return meta


def list_models() -> list[dict]:
    """Return every SAM2 model, newest first, with what its workspace uses it
    for (_with_use)."""
    models = STORE.list()
    choices: dict[str, dict] = {}
    for m in models:
        ws = m.get("workspace_id")
        if not _valid_choice_id(ws):
            _with_use(m, {"all": None, "labels": {}})
            continue
        if ws not in choices:
            choices[ws] = _read_choice(ws, models)
        _with_use(m, choices[ws])
    return models


def model_choice(workspace_id: object) -> dict | None:
    """Return the workspace's choice (see above), or None when the workspace
    id is not valid."""
    if not _valid_choice_id(workspace_id):
        return None
    return _read_choice(workspace_id, STORE.list())


def set_model_choice(
    workspace_id: object,
    label_id: object,
    model_id: object,
    same_as_all: bool = False,
    base_model: object = None,
):
    """Choose the model a workspace uses for every label (``label_id`` None)
    or for one label. ``model_id`` None is plain SAM2. ``same_as_all`` removes
    a label's own choice, so the label uses the model for every label.
    ``base_model`` gives a label on plain SAM2 its own size; without it, the
    label uses the workspace's size. The size for every label is the
    workspace's own setting, kept by the backend, so it is not stored here.

    Returns the new choice, None if the model is unknown, or False if it
    belongs to another workspace, an id is not valid, or the size is not one
    of BASE_SIZES."""
    if not _valid_choice_id(workspace_id):
        return False
    if label_id is not None and not _valid_choice_id(label_id):
        return False
    if base_model is not None and (
        base_model not in BASE_SIZES or model_id is not None or same_as_all
    ):
        return False
    with STORE.lock:
        models = STORE.list()
        if model_id is not None and not same_as_all:
            meta = next((m for m in models if m.get("model_id") == model_id), None)
            if meta is None:
                return None
            if meta.get("workspace_id") != workspace_id:
                return False
        choice = _read_choice(workspace_id, models)
        if label_id is None:
            choice["all"] = None if same_as_all else model_id
        elif same_as_all:
            choice["labels"].pop(label_id, None)
            choice["sizes"].pop(label_id, None)
        else:
            choice["labels"][label_id] = model_id
            if model_id is None and base_model is not None:
                choice["sizes"][label_id] = base_model
            else:
                choice["sizes"].pop(label_id, None)
        STORE.write_choice(workspace_id, choice)
        return choice


def set_model_active(model_id: str, workspace_id: str | None, active: bool):
    """Choose a model for its own label in its workspace (Pair), or stop
    doing so, after which the label uses the model chosen for every label.

    Returns the model's metadata with what it is used for, None if the model
    is unknown, or False if it belongs to a different workspace. A call that
    names no workspace is refused the same way, so leaving the workspace out
    never gives access to another workspace's model. Raises NoLabel for a
    model that has no label of its own.
    """
    with STORE.lock:
        meta = STORE.meta(model_id)
        if meta is None:
            return None
        if not _valid_choice_id(workspace_id) or meta.get("workspace_id") != workspace_id:
            return False
        label_id = meta.get("label_id")
        if not _valid_choice_id(label_id):
            raise NoLabel("This model has no label. Choose it for a label under In use.")
        choice = _read_choice(workspace_id, STORE.list())
        if active:
            choice["labels"][label_id] = model_id
            choice["sizes"].pop(label_id, None)
        elif choice["labels"].get(label_id) == model_id:
            del choice["labels"][label_id]
        STORE.write_choice(workspace_id, choice)
        return _with_use(meta, choice)


def delete_model(model_id: str, workspace_id: str | None):
    """Delete a fine-tuned model (checkpoint and metadata).

    Returns True, None if the model is unknown, or False if it belongs to a
    different workspace or the call names no workspace (a deletion is always
    limited to one workspace)."""
    with STORE.lock:
        result = STORE.delete(model_id, workspace_id)
        if not result:
            return result
        # With its last model gone, the workspace's choice names no model. It
        # is kept only for the sizes it gives labels on plain SAM2.
        if _valid_choice_id(workspace_id):
            models = STORE.list()
            if not any(m.get("workspace_id") == workspace_id for m in models):
                left = _read_choice(workspace_id, models)
                if left["sizes"]:
                    STORE.write_choice(workspace_id, left)
                else:
                    STORE.choice_file(workspace_id).unlink(missing_ok=True)
    forget_cached(model_id)
    return True


def forget_choice(workspace_id: object) -> bool:
    """Delete a workspace's choice of models, its sizes of plain SAM2
    included, when the workspace is deleted: the choice can outlive the
    workspace's models. False when the id is not a valid one."""
    if not _valid_choice_id(workspace_id):
        return False
    with STORE.lock:
        STORE.choice_file(str(workspace_id)).unlink(missing_ok=True)
    return True


def forget_cached(model_id: str) -> None:
    """Drop a model's cached image and video predictors (built by the
    comparison after training and by propagation), so their memory is freed at
    once."""
    with _predict_lock:
        _predictor_cache.pop(model_id, None)
    with _ft_video_lock:
        _finetuned_video_predictors.pop(model_id, None)


# ---------------------------------------------------------------------------
# Uploaded SAM2 models (model_files.py reads and checks the file)
# ---------------------------------------------------------------------------
SIZE_NAMES = {
    "tiny": "Tiny",
    "small": "Small",
    "base_plus": "Base+",
    "large": "Large",
    "medsam2": "MedSAM2",
}
# Check one upload at a time, because each check builds a whole model in memory.
_upload_lock = threading.Lock()


def guess_size(weights: dict) -> str | None:
    """Guess the SAM2.1 size of these weights from the image encoder's width
    and number of blocks, or None. Tiny and MedSAM2 have the same shape, so
    MedSAM2 weights are guessed as tiny."""
    embed = weights.get("image_encoder.trunk.patch_embed.proj.weight")
    if embed is None:
        return None
    blocks = {k.split(".")[3] for k in weights if k.startswith("image_encoder.trunk.blocks.")}
    return {
        (96, 12): "tiny",
        (96, 16): "small",
        (112, 24): "base_plus",
        (144, 48): "large",
    }.get((int(embed.shape[0]), len(blocks)))


def save_upload(path: Path, params: dict) -> tuple[dict, int]:
    """Save an uploaded file as a SAM2 model of the workspace.

    The file at ``path`` is deleted afterwards. It is kept only if its weights
    fit the SAM2 size given for it (a model downloaded from Annotate HQ records
    its size in its training report). ``params``: workspace_id, label_id,
    label_name (both may be None), name, description, model_size ("auto":
    found from the weights), filename, created_by, created_by_id, and use ("label": use it
    for its label at once, "all": for every label; "active" is the same as
    "label"). Returns 201 with the model, or 400 or 409 with the reason."""
    import model_files

    if not _upload_lock.acquire(blocking=False):
        path.unlink(missing_ok=True)
        return {"error": "Another model is being checked. Try again in a minute."}, 409
    try:
        try:
            weights, report = model_files.read(path, ("checkpoint.torch",))
        except model_files.UploadRefused as exc:
            return {"error": str(exc)}, 400
        detector_like = "head.cls_preds.0.weight" in weights
        if detector_like or (report is not None and report.get("kind") == "detector"):
            return {"error": "This file is a YOLOX detector. Upload it as a detector."}, 400
        size = (report or {}).get("model_size") or params.get("model_size")
        if size in (None, "", "auto"):
            # Found from the weights' shape. MedSAM2 has the shape of Tiny, so
            # a MedSAM2 file is chosen by name.
            size = guess_size(weights)
            if size is None:
                return {"error": "Could not tell which SAM2 the file is. Choose it."}, 400
        if size not in uploadable_sizes():
            return {"error": "Choose which SAM2 the file is."}, 400
        model = build_model(size, "cpu", base_weights=False)
        why = model_files.shape_mismatch(model, weights)
        if why is not None:
            guess = guess_size(weights)
            hint = (
                f" They look like SAM2 {SIZE_NAMES[guess]}."
                if guess and guess != size and not (guess == "tiny" and size == "medsam2")
                else ""
            )
            return {
                "error": f"These weights do not fit SAM2 {SIZE_NAMES[size]} ({why}).{hint}"
            }, 400
        del model
        model_id = str(uuid.uuid4())
        out = STORE.new_checkpoint(model_id)
        tmp = out.with_suffix(".torch.partial")
        try:
            torch.save(weights, tmp)
            os.replace(tmp, out)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
        filename = str(params.get("filename") or "")[:200]
        meta = {
            "model_id": model_id,
            "name": str(
                params.get("name") or (report or {}).get("name") or filename or "Uploaded model"
            )[:300],
            "description": model_store.clean_description(
                params.get("description") or (report or {}).get("description")
            ),
            "label_id": params.get("label_id"),
            "label_name": params.get("label_name"),
            "workspace_id": params.get("workspace_id"),
            "created_by": params.get("created_by"),
            "created_by_id": params.get("created_by_id"),
            "samples": [],
            "model_size": size,
            "base_checkpoint": None,
            "config": MODEL_SIZES[size]["config"],
            "research_only": bool(MODEL_SIZES[size].get("research_only")),
            "uploaded": True,
            "source_file": filename,
            "num_frames": None,
            "best_iou": None,
            "active": False,
            "created_at": time.time(),
        }
        try:
            with STORE.lock:
                STORE.write_meta(meta)
        except BaseException:
            out.unlink(missing_ok=True)
            raise
        workspace_id = params.get("workspace_id")
        use = params.get("use") or ("label" if params.get("active") else None)
        if use == "label" and params.get("label_id"):
            meta = set_model_active(model_id, workspace_id, True) or meta
        elif use == "all":
            choice = set_model_choice(workspace_id, None, model_id)
            if choice:
                meta = _with_use(meta, choice)
        return {"model": meta}, 201
    finally:
        _upload_lock.release()
        path.unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# Inference with a fine-tuned model (used by /segment/* when a model is picked)
# ---------------------------------------------------------------------------
# Insertion-ordered so the cap can evict oldest-first. Each entry is a
# fine-tuned model's predictor, a full SAM2 model of the size it was tuned
# from resident in device memory, with a lock of its own: a SAM2ImagePredictor
# keeps the last image it was given, so it serves one request at a time, but
# a slow embedding on one model never delays requests to another.
_predictor_cache: OrderedDict[str, tuple[object, threading.Lock]] = OrderedDict()
_PREDICTOR_CACHE_MAX = 3
# Guards the cache itself; never taken across a prediction or a build.
_predict_lock = threading.Lock()
# Taken across a whole cache miss (check, build, insert), so one fine-tuned
# model is never built twice at once.
_predictor_build_lock = threading.Lock()


class NoRoom(RuntimeError):
    """Too little free memory to build a fine-tuned model now; the route
    answers "busy, retry" (503), as the base predictor pool does."""


def get_finetuned_predictor(model_id: str) -> tuple[object, threading.Lock] | None:
    """Build (and cache) an inference predictor from a fine-tuned checkpoint.

    Returns the predictor with the lock to take while using it, or None if the
    model id is unknown. Raises NoRoom when there is not enough free memory to
    build it.
    """
    with _predict_lock:
        cached = _predictor_cache.get(model_id)
    if cached is not None:
        return cached
    # Re-checked inside the build lock, so a second thread that missed finds
    # the first thread's predictor instead of building the model again.
    with _predictor_build_lock:
        with _predict_lock:
            cached = _predictor_cache.get(model_id)
        if cached is not None:
            return cached
        return _build_finetuned_predictor(model_id)


def _make_room() -> None:
    """Drop cached fine-tuned predictors, oldest first, until the memory guard
    admits another model. Raises NoRoom when even an empty cache is not
    enough."""
    while not memory.has_memory_headroom():
        with _predict_lock:
            if not _predictor_cache:
                raise NoRoom("AI service is at memory capacity. Please retry shortly.")
            evicted, _ = _predictor_cache.popitem(last=False)
        logger.info(f"Evicted fine-tuned predictor {evicted} (low memory)")
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()


def _build_finetuned_predictor(model_id: str) -> tuple[object, threading.Lock] | None:
    """The cache-miss half of get_finetuned_predictor. The caller has taken
    _predictor_build_lock."""
    path = STORE.checkpoint_path(model_id)
    if path is None:
        return None
    _make_room()
    device = "cuda" if torch.cuda.is_available() else "cpu"
    # Build the architecture it was tuned from, then overwrite with the fine-tuned
    # weights (saved as a raw state_dict, unlike the official "{'model': ...}" format).
    model = build_model(model_size(model_id), device, base_weights=not is_uploaded(model_id))
    model.load_state_dict(torch.load(str(path), map_location="cpu", weights_only=True))
    model = model.to(device).eval()
    entry = (image_predictor(model), threading.Lock())
    with _predict_lock:
        while len(_predictor_cache) >= _PREDICTOR_CACHE_MAX:
            evicted, _ = _predictor_cache.popitem(last=False)
            logger.info(f"Evicted fine-tuned predictor {evicted} (cache cap)")
        _predictor_cache[model_id] = entry
    return entry


def use_model(model_id: str, image: np.ndarray, ask):
    """Set ``image`` on a fine-tuned model's predictor and return
    ``ask(predictor)``, or None if there is no such model."""
    found = get_finetuned_predictor(model_id)
    if found is None:
        return None
    predictor, lock = found
    with lock, torch.no_grad():
        predictor.set_image(image)
        return ask(predictor)


def predict_with_model(model_id: str, image: np.ndarray, points, labels):
    """Run a fine-tuned model on an image+points. Returns (best_mask, score) or None."""
    found = get_finetuned_predictor(model_id)
    if found is None:
        return None
    predictor, lock = found
    with lock, torch.no_grad():
        predictor.set_image(image)
        masks, scores, _ = predictor.predict(
            point_coords=np.array(points, dtype=np.float32),
            point_labels=np.array(labels, dtype=np.int32),
            multimask_output=True,
        )
    best = int(np.argmax(scores))
    return masks[best], float(scores[best])


# Fine-tuned video predictors, by model id, so propagation uses the same
# fine-tuned weights as the single-frame tool. Insertion-ordered so the cap can
# evict oldest-first; each entry is a full SAM2 model in device memory.
_finetuned_video_predictors: OrderedDict = OrderedDict()
_FT_VIDEO_CACHE_MAX = 3
# Guards the dict itself; never taken across a slow build.
_ft_video_lock = threading.Lock()
# Taken across a whole cache miss (check, build, insert), so one fine-tuned
# model is never built twice at once.
_ft_build_lock = threading.Lock()


def get_finetuned_video_predictor(model_id: str | None):
    """A SAM2 video predictor of the size a model was tuned from, with its
    fine-tuned weights, built once and cached. Returns None if the model id is
    unknown or the model cannot be built: the caller then uses the base
    predictor, so propagation still runs.
    """
    if not model_id:
        return None
    with _ft_video_lock:
        cached = _finetuned_video_predictors.get(model_id)
    if cached is not None:
        return cached
    # Re-checked inside the build lock, so a second thread that missed finds
    # the first thread's model instead of building it again.
    with _ft_build_lock:
        with _ft_video_lock:
            cached = _finetuned_video_predictors.get(model_id)
        if cached is not None:
            return cached
        return _build_finetuned_video_predictor(model_id)


def _build_finetuned_video_predictor(model_id: str):
    """The cache-miss half of get_finetuned_video_predictor. The caller has
    taken _ft_build_lock, so only one build is in flight."""
    path = STORE.checkpoint_path(model_id)
    if path is None:
        logger.warning(f"Fine-tuned model {model_id} not found; using base video predictor")
        return None
    try:
        logger.info(f"Building fine-tuned video predictor for model {model_id}")
        # The architecture it was tuned from, as a video predictor, then the
        # fine-tuned weights (a raw state_dict).
        model = build_model(
            model_size(model_id),
            model_loading.DEVICE,
            model_loading.VIDEO_OVERRIDES,
            base_weights=not is_uploaded(model_id),
        )
        # Strict loading: weights that do not fit raise an error instead of
        # leaving some layers unloaded.
        model.load_state_dict(torch.load(str(path), map_location="cpu", weights_only=True))
        model = model.to(model_loading.DEVICE).eval()
        with _ft_video_lock:
            while len(_finetuned_video_predictors) >= _FT_VIDEO_CACHE_MAX:
                evicted, _ = _finetuned_video_predictors.popitem(last=False)
                logger.info(f"Evicted fine-tuned video predictor {evicted} (cache cap)")
            _finetuned_video_predictors[model_id] = model
        return model
    except Exception:
        logger.exception(f"Failed to build fine-tuned video predictor {model_id}; using base")
        return None
