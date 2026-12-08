# Annotate HQ

To get a message when there are new updates and hotfixes, click
**Watch > Custom > Releases + Discussions** at the top of this page. As new features are being
added, feel free to suggest features that you'd like to see next in Discussions. You can also
report bugs that you encounter.

## Where to start

- To try it on your own computer, follow steps 1 to 6 below.
- To put it on a server for your team on AWS, follow
  [Documentation/09-aws-step-by-step.md](Documentation/09-aws-step-by-step.md).

## What you need

- A computer with at least 16 GB of memory and about 40 GB of free disk space. The Docker images
  take about 20 GB.
- Docker, with Docker Compose 2.24.4 or newer.
- Edge, Chrome or Safari. Firefox is not supported.
- An NVIDIA graphics card is optional. It makes the AI tools much faster.

---

## 1. Install Docker

### Windows or Mac

Download **Docker Desktop** from <https://www.docker.com/products/docker-desktop/> and run the
installer.

### Linux (Ubuntu)

1. Install Docker and give your account access to it:

   ```bash
   sudo apt update
   sudo apt install -y docker.io docker-compose-v2
   sudo usermod -aG docker $USER
   ```

2. Log out and log back in, or restart.

3. Check the installation:

   ```bash
   docker compose version
   docker ps
   ```

   The first command prints a version number. It must be 2.24.4 or newer, because older versions
   refuse the platform's compose files. If yours is older, install Docker with Docker's own
   instructions for Ubuntu: <https://docs.docker.com/engine/install/ubuntu/>. The second command
   prints an empty table.

---

## 2. Download the code

Clone the repository with git:

```bash
git clone https://github.com/AnnotateHQ/Annotate-HQ.git
cd Annotate-HQ
```

You can also download a ZIP from the **Code** button on the repository's GitHub page. Updating a
ZIP copy is then done by hand, as step 7 explains.

---

## 3. Build and start

1. Go to the folder that contains the Docker files:

   ```bash
   cd infrastructure/docker
   ```

2. Build and start the platform.

   With an NVIDIA graphics card:

   ```bash
   docker compose up -d --build
   ```

   Without one, and on a Mac:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.cpu.yml up -d --build
   ```

The first build takes 10 to 20 minutes. Later starts take seconds.

The AI service then downloads its model, about 900 MB, and checks it against its published SHA-256
hash. This takes a few more minutes. The AI tools are not ready until it finishes, but everything
else already works.

---

## 4. Check that it runs

```bash
docker compose ps
```

The list shows `backend`, `celery`, `frontend`, `postgres`, `redis`, `broker`, `sam2`, `totalseg`
and `tracker`. Each status starts with **Up**. All of them except `tracker` also show
**(healthy)**.

`sam2` is the last to become healthy, once its model is downloaded. If a service still shows
**starting**, wait a minute and run the command again.

---

## 5. Create your admin account

Still in `infrastructure/docker`, run this with your own email and name:

```bash
docker compose exec backend python -m src.cli create-superuser --email you@example.com --name "Your Name"
```

The command asks for a password twice. The password needs at least 12 characters, with an
upper-case letter, a lower-case letter and a digit.

This account is the platform administrator. It can create organizations, see everything, and
manage every account from the **Admin Panel**.

---

## 6. Open it

Open <http://localhost:3000> in Edge, Chrome or Safari and sign in with the account from step 5.

The user guides for the larger features:

- Tracking objects through a whole video, and making a sample from the places an event was tagged:
  [Documentation/11-tracking-and-clips.md](Documentation/11-tracking-and-clips.md)
- Writing text on frames: [Documentation/12-text-on-frames.md](Documentation/12-text-on-frames.md)
- Training and running an object detector:
  [Documentation/13-object-detection.md](Documentation/13-object-detection.md)
- CT scans: [Documentation/14-ct-scans.md](Documentation/14-ct-scans.md)

---

## 7. Update the platform

Updating keeps all accounts, organizations, videos, scans and annotations.

Before you start, ask everyone to save their work and close their Annotate HQ tabs. Check that no
video or scan is still being processed.

### Step 1: Back up the database

Make a copy of the database in case something goes wrong, and note the version you have. From
`infrastructure/docker`:

```bash
docker compose exec postgres pg_dump -U annotatehq -Fc -f /tmp/annotatehq-before-update.dump annotatehq
docker compose cp postgres:/tmp/annotatehq-before-update.dump annotatehq-before-update.dump
git rev-parse --short HEAD
```

The copy is the file `annotatehq-before-update.dump` in that folder. The last command prints the
version you have. Keep both until the new version works.

### Step 2: Get the new version

From the same folder:

```bash
git pull
```

With a ZIP instead of git:

1. Unpack the new ZIP into a new folder.
2. Move `backend/uploads` and `backend/hls` from the old folder into the new one. Move
   `infrastructure/docker/.env` too, if you made one.
3. Continue in the new folder.

Docker stores the database outside the folder, so it does not need to be moved.

### Step 3: Build and start

From `infrastructure/docker`, run the same command as in step 3 above.

With an NVIDIA graphics card:

```bash
docker compose up -d --build
```

Without one, and on a Mac:

```bash
docker compose -f docker-compose.yml -f docker-compose.cpu.yml up -d --build
```

The running version keeps working while the new one builds, and is then replaced. If the new
version changes the database, the database is updated automatically at start. This can take a
minute or two.

### Step 4: Check it

Run `docker compose ps` as in step 4. Then reload the page in your browser: Ctrl+F5 on Windows and
Linux, Cmd+Shift+R on a Mac.

### Step 5: Free the disk space

The replaced images take several GB. Remove them:

```bash
docker image prune -f
```

---

## Notes for Linux

**Files private by default.** Some computers, such as university or locked-down machines, make new
files private by default. The platform then cannot read its own code and keeps restarting. Run
this command once from the downloaded folder, then start the platform again:

```bash
chmod -R a+rX backend/src backend/alembic infrastructure/postgres
```

**Deleting the video folders.** Once you have used the platform, `backend/uploads` and
`backend/hls` belong to the platform's own user account. Videos deleted in the platform are removed
normally. To delete those folders by hand, or the whole downloaded folder, you need `sudo`.

---

## Licence and third-party components

Annotate HQ's own code is under the Stanford Academic Software License ([LICENSE](LICENSE)), for
academic or personal, non-commercial use only. For commercial use, contact otl@stanford.edu.

Annotate HQ uses the following models and libraries. Each one is under its own licence.

- **SAM 2** (Meta) is the segmentation model behind the AI tools. Its code is installed in the AI
  service's image, and the SAM 2.1 checkpoints are downloaded when the service first starts. The
  code and checkpoints are under the Apache License 2.0
  (<https://github.com/facebookresearch/sam2>).
- **YOLOX** (Megvii) is the object detector. Part of its code is copied into
  [infrastructure/sam2-service/yolox_vendor](infrastructure/sam2-service/yolox_vendor/), with its
  licence and a notice of what was taken and changed. Its COCO-trained weights are downloaded from
  its releases. Apache License 2.0 (<https://github.com/Megvii-BaseDetection/YOLOX>).
- **TotalSegmentator** finds organs on CT scans. Only its "total" task is used. The code and
  weights of that task are under the Apache License 2.0
  (<https://github.com/wasserth/TotalSegmentator>). Its authors ask that work using it cite their
  paper and nnU-Net, on which it is built:
  - Wasserthal et al., "TotalSegmentator: Robust Segmentation of 104 Anatomic Structures in CT
    Images", Radiology: Artificial Intelligence, 2023.
  - Isensee et al., "nnU-Net: a self-configuring method for deep learning-based biomedical image
    segmentation", Nature Methods, 2021.

The Python and npm packages are listed in `backend/pyproject.toml`, `backend/constraints.txt`, the
two AI services' `requirements.txt` files and `frontend/package.json`. Each package is under its
own licence.

This repository contains no built images. The images you build download more software, each under
its own terms. Among them:

- ffmpeg from Debian, with libx264 (GPL), in the backend image
- connected-components-3d (LGPL-3.0 or later) in the TotalSegmentator image
- NVIDIA's CUDA libraries (NVIDIA's licence) in the AI service's image

Anyone who distributes built images takes on those licences.
