# A patch release on a named Debian release, so a rebuild starts from the
# same Python. Debian's own packages (ffmpeg below) follow that release's
# security updates.
FROM python:3.11.15-slim-trixie

WORKDIR /app

ENV PYTHONPATH=/app \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# pyproject.toml declares ranged requirements; constraints.txt locks the exact
# transitive closure, so two builds install the same Python packages.
COPY pyproject.toml constraints.txt ./
# The base image's pip and setuptools trail their own security fixes; they stay
# in the image at runtime, so bring them to a known-good version before using
# them. Pinned like everything else: "whatever is newest that day" would make
# two builds of the same commit differ. Raise these when updating constraints.
RUN pip install --no-cache-dir "pip==26.2.1" "setuptools==84.0.0" \
    && pip install --no-cache-dir . -c constraints.txt

COPY . .

# The code stays root's, readable by the app's account but not writable:
# the video worker runs as that account and opens uploaded files with ffmpeg,
# and code it could rewrite would keep an exploit across restarts. Only the
# video folders belong to the account. Everything is made readable by anyone
# (a+rX) because COPY keeps the checkout's file modes, and a checkout made
# under a strict umask (027, 077) would leave files the app's account cannot
# read.
RUN addgroup --system annotatehq && adduser --system --ingroup annotatehq annotatehq \
    && chmod -R a+rX /app \
    && mkdir -p /app/uploads /app/hls \
    && chown annotatehq:annotatehq /app/uploads /app/hls \
    && chmod +x entrypoint.sh

USER annotatehq

ENTRYPOINT ["./entrypoint.sh"]
CMD ["uvicorn", "src.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "4"]
