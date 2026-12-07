"""TotalSegmentator as a service: finds organs, bones, vessels and muscles on a
CT scan, for Annotate HQ's CT scan workspaces.

TotalSegmentator (Wasserthal et al., github.com/wasserth/TotalSegmentator) is
used for its "total" task only, which is open for any use (Apache-2.0); its
other tasks need a licence and are not offered. Nothing is sent anywhere:
the usage report it would send is turned off (run_job.no_usage_stats). Its
models are downloaded once, on first use, into TOTALSEG_HOME_DIR.

The scans are read from the streams folder the backend writes (mounted read
only): each scan's volume.npy and scan.json. One run at a time, each in its
own process (run_job.py); a second request meanwhile is refused as busy (409).

    GET  /health
    GET  /structures            the 117 structures, in TotalSegmentator's order
    POST /jobs                  {"dataset": uuid, "structures": [...] | null, "fast": bool}
    GET  /jobs/<id>             {"status", "stage", "progress", "error", "seconds"}
    GET  /jobs/<id>/result      the outlines, once done
    DELETE /jobs/<id>           stop the run and delete it
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from flask import Flask, jsonify, request, send_file
from werkzeug.exceptions import HTTPException

app = Flask(__name__)

HLS_DIR = os.environ.get("TOTALSEG_SCANS_DIR", "/app/hls")
JOBS_DIR = os.environ.get("TOTALSEG_JOBS_DIR", os.path.join(tempfile.gettempdir(), "totalseg-jobs"))
DEVICE = os.environ.get("TOTALSEG_DEVICE", "auto")
#: How long a finished run's result is kept for the backend to collect, in seconds.
KEEP_SECONDS = 3600

#: Guards _jobs and the records in it.
_lock = threading.Lock()
#: job id -> {"process", "folder", "started", "finished"}
_jobs: dict[str, dict] = {}
#: How long a stopped run's process is given to exit.
STOP_WAIT_SECONDS = 30


@app.errorhandler(HTTPException)
def _http_error(e: HTTPException):
    return jsonify({"error": e.description}), e.code


@app.errorhandler(Exception)
def _unexpected_error(e: Exception):
    app.logger.exception("Error in %s %s", request.method, request.path)
    return jsonify({"error": str(e)}), 500


def _structures() -> list[str]:
    from totalsegmentator.map_to_binary import class_map

    return [name for _, name in sorted(class_map["total"].items())]


def _read(folder: str, name: str) -> dict | None:
    try:
        with open(os.path.join(folder, name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _state(job: dict) -> dict:
    """Return the state of a run. The caller must have acquired _lock."""
    folder = job["folder"]
    code = job["process"].poll()
    status = _read(folder, "status.json") or {}
    seconds = round((job.get("finished") or time.time()) - job["started"], 1)
    if code is None:
        return {
            "status": "running",
            "stage": status.get("stage"),
            "progress": status.get("progress"),
            "seconds": seconds,
        }
    if job.get("finished") is None:
        job["finished"] = time.time()
    if code == 0 and os.path.exists(os.path.join(folder, "result.json")):
        return {"status": "done", "stage": "Done", "progress": 1.0, "seconds": seconds}
    error = (_read(folder, "error.json") or {}).get("error") or "TotalSegmentator stopped."
    return {"status": "failed", "stage": status.get("stage"), "error": error, "seconds": seconds}


def _forget_old() -> None:
    """Drop the runs that ended more than KEEP_SECONDS ago, and their
    folders, whether or not their status was read. The caller must have
    acquired _lock."""
    now = time.time()
    for job_id, job in list(_jobs.items()):
        if job.get("finished") is None and job["process"].poll() is not None:
            job["finished"] = now
        if job.get("finished") and now - job["finished"] > KEEP_SECONDS:
            shutil.rmtree(job["folder"], ignore_errors=True)
            _jobs.pop(job_id, None)


def _running() -> str | None:
    """Return the id of the run whose process is alive, if any. The caller
    must have acquired _lock."""
    for job_id, job in _jobs.items():
        if job["process"].poll() is None:
            return job_id
    return None


@app.get("/health")
def health():
    with _lock:
        busy = _running() is not None
    return jsonify({"ok": True, "busy": busy})


@app.get("/structures")
def structures():
    return jsonify({"task": "total", "structures": _structures()})


@app.post("/jobs")
def start():
    body = request.get_json(silent=True) or {}
    try:
        dataset = str(uuid.UUID(str(body.get("dataset"))))
    except ValueError:
        return jsonify({"error": "dataset must be the dataset's id"}), 400
    # The scan's folder, by its id only: nothing outside the streams folder.
    folder = os.path.join(HLS_DIR, dataset)
    volume = os.path.join(folder, "volume.npy")
    meta = os.path.join(folder, "scan.json")
    if not (os.path.isfile(volume) and os.path.isfile(meta)):
        return jsonify({"error": "This scan's voxels were not found."}), 404
    wanted = body.get("structures")
    if wanted is not None:
        if not isinstance(wanted, list) or not all(isinstance(s, str) for s in wanted):
            return jsonify({"error": "structures must be a list of names"}), 400
        unknown = sorted(set(wanted) - set(_structures()))
        if unknown:
            return jsonify(
                {"error": f"Not a TotalSegmentator structure: {', '.join(unknown)}"}
            ), 400
    with _lock:
        _forget_old()
        busy = _running()
        if busy is not None:
            return jsonify(
                {"error": "TotalSegmentator is busy with another scan.", "busy": busy}
            ), 409
        job_id = uuid.uuid4().hex
        job_folder = os.path.join(JOBS_DIR, job_id)
        os.makedirs(job_folder, exist_ok=True)
        with open(os.path.join(job_folder, "job.json"), "w", encoding="utf-8") as f:
            json.dump(
                {
                    "volume": volume,
                    "meta": meta,
                    "fast": bool(body.get("fast", True)),
                    "structures": wanted,
                    "device": DEVICE,
                },
                f,
            )
        log = open(os.path.join(job_folder, "run.log"), "wb")
        process = subprocess.Popen(
            [sys.executable, os.path.join(os.path.dirname(__file__), "run_job.py"), job_folder],
            cwd=os.path.dirname(__file__) or ".",
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        log.close()
        _jobs[job_id] = {"process": process, "folder": job_folder, "started": time.time()}
    return jsonify({"job_id": job_id}), 202


@app.get("/jobs/<job_id>")
def status(job_id: str):
    with _lock:
        _forget_old()
        job = _jobs.get(job_id)
        state = _state(job) if job is not None else None
    if state is None:
        return jsonify({"error": "No such run."}), 404
    return jsonify(state)


@app.get("/jobs/<job_id>/result")
def result(job_id: str):
    with _lock:
        job = _jobs.get(job_id)
        if job is None:
            return jsonify({"error": "No such run."}), 404
        if _state(job)["status"] != "done":
            return jsonify({"error": "Not finished."}), 409
        # Opened under the lock, so pruning cannot delete it first; streamed,
        # because the outlines of a whole scan can be large.
        answer = open(os.path.join(job["folder"], "result.json"), "rb")
    return send_file(answer, mimetype="application/json")


@app.delete("/jobs/<job_id>")
def stop(job_id: str):
    with _lock:
        job = _jobs.get(job_id)
    if job is None:
        return jsonify({"stopped": False})
    process = job["process"]
    if process.poll() is None:
        process.kill()
        try:
            process.wait(timeout=STOP_WAIT_SECONDS)
        except subprocess.TimeoutExpired:
            # The run stays listed, so no second run starts alongside it.
            return jsonify({"stopped": False, "error": "The run did not stop in time."}), 503
    with _lock:
        _jobs.pop(job_id, None)
    shutil.rmtree(job["folder"], ignore_errors=True)
    return jsonify({"stopped": True})
