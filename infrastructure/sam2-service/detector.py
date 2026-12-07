"""Object detection: a YOLOX network fine-tuned on the user's boxes and outlines,
then run on frames to find those objects again.

YOLOX (Megvii, Apache 2.0, in yolox_vendor/) is used instead of Ultralytics YOLO,
whose AGPL licence the platform does not accept. The training follows an
Ultralytics YOLO fine-tuning setup: 640 pixel images, three warm-up epochs and at
most 100 epochs, as in Ultralytics' defaults, but batches of 8, AdamW at 0.001 and
stopping after 50 epochs without gain, which differ from them. YOLOX's own
augmentation is replaced by an albumentations-style recipe (four augmented copies
of each training frame, see detector_math.augment). Detection applies non-maximum
suppression at an IoU of 0.7 (Ultralytics' ``iou``) and keeps at most 300 boxes
per frame.

Models are stored next to the SAM2 models, under detectors/ in the fine-tuned
store, as ``<id>.pth`` and ``<id>.json``. Only one training runs at a time, SAM2 or
detector: both use the same training slot (jobs.py) and the memory of one GPU.
"""

from __future__ import annotations

import gc
import json
import logging
import math
import os
import threading
import time
import traceback
import uuid
from collections import OrderedDict
from pathlib import Path

import cv2
import numpy as np
import torch

import checkpoints
import detector_math as dm
import gpu_watch
import jobs
import memory
import model_store
from image_utils import MAX_IMAGE_PIXELS, ImageTooLarge, decode_image
from yolox_vendor import YOLOPAFPN, YOLOX, YOLOXHead
from yolox_vendor.boxes import postprocess

logger = logging.getLogger(__name__)

STORE = model_store.ModelStore(model_store.MODELS_DIR / "detectors", ".pth")
WEIGHTS_DIR = Path(os.environ.get("SAM2_CHECKPOINT_DIR", "/app/checkpoints")) / "yolox"
_RELEASE = "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/"

#: The YOLOX sizes, with the SHA-256 of the COCO weights Megvii published for each
#: (release 0.1.1rc0). The larger three need a GPU to train in useful time.
SIZES = {
    "tiny": {
        "depth": 0.33,
        "width": 0.375,
        "gpu": False,
        "sha256": "9de513de589ac98bb92d3bca53b5af7b9acfa9b0bacb831f7999d0f7afaee8f0",
    },
    "s": {
        "depth": 0.33,
        "width": 0.50,
        "gpu": False,
        "sha256": "f55ded7181e1b0c13285c56e7790b8f0e8f8db590fe4edb37f0b7f345c913a30",
    },
    "m": {
        "depth": 0.67,
        "width": 0.75,
        "gpu": True,
        "sha256": "60076992b32da82951c90cfa7bd6ab70eba9eda243e08b940a396f60ac2d19b6",
    },
    "l": {
        "depth": 1.0,
        "width": 1.0,
        "gpu": True,
        "sha256": "1e6b7fa6240375370b2a8a8eab9066b3cdd43fd1d0bfa8d2027fd3a51def2917",
    },
    "x": {
        "depth": 1.33,
        "width": 1.25,
        "gpu": True,
        "sha256": "5652330b6ae860043f091b8f550a60c10e1129f416edfdb65c259be6caf355cf",
    },
}
DEFAULT_SIZE = "s"

# Training settings (see the module docstring).
EPOCHS = 100
PATIENCE = 50
BATCH = 8
LEARNING_RATE = 1e-3
WEIGHT_DECAY = 5e-4
WARMUP_EPOCHS = 3
#: The learning rate at the last step, as a share of the first (Ultralytics' ``lrf``).
FINAL_LR_SHARE = 0.01
COPIES = 4
NMS_IOU = 0.7
MAX_DETECTIONS = 300

#: Precision and recall count the detections at this confidence or more; the mAP
#: takes all of them.
REPORT_CONFIDENCE = 0.5
#: The share of frames set aside to score each epoch, once at least MIN_FOR_VAL
#: frames have objects.
VAL_SHARE = 0.15
MIN_FOR_VAL = 5
#: Without validation frames there is no way to tell when to stop, so training
#: runs fewer epochs.
EPOCHS_WITHOUT_VAL = 30
MAX_CLASSES = 50
MAX_FRAMES = 600
#: The minimum number of target rows per frame (more on a frame with more objects).
MAX_OBJECTS = 120
#: Frames per forward pass when detecting or scoring, and per detection request.
DETECT_BATCH = 16
MAX_DETECT_IMAGES = 64
#: Training frames are resized so their longest side is at most this, as in SAM2
#: fine-tuning.
MAX_SIDE = 1024

JOBS = jobs.detector_jobs


class Cancelled(Exception):
    pass


# ---------------------------------------------------------------------------
# The network
# ---------------------------------------------------------------------------


def build(size: str, num_classes: int) -> YOLOX:
    """Build a YOLOX of ``size`` for ``num_classes`` classes, initialized as
    Megvii's own training does (batch-norm settings, the prior on the class
    scores)."""
    spec = SIZES[size]
    channels = [256, 512, 1024]
    backbone = YOLOPAFPN(spec["depth"], spec["width"], in_channels=channels, act="silu")
    head = YOLOXHead(num_classes, spec["width"], in_channels=channels, act="silu")
    model = YOLOX(backbone, head)
    for module in model.modules():
        if isinstance(module, torch.nn.BatchNorm2d):
            module.eps = 1e-3
            module.momentum = 0.03
    model.head.initialize_biases(1e-2)
    return model


def _weights(size: str) -> Path:
    name = f"yolox_{size}.pth"
    return checkpoints.ensure(_RELEASE + name, WEIGHTS_DIR / name, SIZES[size]["sha256"])


def _start_from_coco(model: YOLOX, size: str) -> None:
    """Load Megvii's COCO weights into ``model``, except the class score
    layers, whose classes differ."""
    state = torch.load(_weights(size), map_location="cpu", weights_only=True)["model"]
    own = model.state_dict()
    kept = {k: v for k, v in state.items() if k in own and own[k].shape == v.shape}
    # Not strict: the class score layers are left out on purpose and keep the
    # values build() gave them.
    model.load_state_dict(kept, strict=False)


def _decode(data: str) -> np.ndarray:
    """Decode a base64 image as BGR, the channel order YOLOX was trained with."""
    return np.ascontiguousarray(decode_image(data)[:, :, ::-1])


def _boxed(image: np.ndarray) -> tuple[np.ndarray, float, int, int]:
    """Return ``image`` letterboxed to the model's input, its scale factor,
    and its own height and width."""
    out, r = dm.letterbox(image)
    h, w = image.shape[:2]
    return out, r, h, w


def _found(
    model: YOLOX, images: list[np.ndarray], num_classes: int, confidence: float, device: str
) -> list[np.ndarray]:
    """Return each image's boxes as rows x1, y1, x2, y2, score, class in the
    image's own pixels, best first."""
    out: list[np.ndarray] = []
    for start in range(0, len(images), DETECT_BATCH):
        part = [_boxed(img) for img in images[start : start + DETECT_BATCH]]
        out += _found_boxed(model, part, num_classes, confidence, device)
    return out


def _found_boxed(
    model: YOLOX,
    boxed: list[tuple[np.ndarray, float, int, int]],
    num_classes: int,
    confidence: float,
    device: str,
) -> list[np.ndarray]:
    """``_found`` for one batch of images already letterboxed by ``_boxed``."""
    batch = np.stack([b for b, _, _, _ in boxed]).transpose(0, 3, 1, 2)
    batch = torch.from_numpy(np.ascontiguousarray(batch, dtype=np.float32))
    with torch.no_grad(), torch.autocast("cuda", dtype=torch.float16, enabled=device == "cuda"):
        raw = model(batch.to(device)).float()
    kept = postprocess(raw, num_classes, conf_thre=confidence, nms_thre=NMS_IOU)
    out: list[np.ndarray] = []
    for (_, r, h, w), rows in zip(boxed, kept, strict=True):
        if rows is None or len(rows) == 0:
            out.append(np.zeros((0, 6), dtype=np.float32))
            continue
        rows = rows.cpu().numpy()
        boxes = rows[:, :4] / r
        boxes[:, [0, 2]] = boxes[:, [0, 2]].clip(0, w)
        boxes[:, [1, 3]] = boxes[:, [1, 3]].clip(0, h)
        found = np.column_stack([boxes, rows[:, 4] * rows[:, 5], rows[:, 6]])
        found = found[np.argsort(-found[:, 4])][:MAX_DETECTIONS]
        out.append(found.astype(np.float32))
    return out


# ---------------------------------------------------------------------------
# Training
# ---------------------------------------------------------------------------


def _frames(payload: list[dict], num_classes: int) -> list[tuple[np.ndarray, list[dm.Object]]]:
    """Decode the training images and their objects, resized to at most
    MAX_SIDE pixels on the longest side. An object of an unknown class, or with
    fewer than two points, is left out."""
    frames = []
    for item in payload:
        img = _decode(item.get("image") or "")
        h, w = img.shape[:2]
        r = min(MAX_SIDE / w, MAX_SIDE / h, 1.0)
        if r < 1.0:
            img = cv2.resize(img, (int(w * r), int(h * r)), interpolation=cv2.INTER_AREA)
        objects = []
        for obj in item.get("objects") or []:
            cls = obj.get("class")
            points = np.asarray(obj.get("points") or [], dtype=np.float64).reshape(-1, 2)
            if not isinstance(cls, int) or not 0 <= cls < num_classes or len(points) < 2:
                continue
            box = dm.box_of(points * r)
            if box is None:
                continue
            # Skip a box entirely outside the image: there is nothing to learn
            # or find, and in the validation frames it would count as a missed
            # object.
            height, width = img.shape[:2]
            if min(box[2], width) - max(box[0], 0) < 1 or min(box[3], height) - max(box[1], 0) < 1:
                continue
            objects.append((cls, points * r))
        frames.append((img, objects))
    return frames


def start(payload: list[dict], params: dict) -> tuple[dict, int]:
    """Validate the data and start training in the background.

    ``payload`` is a list of frames as
    ``{"image": base64, "objects": [{"class": i, "points": [[x, y], ...]}]}``;
    ``params["classes"]`` lists the labels in class order. Returns 202, or 400
    or 409 with the reason."""
    classes = params.get("classes") or []
    if not 1 <= len(classes) <= MAX_CLASSES:
        return {"error": f"Choose between 1 and {MAX_CLASSES} labels to learn."}, 400
    size = params.get("model_size") or DEFAULT_SIZE
    if size not in SIZES:
        return {"error": f"Unknown model size: {size}. Choose one of {', '.join(SIZES)}."}, 400
    if SIZES[size]["gpu"] and not torch.cuda.is_available():
        return {
            "error": "This size of YOLOX needs a GPU to train, and this computer has none. "
            "Train a tiny or small one instead."
        }, 400
    if not payload or len(payload) > MAX_FRAMES:
        return {"error": f"Send between 1 and {MAX_FRAMES} frames."}, 400
    if not jobs.TRAINING_SLOT.acquire(blocking=False):
        return jobs.busy_refusal()
    try:
        frames = _frames(payload, len(classes))
    except Exception as exc:  # noqa: BLE001
        jobs.TRAINING_SLOT.release()
        logger.warning("training pictures refused: %s", exc)
        if isinstance(exc, ImageTooLarge):
            return {
                "error": "A training picture is too large: at most "
                f"{MAX_IMAGE_PIXELS // 1_000_000} megapixels."
            }, 400
        return {"error": "A training picture could not be read: send JPEG or PNG pictures."}, 400
    with_objects = sum(1 for _, objects in frames if objects)
    if with_objects < 2:
        jobs.TRAINING_SLOT.release()
        return {"error": "Need at least 2 frames with an object of these labels."}, 400

    job_id = str(uuid.uuid4())
    model_id = str(uuid.uuid4())
    params = {**params, "model_id": model_id, "model_size": size}
    JOBS.add(
        job_id,
        {
            "job_id": job_id,
            "model_id": model_id,
            "kind": "detector",
            "status": "queued",
            "progress": 0.0,
            "num_frames": len(frames),
            "name": params.get("name"),
            "workspace_id": params.get("workspace_id"),
            # Who started it, for the training views to show (jobs.current_job).
            "created_by": params.get("created_by"),
            "created_by_id": params.get("created_by_id"),
            "model_size": size,
            "created_at": time.time(),
        },
    )
    threading.Thread(target=_train, args=(job_id, frames, params), daemon=True).start()
    return {"job_id": job_id, "model_id": model_id, "num_frames": len(frames)}, 202


def _batch(frames, items, rng) -> tuple[torch.Tensor, torch.Tensor]:
    """Build a batch of images and their targets.

    Targets are padded to the frame with the most objects in the batch, and to
    at least MAX_OBJECTS rows (YOLOX counts the rows that are not all zero).
    With a fixed limit of 120 rows, objects beyond it would be in the image
    without a target and would be learned as background."""
    pictures, all_rows = [], []
    for i, augmented in items:
        img, objects = frames[i]
        if augmented:
            img, objects = dm.augment(img, objects, rng)
        h, w = img.shape[:2]
        boxed, r = dm.letterbox(img)
        all_rows.append(dm.targets_of(objects, r, w, h))
        pictures.append(boxed)
    most = max([MAX_OBJECTS, *(len(rows) for rows in all_rows)])
    targets = torch.zeros((len(items), most, 5))
    for n, rows in enumerate(all_rows):
        targets[n, : len(rows)] = torch.from_numpy(rows)
    batch = np.stack(pictures).transpose(0, 3, 1, 2)
    return torch.from_numpy(np.ascontiguousarray(batch, dtype=np.float32)), targets


def _evaluate(model, frames, indices, num_classes, device) -> dict:
    model.eval()
    try:
        images = [frames[i][0] for i in indices]
        found = _found(model, images, num_classes, 0.001, device)
        truths = []
        for i in indices:
            img, objects = frames[i]
            h, w = img.shape[:2]
            rows = []
            for cls, points in objects:
                x1, y1, x2, y2 = dm.box_of(points)
                rows.append([max(0, x1), max(0, y1), min(w, x2), min(h, y2), cls])
            truths.append(np.array(rows, dtype=np.float64).reshape(-1, 5))
        return dm.score(found, truths, num_classes, threshold=REPORT_CONFIDENCE)
    finally:
        model.train()


def _optimizer(model: YOLOX) -> torch.optim.Optimizer:
    """AdamW, with no decay on biases and batch norms (as Ultralytics does)."""
    decay, rest = [], []
    for name, p in model.named_parameters():
        (decay if p.ndim > 1 and "bn" not in name else rest).append(p)
    return torch.optim.AdamW(
        [{"params": decay, "weight_decay": WEIGHT_DECAY}, {"params": rest, "weight_decay": 0.0}],
        lr=LEARNING_RATE,
    )


def _free_gpu_cache() -> None:
    """Give the GPU memory PyTorch keeps cached, and no tensor uses, back to
    the GPU, for the predictors of the people using AI."""
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def _train(job_id: str, frames, params: dict) -> None:
    device = "cuda" if torch.cuda.is_available() else "cpu"
    cuda = device == "cuda"
    size = params["model_size"]
    classes = params["classes"]
    nc = len(classes)
    model_id = params["model_id"]
    out = STORE.new_checkpoint(model_id)
    meta_written = False
    model = None
    try:
        # People using AI from the editor go first: start once they have not
        # used it for a while (jobs.wait_for_people).
        if not jobs.wait_for_people(JOBS, job_id, "start"):
            raise Cancelled
        JOBS.set(job_id, status="building", message=f"Loading YOLOX-{size}…")
        model = build(size, nc)
        _start_from_coco(model, size)
        model.to(device).train()

        rng = np.random.default_rng(0)
        with_objects = [i for i, (_, objects) in enumerate(frames) if objects]
        val: list[int] = []
        if len(with_objects) >= MIN_FOR_VAL:
            n_val = max(1, round(len(frames) * VAL_SHARE))
            n_val = min(n_val, len(with_objects) - 1)
            val = sorted(rng.choice(with_objects, size=n_val, replace=False).tolist())
        train = [i for i in range(len(frames)) if i not in set(val)]
        epochs = int(params.get("epochs") or EPOCHS)
        if not val:
            epochs = min(epochs, EPOCHS_WITHOUT_VAL)
        per_epoch = math.ceil(len(train) * (1 + COPIES) / BATCH)
        total = per_epoch * epochs
        warm = WARMUP_EPOCHS * per_epoch

        def rate(step: int) -> float:
            if step < warm:
                return (step + 1) / warm
            return 1.0 - (1.0 - FINAL_LR_SHARE) * (step - warm) / max(1, total - warm)

        opt = _optimizer(model)
        schedule = torch.optim.lr_scheduler.LambdaLR(opt, rate)
        scaler = torch.amp.GradScaler("cuda", enabled=cuda)
        best_score, best_state, best_epoch, since_best = -1.0, None, 0, 0
        history = []
        step = 0
        JOBS.set(
            job_id,
            status="training",
            total_steps=total,
            epochs=epochs,
            train_frames=len(train),
            val_frames=len(val),
            # The stopping rule and the curves so far, for the training view.
            patience=PATIENCE if val else None,
            history=[],
            # The start button counted every frame, so the message says how
            # many are set aside for scoring.
            message=(
                f"Training YOLOX-{size} on {len(train)} frames, {len(val)} kept aside to score it…"
                if val
                else f"Training YOLOX-{size} on {len(train)} frames…"
            ),
        )
        epoch = 0
        for epoch in range(1, epochs + 1):
            items = [(i, False) for i in train] + [(i, True) for i in train for _ in range(COPIES)]
            rng.shuffle(items)
            losses = []
            for b in range(0, len(items), BATCH):
                # Someone uses AI from the editor: pause until they have not
                # for a while, with the GPU's spare memory given back.
                if not jobs.wait_for_people(JOBS, job_id, "pause", _free_gpu_cache):
                    raise Cancelled
                if JOBS.flag(job_id, "cancel"):
                    raise Cancelled
                if JOBS.flag(job_id, "finishing"):
                    break
                pictures, targets = _batch(frames, items[b : b + BATCH], rng)
                with torch.autocast("cuda", dtype=torch.float16, enabled=cuda):
                    loss = model(pictures.to(device), targets.to(device))["total_loss"]
                opt.zero_grad(set_to_none=True)
                scaler.scale(loss).backward()
                scaler.step(opt)
                scaler.update()
                schedule.step()
                step += 1
                value = float(loss.detach())
                losses.append(value)
                JOBS.set(job_id, step=step, progress=step / total, epoch=epoch, loss=value)
            # The user asked to stop and keep the best so far: this epoch is
            # unfinished and not scored, so it is not counted. The best scored
            # epoch is kept below.
            if JOBS.flag(job_id, "finishing"):
                epoch -= 1
                break
            entry = {"epoch": epoch, "loss": float(np.mean(losses))}
            if val:
                scored = _evaluate(model, frames, val, nc, device)
                entry["map50"] = scored["map50"]
                entry["map50_95"] = scored["map50_95"]
                # Pick the best epoch by Ultralytics' fitness, which is mostly
                # mAP50-95. mAP50 alone reaches 1 within an epoch or two on
                # clear objects, so it would keep that early epoch and lose
                # everything learned after it.
                current = scored["fitness"] or 0.0
                if current > best_score:
                    best_score, best_epoch, since_best = current, epoch, 0
                    JOBS.set(job_id, best_epoch=epoch)
                    best_state = {
                        k: v.detach().cpu().clone() for k, v in model.state_dict().items()
                    }
                else:
                    since_best += 1
                JOBS.set(
                    job_id,
                    map50=scored["map50"],
                    map50_95=scored["map50_95"],
                    best_fitness=best_score,
                )
            history.append(entry)
            JOBS.set(job_id, history=list(history))
            if val and since_best >= PATIENCE:
                break
        if best_state is None:
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
            best_epoch = epoch

        JOBS.set(job_id, status="evaluating", message="Scoring on the frames kept aside…")
        model.load_state_dict(best_state)
        final = _evaluate(model, frames, val, nc, device) if val else None
        if JOBS.flag(job_id, "cancel"):
            raise Cancelled
        tmp = out.with_name(out.name + ".partial")
        torch.save({"model": best_state, "num_classes": nc, "size": size}, tmp)
        os.replace(tmp, out)
        meta = {
            "model_id": model_id,
            "kind": "detector",
            "name": params.get("name") or "detector",
            "classes": classes,
            "workspace_id": params.get("workspace_id"),
            "created_by": params.get("created_by"),
            "created_by_id": params.get("created_by_id"),
            "samples": params.get("samples") or [],
            "model_size": size,
            "base_checkpoint": f"yolox_{size}.pth",
            "input_size": dm.INPUT_SIZE,
            "num_frames": len(frames),
            "train_frames": len(train),
            "val_frames": len(val),
            "epochs_run": epoch,
            "max_epochs": epochs,
            "best_epoch": best_epoch,
            "map50": final["map50"] if final else None,
            "map50_95": final["map50_95"] if final else None,
            "precision": final["precision"] if final else None,
            "recall": final["recall"] if final else None,
            "per_class": (
                {classes[c]["label_name"]: v for c, v in final["per_class"].items()}
                if final
                else None
            ),
            "created_at": time.time(),
            "file": out.name,
            "training_history": history,
        }
        STORE.write_meta(meta)
        meta_written = True
        listed = {k: v for k, v in meta.items() if k != "training_history"}
        JOBS.set(job_id, status="done", progress=1.0, model=listed, message="Done")
    except Cancelled:
        JOBS.set(job_id, status="cancelled", message="Stopped")
    except torch.cuda.OutOfMemoryError:
        JOBS.set(
            job_id,
            status="error",
            message="The GPU ran out of memory. Train a smaller size, or wait for other work "
            "on it to finish.",
        )
    except Exception as exc:
        logger.exception("detector training %s failed", job_id)
        gpu_lost = gpu_watch.check_after(exc)
        JOBS.set(
            job_id,
            status="error",
            message=gpu_watch.RESTARTING if gpu_lost else f"Training failed: {exc}",
            traceback=traceback.format_exc(),
        )
    finally:
        if not meta_written:
            out.unlink(missing_ok=True)
            out.with_name(out.name + ".partial").unlink(missing_ok=True)
        # Release the optimizer, its scheduler, the gradient scaler and the
        # best weights, which keep GPU memory in use. Otherwise emptying the
        # cache frees nothing, and the service reports less free memory than
        # it has until the next job.
        opt = schedule = scaler = best_state = None
        del model
        gc.collect()
        memory.empty_gpu_cache()
        jobs.TRAINING_SLOT.release()


# ---------------------------------------------------------------------------
# The store
# ---------------------------------------------------------------------------


def delete_model(model_id: str, workspace_id: str | None):
    """Delete a detector. Returns True, None when the model is unknown, or False
    when it belongs to another workspace (or no workspace is named)."""
    with STORE.lock:
        result = STORE.delete(model_id, workspace_id)
        # With its last detector gone, the workspace's choice names none.
        if (
            result
            and model_store.is_choice_id(workspace_id)
            and not any(m.get("workspace_id") == workspace_id for m in STORE.list())
        ):
            STORE.choice_file(workspace_id).unlink(missing_ok=True)
    if result:
        with _loaded_lock:
            _loaded.pop(model_id, None)
    return result


# ---------------------------------------------------------------------------
# Which detector Detect uses for each label of a workspace
# ---------------------------------------------------------------------------
# One file per workspace, in the store's choices/ folder:
#   {"labels": {label id: model id}}
# A label not listed has no detector chosen. Only a detector of the workspace
# that finds the label can be chosen for it.


class DoesNotFind(ValueError):
    """The detector does not find that label."""


def _finds(meta: dict, label_id: str) -> bool:
    return any(
        isinstance(c, dict) and c.get("label_id") == label_id for c in meta.get("classes") or []
    )


def _read_choice(workspace_id: str, models: list[dict]) -> dict:
    """Return the workspace's choice, keeping only detectors of the workspace
    that still exist and still find their label."""
    own = {m.get("model_id"): m for m in models if m.get("workspace_id") == workspace_id}
    labels = (STORE.read_choice(workspace_id) or {}).get("labels")
    if not isinstance(labels, dict):
        labels = {}
    return {
        "labels": {
            label: model
            for label, model in labels.items()
            if model_store.is_choice_id(label)
            and isinstance(model, str)
            and model in own
            and _finds(own[model], label)
        }
    }


def list_models() -> list[dict]:
    """Return every detector, newest first, with the labels its workspace
    chose it for ("used_for_labels")."""
    models = STORE.list()
    choices: dict[str, dict] = {}
    for m in models:
        ws = m.get("workspace_id")
        if model_store.is_choice_id(ws) and ws not in choices:
            choices[ws] = _read_choice(ws, models)
        labels = choices.get(ws, {"labels": {}})["labels"]
        m["used_for_labels"] = sorted(lab for lab, mid in labels.items() if mid == m["model_id"])
    return models


def detector_choice(workspace_id: object) -> dict | None:
    """Return the workspace's choice, or None when the workspace id is not
    valid."""
    if not model_store.is_choice_id(workspace_id):
        return None
    return _read_choice(workspace_id, STORE.list())


def set_detector_choice(workspace_id: object, label_id: object, model_id: object):
    """Choose the detector Detect uses for a label, or none (``model_id``
    None).

    Returns the new choice, None if the detector is unknown, or False if it
    belongs to another workspace or an id is not valid. Raises DoesNotFind for
    a detector that does not find the label."""
    if not model_store.is_choice_id(workspace_id) or not model_store.is_choice_id(label_id):
        return False
    with STORE.lock:
        models = STORE.list()
        if model_id is not None:
            meta = next((m for m in models if m.get("model_id") == model_id), None)
            if meta is None:
                return None
            if meta.get("workspace_id") != workspace_id:
                return False
            if not _finds(meta, label_id):
                raise DoesNotFind("This detector does not find that label.")
        choice = _read_choice(workspace_id, models)
        if model_id is None:
            choice["labels"].pop(label_id, None)
        else:
            choice["labels"][label_id] = model_id
        STORE.write_choice(workspace_id, choice)
        return choice


# ---------------------------------------------------------------------------
# Uploaded YOLOX detectors (model_files.py reads and checks the file)
#
# Two steps: the file is read and checked (its size and number of classes come
# from its weights), then stored once the uploader has chosen a label for each
# class (classes left without a label are never detected).
# ---------------------------------------------------------------------------
PENDING = STORE.directory / "pending"
#: How long a checked upload that is not yet stored waits for its labels, in
#: seconds.
PENDING_SECONDS = 3600
#: The maximum number of classes an uploaded detector can have (COCO's 80, and
#: more).
MAX_UPLOAD_CLASSES = 1000
#: Maps the output width of the first layer (64 x the width factor) to the YOLOX
#: size.
_SIZE_OF_STEM = {round(64 * spec["width"]): size for size, spec in SIZES.items()}
#: Megvii's COCO classes, in order. They are suggested as the class names of an
#: 80-class file that has no names of its own (only as a hint, since the file
#: may be trained on other classes).
COCO_CLASSES = (
    "person",
    "bicycle",
    "car",
    "motorcycle",
    "airplane",
    "bus",
    "train",
    "truck",
    "boat",
    "traffic light",
    "fire hydrant",
    "stop sign",
    "parking meter",
    "bench",
    "bird",
    "cat",
    "dog",
    "horse",
    "sheep",
    "cow",
    "elephant",
    "bear",
    "zebra",
    "giraffe",
    "backpack",
    "umbrella",
    "handbag",
    "tie",
    "suitcase",
    "frisbee",
    "skis",
    "snowboard",
    "sports ball",
    "kite",
    "baseball bat",
    "baseball glove",
    "skateboard",
    "surfboard",
    "tennis racket",
    "bottle",
    "wine glass",
    "cup",
    "fork",
    "knife",
    "spoon",
    "bowl",
    "banana",
    "apple",
    "sandwich",
    "orange",
    "broccoli",
    "carrot",
    "hot dog",
    "pizza",
    "donut",
    "cake",
    "chair",
    "couch",
    "potted plant",
    "bed",
    "dining table",
    "toilet",
    "tv",
    "laptop",
    "mouse",
    "remote",
    "keyboard",
    "cell phone",
    "microwave",
    "oven",
    "toaster",
    "sink",
    "refrigerator",
    "book",
    "clock",
    "vase",
    "scissors",
    "teddy bear",
    "hair drier",
    "toothbrush",
)
_upload_lock = threading.Lock()


def _pending_file(pending_id: str, suffix: str) -> Path | None:
    if not model_store.is_model_id(pending_id):
        return None
    return PENDING / f"{pending_id}{suffix}"


# The longest class name kept from an uploaded file's report.
CLASS_NAME_MAX = 100


def _class_name(entry: object) -> str | None:
    """A class's name from an uploaded file's report: text only, at most
    CLASS_NAME_MAX characters, or None."""
    if not isinstance(entry, dict):
        return None
    name = entry.get("label_name") or entry.get("class_name")
    if not isinstance(name, str):
        return None
    return name.strip()[:CLASS_NAME_MAX].strip() or None


def _drop_stale_pending() -> None:
    """Delete pending uploads checked more than PENDING_SECONDS ago and never
    stored."""
    cutoff = time.time() - PENDING_SECONDS
    for p in PENDING.glob("*"):
        try:
            if p.stat().st_mtime < cutoff:
                p.unlink(missing_ok=True)
        except OSError:
            pass


def inspect_upload(path: Path, params: dict) -> tuple[dict, int]:
    """Read an uploaded file as a YOLOX detector and set it aside until
    finish_upload.

    The file at ``path`` is deleted afterwards. The size and number of classes
    are read from the weights, which must fit that YOLOX exactly. Class names
    come from the file when it has them (an Annotate HQ download); otherwise
    COCO's names are suggested for an 80-class file. ``params``: workspace_id,
    filename, created_by, created_by_id."""
    import model_files

    if not _upload_lock.acquire(blocking=False):
        path.unlink(missing_ok=True)
        return {"error": "Another model is being checked. Try again in a minute."}, 409
    try:
        try:
            weights, report = model_files.read(path, ("yolox_model.pth",))
        except model_files.UploadRefused as exc:
            return {"error": str(exc)}, 400
        if report is not None and report.get("kind") != "detector":
            return {"error": "This file is a SAM2 model. Upload it as a SAM2 model."}, 400
        cls = weights.get("head.cls_preds.0.weight")
        stem = weights.get("backbone.backbone.stem.conv.conv.weight")
        if cls is None or stem is None:
            return {"error": "These weights are not a YOLOX detector."}, 400
        size = _SIZE_OF_STEM.get(int(stem.shape[0]))
        if size is None:
            return {"error": "These weights are not one of YOLOX's sizes (Tiny to X)."}, 400
        num_classes = int(cls.shape[0])
        if not 1 <= num_classes <= MAX_UPLOAD_CLASSES:
            return {
                "error": f"This detector has {num_classes} classes: at most {MAX_UPLOAD_CLASSES}."
            }, 400
        why = model_files.shape_mismatch(build(size, num_classes), weights)
        if why is not None:
            return {"error": f"These weights do not fit YOLOX-{size} ({why})."}, 400
        names: list[str | None] | None = None
        names_from = None
        said = (report or {}).get("classes")
        if isinstance(said, list) and len(said) == num_classes:
            names = [_class_name(c) for c in said]
            names_from = "file"
        elif num_classes == len(COCO_CLASSES):
            names, names_from = list(COCO_CLASSES), "coco"
        PENDING.mkdir(parents=True, exist_ok=True)
        _drop_stale_pending()
        pending_id = str(uuid.uuid4())
        held = PENDING / f"{pending_id}.pth"
        torch.save({"model": weights, "num_classes": num_classes, "size": size}, held)
        info = {
            "pending_id": pending_id,
            "model_size": size,
            "num_classes": num_classes,
            "class_names": names,
            "names_from": names_from,
            "name": (report or {}).get("name"),
            "description": (report or {}).get("description"),
        }
        record = {
            **info,
            "workspace_id": params.get("workspace_id"),
            "filename": str(params.get("filename") or "")[:200],
            "created_by": params.get("created_by"),
            "created_by_id": params.get("created_by_id"),
        }
        (PENDING / f"{pending_id}.json").write_text(json.dumps(record))
        return info, 200
    finally:
        _upload_lock.release()
        path.unlink(missing_ok=True)


def finish_upload(pending_id: str, params: dict) -> tuple[dict, int]:
    """Store a file checked by inspect_upload as a detector of its workspace.

    ``params``: workspace_id (must match the upload's), name, description
    (else the one in a downloaded model's report), and classes: for
    each class, in order, its label ({label_id, label_name}) or None to leave
    the class out."""
    record_file = _pending_file(pending_id, ".json")
    held = _pending_file(pending_id, ".pth")
    try:
        record = json.loads(record_file.read_text()) if record_file else None
    except (OSError, ValueError):
        record = None
    if record is None or held is None or not held.exists():
        return {"error": "The file is no longer waiting. Upload it again."}, 404
    if not params.get("workspace_id") or record.get("workspace_id") != params["workspace_id"]:
        return {"error": "The file is no longer waiting. Upload it again."}, 404
    chosen = params.get("classes")
    n = int(record["num_classes"])
    if not isinstance(chosen, list) or len(chosen) != n:
        return {"error": f"Say a label, or none, for each of the {n} classes."}, 400
    names = record.get("class_names") or [None] * n
    classes = []
    for i, c in enumerate(chosen):
        name = names[i] if i < len(names) else None
        if isinstance(c, dict) and c.get("label_id"):
            classes.append(
                {
                    "label_id": str(c["label_id"]),
                    "label_name": c.get("label_name"),
                    "class_name": name,
                }
            )
        else:
            classes.append({"label_id": None, "label_name": None, "class_name": name})
    if not any(c["label_id"] for c in classes):
        return {"error": "Choose a label for at least one class."}, 400
    model_id = str(uuid.uuid4())
    out = STORE.new_checkpoint(model_id)
    with STORE.lock:
        os.replace(held, out)
        meta = {
            "model_id": model_id,
            "kind": "detector",
            "name": str(
                params.get("name")
                or record.get("name")
                or record.get("filename")
                or "Uploaded detector"
            )[:300],
            "description": model_store.clean_description(
                params.get("description") or record.get("description")
            ),
            "classes": classes,
            "workspace_id": record["workspace_id"],
            "created_by": record.get("created_by"),
            "created_by_id": record.get("created_by_id"),
            "samples": [],
            "model_size": record["model_size"],
            "base_checkpoint": None,
            "input_size": dm.INPUT_SIZE,
            "uploaded": True,
            "source_file": record.get("filename"),
            "num_frames": None,
            "val_frames": None,
            "map50": None,
            "map50_95": None,
            "precision": None,
            "recall": None,
            "per_class": None,
            "created_at": time.time(),
        }
        try:
            STORE.write_meta(meta)
        except BaseException:
            out.unlink(missing_ok=True)
            raise
    record_file.unlink(missing_ok=True)
    return {"model": meta}, 201


def cancel_upload(pending_id: str, workspace_id: str | None) -> bool:
    """Delete an upload that was checked but not stored. Returns False when
    the workspace has no such upload."""
    record_file = _pending_file(pending_id, ".json")
    held = _pending_file(pending_id, ".pth")
    try:
        record = json.loads(record_file.read_text()) if record_file else None
    except (OSError, ValueError):
        record = None
    if record is None or not workspace_id or record.get("workspace_id") != workspace_id:
        return False
    if held is not None:
        held.unlink(missing_ok=True)
    record_file.unlink(missing_ok=True)
    return True


# ---------------------------------------------------------------------------
# Detection
# ---------------------------------------------------------------------------

#: Models ready to detect with, most recently used last.
_loaded: OrderedDict[str, tuple[YOLOX, int]] = OrderedDict()
_loaded_lock = threading.Lock()
_KEEP_LOADED = 2


def _model(model_id: str, device: str) -> tuple[YOLOX, int]:
    with _loaded_lock:
        if model_id in _loaded:
            _loaded.move_to_end(model_id)
            return _loaded[model_id]
        path = STORE.checkpoint_path(model_id)
        meta = STORE.meta(model_id)
        if path is None or meta is None:
            raise LookupError("Model not found")
        saved = torch.load(path, map_location="cpu", weights_only=True)
        model = build(saved["size"], int(saved["num_classes"]))
        model.load_state_dict(saved["model"])
        model.to(device).eval()
        _loaded[model_id] = (model, int(saved["num_classes"]))
        while len(_loaded) > _KEEP_LOADED:
            _loaded.popitem(last=False)
        return _loaded[model_id]


def detect(images_b64: list[str], model_id: str, confidence: float, classes=None) -> list[list]:
    """Return the boxes a model finds on each image as
    ``[x1, y1, x2, y2, score, class]`` in that image's pixels, best first.
    ``classes``, when given, keeps only those class indices."""
    if not images_b64 or len(images_b64) > MAX_DETECT_IMAGES:
        raise ValueError(f"Send between 1 and {MAX_DETECT_IMAGES} images.")
    if not 0.0 < confidence <= 1.0:
        raise ValueError("The confidence is between 0 and 1.")
    if not isinstance(images_b64, list) or not all(isinstance(b, str) for b in images_b64):
        raise ValueError("Each image must be a base64 picture.")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model, nc = _model(model_id, device)
    wanted = None if classes is None else {int(c) for c in classes}
    out = []
    for start in range(0, len(images_b64), DETECT_BATCH):
        # Each picture is letterboxed as soon as it is decoded, so a request
        # keeps one full-size picture in memory at a time, whatever their number.
        boxed = [_boxed(_decode(b)) for b in images_b64[start : start + DETECT_BATCH]]
        for rows in _found_boxed(model, boxed, nc, confidence, device):
            if wanted is not None:
                rows = rows[np.isin(rows[:, 5].astype(int), list(wanted))]
            out.append([[round(float(v), 2) for v in r[:5]] + [int(r[5])] for r in rows])
    return out
