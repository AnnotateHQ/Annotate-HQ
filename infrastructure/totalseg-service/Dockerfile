FROM python:3.11-slim

WORKDIR /app

# libgomp: PyTorch's CPU threading; libgl/libglib: system libraries that
# OpenCV and TotalSegmentator's image libraries load.
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgomp1 \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

# The CPU build of PyTorch by default (about 200 MB, not the 3 GB of the CUDA
# one); a GPU server builds with
#   --build-arg TORCH_INDEX=https://download.pytorch.org/whl/cu130
# PyTorch is pinned here only, where its index is known; requirements.txt
# leaves it to this line.
ARG TORCH_INDEX=https://download.pytorch.org/whl/cpu
RUN pip install --no-cache-dir torch==2.13.0 torchvision==0.28.0 --index-url "$TORCH_INDEX"

COPY requirements.txt .
# The same index again, so pip does not take torchvision from PyPI, built for
# another PyTorch ("operator torchvision::nms does not exist").
RUN pip install --no-cache-dir -r requirements.txt --extra-index-url "$TORCH_INDEX" \
    && python -c "import torchvision.ops; import torch; print(torch.__version__)"

COPY app.py run_job.py outlines.py progress.py gunicorn.conf.py ./

# TotalSegmentator's models are stored in a volume (TOTALSEG_HOME_DIR) and
# downloaded on first use. The folder is created here so that a new volume
# mounted over it is writable by the service user.
ENV TOTALSEG_HOME_DIR=/app/totalseg
RUN mkdir -p /app/totalseg /tmp/totalseg-jobs

RUN groupadd -r annotatehq && useradd -r -g annotatehq -d /app annotatehq \
    && chown -R annotatehq:annotatehq /app /tmp/totalseg-jobs
USER annotatehq

EXPOSE 5000

# One worker: each run is its own process (run_job.py), so the web process
# only starts runs and reports their progress.
CMD ["gunicorn", "-c", "gunicorn.conf.py", "app:app"]
