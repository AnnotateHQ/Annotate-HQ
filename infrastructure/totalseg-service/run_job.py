"""One TotalSegmentator run, in its own process (app.py starts it).

A separate process is used for three reasons: a run takes several GB of
memory, which is only released when the process ends; nnU-Net starts processes
of its own, which must not start the web service again; and stopping a run is
then simply ending the process.

    python run_job.py <job folder>

The folder contains job.json ({"volume", "meta", "fast", "structures",
"device"}); the run writes status.json as it goes ({"stage", "progress"}: the
fraction done, from nnU-Net's own steps, see progress.py), then result.json
({"shape", "structures": {name: {slice: [outline, ...]}}}) or error.json.
"""

import json
import os
import secrets
import sys
import time
import traceback


def write(folder: str, name: str, data: dict) -> None:
    tmp = os.path.join(folder, name + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, os.path.join(folder, name))


def no_usage_stats() -> None:
    """Turn off TotalSegmentator's usage report.

    TotalSegmentator reports each run to its author's server unless its
    config turns this off. These are patients' scans, so nothing is sent."""
    home = os.environ.get("TOTALSEG_HOME_DIR") or os.path.expanduser("~/.totalsegmentator")
    os.makedirs(home, exist_ok=True)
    path = os.path.join(home, "config.json")
    config: dict = {}
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                config = json.load(f)
        except (OSError, ValueError):
            config = {}
    config.setdefault("totalseg_id", "totalseg_" + secrets.token_hex(8))
    config.setdefault("prediction_counter", 0)
    config["send_usage_stats"] = False
    with open(path, "w", encoding="utf-8") as f:
        json.dump(config, f)


def nifti(volume, meta: dict):
    """Return the stored volume (slices, rows, columns, oriented LPI: x towards
    the patient's left, y towards the back, slice 0 the highest) as a NIfTI
    image in RAS world coordinates, with its true voxel size."""
    import nibabel as nib
    import numpy as np

    sx, sy, sz = (float(v) for v in meta["spacing"])
    ox, oy, oz = (float(v) for v in meta.get("origin") or (0.0, 0.0, 0.0))
    affine = np.array(
        [
            [-sx, 0.0, 0.0, -ox],
            [0.0, -sy, 0.0, -oy],
            [0.0, 0.0, -sz, oz],
            [0.0, 0.0, 0.0, 1.0],
        ]
    )
    return nib.Nifti1Image(np.ascontiguousarray(volume.transpose(2, 1, 0)), affine)


def main(folder: str) -> int:
    started = time.monotonic()
    with open(os.path.join(folder, "job.json"), encoding="utf-8") as f:
        job = json.load(f)
    from progress import READ, Progress, counting_bar, model_passes

    progress = Progress(folder)
    progress.set("Reading the scan", 0.0)
    try:
        no_usage_stats()
        import numpy as np

        volume = np.load(job["volume"], mmap_mode="r")
        with open(job["meta"], encoding="utf-8") as f:
            meta = json.load(f)
        if not meta.get("hounsfield"):
            raise ValueError(
                "TotalSegmentator reads CT scans in Hounsfield units; this scan is not one."
            )
        image = nifti(np.asarray(volume, dtype=np.int16), meta)

        import torch
        from totalsegmentator import config as ts_config
        from totalsegmentator import python_api
        from totalsegmentator.map_to_binary import class_map

        # Also turn the usage report off in code, in case the config file is
        # replaced while this runs.
        for module in (ts_config, python_api):
            if hasattr(module, "send_usage_stats"):
                module.send_usage_stats = lambda *a, **k: None

        names = class_map["total"]
        structures = job.get("structures")
        wanted = {int(i): n for i, n in names.items() if structures is None or n in set(structures)}
        if not wanted:
            raise ValueError("None of the structures asked for is one TotalSegmentator finds.")
        device = job.get("device") or "auto"
        if device == "auto":
            device = "gpu" if torch.cuda.is_available() else "cpu"

        # Count nnU-Net's steps pass by pass (progress.py). Its own progress
        # bars stay hidden (quiet=True), but the count still runs.
        import nnunetv2.inference.predict_from_raw_data as nnunet_predict
        from totalsegmentator.map_to_binary import class_map_5_parts

        fast = bool(job.get("fast", True))
        roi = sorted(wanted.values()) if structures is not None else None
        progress.expect_passes(model_passes(fast, roi, class_map_5_parts))
        nnunet_predict.tqdm = counting_bar(progress)
        progress.set("Finding the organs", READ)
        labels_img = python_api.totalsegmentator(
            image,
            None,
            task="total",
            fast=fast,
            roi_subset=roi,
            ml=True,
            device=device,
            quiet=True,
            nr_thr_resamp=1,
            nr_thr_saving=1,
        )
        labels = np.asarray(labels_img.dataobj).transpose(2, 1, 0)
        if labels.shape != tuple(volume.shape):
            raise ValueError(
                f"TotalSegmentator answered a volume of {labels.shape}, not {tuple(volume.shape)}."
            )

        progress.outlined(0, len(wanted))
        from outlines import volume_outlines

        result = {
            "shape": list(volume.shape),
            "device": device,
            "seconds": round(time.monotonic() - started, 1),
            "structures": volume_outlines(labels, wanted, on_step=progress.outlined),
        }
        write(folder, "result.json", result)
        progress.set("Done", 1.0)
        return 0
    except SystemExit as exc:
        # TotalSegmentator exits the process for some refusals (a licence, a
        # missing file): report it as an error rather than exit silently.
        write(folder, "error.json", {"error": f"TotalSegmentator stopped (code {exc.code})."})
        return 1
    except Exception as exc:  # noqa: BLE001 any failure is reported through error.json
        traceback.print_exc()
        write(folder, "error.json", {"error": str(exc)[:400] or exc.__class__.__name__})
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
