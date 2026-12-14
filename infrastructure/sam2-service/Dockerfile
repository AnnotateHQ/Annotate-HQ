# CUDA 13.0, the version of the PyTorch build in requirements.txt (cu130).
# Ubuntu 24.04 for its Python 3.12: Pillow 13 needs Python 3.11 or later.
FROM nvidia/cuda:13.0.2-runtime-ubuntu24.04

WORKDIR /app

# One interpreter everywhere: the base image's python3 (3.12), in a virtual
# environment first on PATH, so pip, gunicorn, torch and an interactive
# `python` all use the same installation. Ubuntu 24.04 refuses pip installs
# into the system Python itself.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-venv \
    git \
    wget \
    libgl1 \
    libglib2.0-0 \
    build-essential \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# The SAM2 code is fetched at one exact commit, not at whatever the upstream
# branch points to on the day of the build. Two builds of this file therefore
# produce the same service, and a change pushed upstream (wanted or not)
# cannot enter the image until someone changes this line.
#
# SAM2 is built against the PyTorch already installed (--no-build-isolation).
# Without this flag, pip downloads a second PyTorch (about 3 GB) only to build
# SAM2, and those downloads end up in the image.
ARG SAM2_COMMIT=2b90b9f5ceec907a1c18123530e92e794ad901a4
RUN git init -q /tmp/sam2 && \
    cd /tmp/sam2 && \
    git remote add origin https://github.com/facebookresearch/sam2.git && \
    git fetch -q --depth=1 origin "$SAM2_COMMIT" && \
    git checkout -q FETCH_HEAD && \
    test "$(git rev-parse HEAD)" = "$SAM2_COMMIT" && \
    pip install --no-cache-dir --no-build-isolation -e . && \
    rm -rf /tmp/sam2/.git

COPY . .

# Create the checkpoint + fine-tuned-model dirs in the image so that, when the
# named volumes mount over them, the fresh volumes inherit the annotatehq ownership
# below (otherwise a brand-new volume is root-owned and the non-root service
# can't write fine-tuned checkpoints to it).
RUN mkdir -p /app/checkpoints /app/finetuned

# The service account owns only the folders it writes to, not its own code, so
# a fault in the code that reads uploaded files cannot change the code. Its
# home, where libraries keep their caches, is a folder of its own.
#
# Its ids are 999, as in earlier images, so that it can still write to the
# checkpoint and fine-tuned-model volumes those images created.
RUN groupadd -r -g 999 annotatehq \
    && useradd -r -m -u 999 -g annotatehq -d /home/annotatehq annotatehq \
    && chown -R annotatehq:annotatehq /app/checkpoints /app/finetuned
USER annotatehq

EXPOSE 5000

# One worker, several threads. The worker count stays at 1 deliberately: each
# process would load its own copy of the model, so a second worker costs GB of
# memory to buy nothing the threads do not already give.
#
# The threads are not about parallel segmentation throughput: on CPU a single
# inference already spreads across every core, so concurrent ones mostly share
# the same cores out. They are about not making quick requests wait behind slow
# ones. With the default single sync worker, gunicorn serves exactly one request
# at a time, which breaks the propagation design: propagation returns a job id
# and expects the client to poll /video/propagate/status, and those polls would
# queue behind any other user's segment call. Health checks would wait too.
#
# Safe to do because the service is already threaded: propagation runs its work
# on a background Thread while the worker serves requests. Shared state is
# behind locks (predictor pool, session maps, model load), each session gets its
# own predictor, and admission is gated on free memory, so extra concurrency
# is refused with "busy, retry" rather than allowed to exhaust RAM.
CMD ["gunicorn", "--bind", "0.0.0.0:5000", "--workers", "1", "--threads", "4", "--timeout", "300", "app:app"]
