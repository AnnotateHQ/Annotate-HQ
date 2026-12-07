"""The web process only starts runs and reports on them (each run is its own
process, run_job.py). One worker, because the list of runs is kept in that
worker's memory, and a few threads for the backend's requests."""

bind = "0.0.0.0:5000"
workers = 1
threads = 4
timeout = 120
