# 9. Putting Annotate HQ on AWS

This guide puts Annotate HQ on one AWS EC2 instance, with https on a domain name, and shows how to
update it later. Do the sections in order. [08-deployment.md](08-deployment.md) explains the
backups in more detail.

## 1. Create the instance

Pick your region in the menu at the top right of the AWS console, for example `eu-west-3` (Paris).
Use the same region for everything below. If the console ever shows an empty list of things you
know you created, you are in the wrong region.

### Choose an instance type

There are two choices. Prices depend on the region, so check the console.

| Goal | Instance type | vCPU / GPU / RAM | Rough cost |
|---|---|---|---|
| GPU (recommended) | `g4dn.xlarge` | 4 vCPU, T4 GPU, 16 GB | ~$0.53/hr |
| CPU | `t3.xlarge` | 4 vCPU, no GPU, 16 GB | ~$0.17/hr |

- On CPU, image segmentation is usable, but video propagation is too slow.
- Do not use less than 16 GB of RAM.
- On a 16 GB machine you add one line to the settings file in step 11
  (`ANNOTATEHQ_WORKER_MEM_LIMIT=4g`).
- For 4K video, take a bigger instance (`g4dn.2xlarge`, 32 GB).

### Raise the vCPU quota (new accounts)

New accounts usually cannot launch a GPU instance yet. AWS starts them at a vCPU limit of 0, and
you must ask for capacity before your first launch.

Instance types are grouped, and each group has its own limit. Raising one limit does not raise the
other.

| Instance you want | Quota to raise | Ask for |
|---|---|---|
| `t3.xlarge` (CPU) | Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances | 8 |
| `g4dn.xlarge` (GPU) | Running On-Demand G and VT instances | 4 |

To request it:

1. In the console, search for **Service Quotas**, then open **AWS services** →
   **Amazon Elastic Compute Cloud (Amazon EC2)**.
2. Search for the quota name from the table and select it.
3. Click **Request increase at account level**, type the number and click **Request**.

The number counts vCPUs, not machines. A `t3.xlarge` has 4 vCPUs, so 8 leaves room to resize once.
Quotas are per region, so check that the region at the top right is the one you will deploy in.

A Standard request is often approved within minutes to a couple of hours, sometimes automatically.
A GPU request usually takes hours and can take a day. You get an email either way, and you can
follow the request under **Quota request history**.

### Launch the instance

In the console, search for **EC2**, then open **Instances** → **Launch instances**. Fill in the
form from top to bottom:

1. **Name**: `annotatehq-prod`.

2. **OS image (AMI)**: click **Ubuntu** and pick **Ubuntu Server 26.04 LTS (64-bit x86)**.

3. **Instance type**: `g4dn.xlarge` or `t3.xlarge`, as chosen above.

4. **Key pair**: **Create new key pair** → name `annotatehq-key` → type ED25519 → format `.pem` →
   **Create**. The browser downloads `annotatehq-key.pem`. Anyone who has this file can log in to
   the server. Move it to the `.ssh` folder in your home folder, then restrict its permissions.
   Otherwise ssh refuses to use it.

   **Windows** (PowerShell):

   ```powershell
   New-Item -ItemType Directory -Force "$HOME\.ssh"
   Move-Item "$HOME\Downloads\annotatehq-key.pem" "$HOME\.ssh\"
   icacls "$HOME\.ssh\annotatehq-key.pem" /inheritance:r
   icacls "$HOME\.ssh\annotatehq-key.pem" /grant:r "${env:USERNAME}:R"
   ```

   Check the permissions. Only your own account must be listed:

   ```powershell
   icacls "$HOME\.ssh\annotatehq-key.pem"
   ```

   **Mac or Linux** (Terminal):

   ```bash
   mkdir -p ~/.ssh
   mv ~/Downloads/annotatehq-key.pem ~/.ssh/
   chmod 400 ~/.ssh/annotatehq-key.pem
   ```

   Check the permissions. The line must start with `-r--------`:

   ```bash
   ls -l ~/.ssh/annotatehq-key.pem
   ```

5. **Network settings** → **Edit** → **Create security group**, named `annotatehq-sg`. The
   security group is the machine's firewall. Set "Allow SSH traffic from" to **My IP**:

   | Type | Port | Source | Why |
   |---|---|---|---|
   | SSH | 22 | **My IP** (from the Source dropdown) | Only you can log in |

   My IP allows SSH only from your current home or office address. If your internet provider
   changes that address one day and SSH stops connecting, update the rule: EC2 →
   **Security Groups** → `annotatehq-sg` → **Edit inbound rules** → change the SSH source.

6. **Configure storage**: **gp3**, with this size:
   - `g4dn` for real use: **200 GiB**. One upload can be 20 GB, and the streaming copies roughly
     double it.
   - CPU test: at least **60 GiB**. The images alone take about 20 GB.

7. Click **Launch instance**. Wait for **Instance state: Running** and
   **Status checks: 2/2 passed**. This takes a few minutes.

---

## 2. Give it a permanent address (Elastic IP)

A new instance gets a temporary public address, which changes at every stop and start. Attach a
permanent address now, so that you only ever use one address.

1. In the EC2 left menu, open **Network & Security** → **Elastic IPs** →
   **Allocate Elastic IP address** → **Allocate**.
2. Select the new address → **Actions** → **Associate Elastic IP address** → Resource type
   **Instance** → pick `annotatehq-prod` in the dropdown → leave "Private IP" as suggested →
   **Associate**.
3. Write the address down. It stays yours until you release it. Use it for everything from here
   on: SSH now, and your domain later.

AWS charges a few dollars a month for each public IPv4 address, an Elastic IP included. EC2's
pricing page has the current price. AWS also charges for an Elastic IP that is no longer attached
to anything, so if you ever terminate this machine, release the address too.

---

## 3. Log in for the first time

**On your own computer:**

**Windows** (PowerShell):

```powershell
ssh -i "$HOME\.ssh\annotatehq-key.pem" ubuntu@<your Elastic IP>
```

**Mac or Linux** (Terminal):

```bash
ssh -i ~/.ssh/annotatehq-key.pem ubuntu@<your Elastic IP>
```

The first connection asks "are you sure?". Type `yes`. You are now in the Linux shell of your EC2
instance. Everything below happens there unless a step says otherwise.

---

## 4. Update the system

The image AWS gives you can be weeks old. Bring it up to date and reboot once:

```bash
sudo apt update && sudo apt full-upgrade -y
sudo reboot
```

The reboot ends your SSH session. Wait a minute and connect again.

Ubuntu Server installs future security patches automatically (unattended-upgrades is on by
default), so you do not need to repeat this every week. Run the full upgrade and a reboot once a
month.

---

## 5. Install Docker

```bash
sudo apt install -y docker.io docker-compose-v2 git
sudo usermod -aG docker $USER
exit
```

The `exit` is needed because the group change applies only to a new login. Connect again and
check:

```bash
docker ps
```

An empty table means Docker works. A permission error means you have not logged in again yet.

---

## 6. GPU driver and container toolkit (GPU instance only; skip on a CPU machine)

A bare Ubuntu image has no GPU driver. You install two layers: the driver, which lets the machine
use the GPU, then the container toolkit, which lets Docker pass the GPU into a container.

1. Install the driver and reboot:

   ```bash
   sudo apt install -y ubuntu-drivers-common
   sudo ubuntu-drivers install --gpgpu
   sudo reboot
   ```

2. Wait a minute and connect again. Then install `nvidia-smi`. It is in a separate nvidia-utils
   package, which `ubuntu-drivers install --gpgpu` does not install on 26.04:

   ```bash
   sudo apt install -y nvidia-utils-595-server
   ```

3. Check the driver:

   ```bash
   nvidia-smi
   ```

   You must see a table that names a **Tesla T4**, with **CUDA Version** 13.0 or higher at its top
   right. The AI service's PyTorch needs a driver for CUDA 13. With an older driver, the AI
   service runs on the processor without any warning.

4. Install the container toolkit:

   ```bash
   curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
   curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
   sudo apt update && sudo apt install -y nvidia-container-toolkit
   sudo nvidia-ctk runtime configure --runtime=docker
   sudo systemctl restart docker
   ```

5. Check that the GPU is visible from inside a container:

   ```bash
   docker run --rm --gpus all nvidia/cuda:12.4.0-base-ubuntu22.04 nvidia-smi
   ```

   If it shows the same T4 table, this step is done.

---

## 7. Move the code onto the server

Make a folder for the code and download the code from GitHub. Use the repository's address from
its GitHub page (the **Code** button):

```bash
sudo mkdir -p /opt/annotatehq && sudo chown $USER /opt/annotatehq
git clone https://github.com/AnnotateHQ/Annotate-HQ.git /opt/annotatehq
cd /opt/annotatehq
```

If the clone prints the repository name and a progress count, it worked.

### If your copy of the repository is private

GitHub then refuses the clone unless the server proves it has access. Give the server a key of
its own.

1. On the server, create the key:

   ```bash
   ssh-keygen -t ed25519 -C "annotatehq-deploy" -f ~/.ssh/annotatehq_deploy -N ""
   ```

   This creates two files in `/home/ubuntu/.ssh/` (`~` is short for your home folder):

   | File | What it is | Where it goes |
   |---|---|---|
   | `annotatehq_deploy` | The private half, which is the actual secret | Stays on this server. Never copy it anywhere. |
   | `annotatehq_deploy.pub` | The public half, safe to show anyone | Goes to GitHub in the next step |

   GitHub stores the public half and then lets in whoever has the matching private half. Only
   this server has it, so `git clone` works from this server and from nowhere else.

2. Print the public half:

   ```bash
   cat ~/.ssh/annotatehq_deploy.pub
   ```

   It prints one long line that starts with `ssh-ed25519`. Select it and copy it.

3. Whoever manages the repository on GitHub adds this line under the repository's **Settings** →
   **Deploy keys** → **Add deploy key**, with "Allow write access" left unticked. Wait until that
   is done.

4. Back on the server, tell SSH to use this key for GitHub, then download the code:

   ```bash
   printf "Host github.com\n  IdentityFile ~/.ssh/annotatehq_deploy\n" >> ~/.ssh/config
   sudo mkdir -p /opt/annotatehq && sudo chown $USER /opt/annotatehq
   git clone git@github.com:<owner>/Annotate-HQ.git /opt/annotatehq
   cd /opt/annotatehq
   ```

   The first contact with GitHub asks "are you sure you want to continue connecting?". Type
   `yes`. If it says "Permission denied (publickey)", the public half did not reach GitHub
   correctly. Copy and paste it again, and make sure you copy the entire line.

---

## 8. Start the build

The build takes 10 to 20 minutes and needs no configuration. Start it now and do steps 9 and 10
while it runs. The stack itself starts later, in step 11, once the settings file exists.

### Run the build inside tmux

If your SSH connection drops (a wifi drop, the laptop going to sleep, closing the lid), everything
running in that session stops with it. A build twelve minutes in would be lost. `tmux` keeps the
work running on the server whether or not you are connected to it.

```bash
sudo apt install -y tmux
tmux new -s build
```

A green bar appears at the bottom of the window: you are now inside the tmux session. Run the
build below in it.

- To detach and leave the build running, press `Ctrl+B`, release, then press `D`.
- To see it again later, run `tmux attach -t build`.
- You can close PowerShell (Windows) or Terminal (Mac, Linux) completely. The build keeps running.

### Build

**GPU machine:**

```bash
cd /opt/annotatehq
POSTGRES_PASSWORD=build-only docker compose -f infrastructure/docker/docker-compose.yml -f infrastructure/docker/docker-compose.prod.yml build
```

**CPU machine** (adds the file that stops Docker from asking for a GPU):

```bash
cd /opt/annotatehq
POSTGRES_PASSWORD=build-only docker compose -f infrastructure/docker/docker-compose.yml -f infrastructure/docker/docker-compose.prod.yml -f infrastructure/docker/docker-compose.cpu.yml build
```

The production file refuses to run without a database password, even for a build. That is why
the command sets `POSTGRES_PASSWORD=build-only`. The build never uses it. The real password goes
into the settings file in step 11.

Leave the build running. For the next steps, open a second window (PowerShell on Windows, Terminal
on a Mac) with a new ssh session, or come back when the build is done.

---

## 9. Get a domain name

A domain name is a readable name that DNS turns into your Elastic IP. Pick one of three ways:

**A. DuckDNS: free and instant (recommended to start).** There is nothing to buy. You sign in with
an account you already have, and https works normally on it.

1. Open <https://www.duckdns.org> and sign in with one of the buttons (GitHub, Google, ...).
2. In the **domains** box, type a name of your choice and click **add domain**. You now have
   `<your-name>.duckdns.org`.
3. Ignore the install and cron instructions on the site. They are for home addresses that change,
   and yours will not change.

**B. Buy a domain through AWS.** Open Route 53 → **Registered domains** → **Register domains** and
pick a name (about $14 a year). It takes minutes to hours, and AWS emails you. AWS creates a
**hosted zone** for the domain automatically.

**C. Use a domain you already own elsewhere** (OVH, Namecheap, ...). Keep it there. A subdomain
like `annotate.existing-domain.com` costs nothing extra.

The rest of this guide writes `<your-name>.duckdns.org`. Put your own name in its place.

### 9b. Point the domain at the Elastic IP

- **DuckDNS (A):** in the domains table, paste the Elastic IP from step 2 into the current ip field
  of your name, and click update ip. If a different address is already there from an earlier
  attempt, replace it. The Elastic IP is the right one.
- **Route 53 (B):** open Route 53 → **Hosted zones** → your domain → **Create record**. Leave the
  name empty, or type a subdomain such as `annotate`. Choose type **A**, enter the Elastic IP as
  the value and click **Create records**.
- **Elsewhere (C):** in your registrar's DNS page, add an **A** record for the subdomain, with the
  Elastic IP as its value.

Then check it on the server:

```bash
getent hosts <your-name>.duckdns.org
```

It must print the Elastic IP. DuckDNS is usually instant. Records at a registrar can take
minutes, rarely up to an hour. Do not continue until this is right. The https step fails without
it, and after too many failed attempts the certificate authority refuses new certificates for that
name for a while.

---

## 10. Open ports 80 and 443

In the EC2 left menu, open **Network & Security** → **Security Groups**, select `annotatehq-sg`,
then the **Inbound rules** tab → **Edit inbound rules**. Click **Add rule** twice and add:

| Type | Source | Why |
|---|---|---|
| HTTP | Anywhere-IPv4 (`0.0.0.0/0`) | Let's Encrypt checks over port 80 that you own the domain, and uses it again for renewals |
| HTTPS | Anywhere-IPv4 (`0.0.0.0/0`) | The site your annotators visit |

---

## 11. Security settings, then first start

### Create the settings file and the secrets

These commands copy the example settings file, make it readable only by you, and print a long
random string. That string is your JWT secret: the key the platform uses to sign every login
session, so that nobody can forge a login as someone else. It must be long, random and private,
which is why you generate it instead of typing one.

```bash
cd /opt/annotatehq
cp infrastructure/envs/.env.production.example infrastructure/docker/.env
chmod 600 infrastructure/docker/.env
python3 -c "import secrets; print(secrets.token_urlsafe(64))"
```

You also need six passwords. Generate them the same way:

```bash
python3 -c "import secrets; [print(secrets.token_urlsafe(32)) for _ in range(6)]"
```

It prints six random strings, one per line. Keep the terminal open: you paste them in the next
step.

### Fill in the settings file

Open the file:

```bash
nano infrastructure/docker/.env
```

nano is a text editor in the terminal. The arrow keys move the cursor; there is no mouse. To save,
press Ctrl+O, then Enter. To quit, press Ctrl+X.

The file already contains the lines below with example values, plus explanatory comments. Edit
the existing lines; do not paste a new file. Find each of these lines and give it your value:

```
ANNOTATEHQ_DEBUG=false
ANNOTATEHQ_JWT_SECRET_KEY=<the long random string you generated first>
POSTGRES_PASSWORD=<random string 1>
ANNOTATEHQ_APP_DB_PASSWORD=<random string 2>
ANNOTATEHQ_DATABASE_URL=postgresql+asyncpg://annotatehq_app:<random string 2 again>@postgres:5432/annotatehq
ANNOTATEHQ_WORKER_DB_PASSWORD=<random string 3>
ANNOTATEHQ_WORKER_DATABASE_URL=postgresql+asyncpg://annotatehq_worker:<random string 3 again>@postgres:5432/annotatehq
REDIS_PASSWORD=<random string 4>
BROKER_PASSWORD=<random string 5>
BROKER_WORKER_PASSWORD=<random string 6>
ANNOTATEHQ_CORS_ORIGINS=["https://<your-name>.duckdns.org"]
```

Two more lines are in the file but commented out with a `#`:

- Remove the `#` in front of `ANNOTATEHQ_DOMAIN` and set it to your name.
- On a 16 GB machine, also remove the `#` in front of `ANNOTATEHQ_WORKER_MEM_LIMIT` and set it to
  `4g`.

```
ANNOTATEHQ_DOMAIN=<your-name>.duckdns.org
ANNOTATEHQ_WORKER_MEM_LIMIT=4g
```

Every other line of the file can stay as it is. [15-settings-reference.md](15-settings-reference.md)
explains each setting.

### What ANNOTATEHQ_DEBUG=false does

`ANNOTATEHQ_DEBUG` switches between debug mode and production mode.

With `false`, the backend runs a set of checks before it starts, and refuses to start if, for
example:

- the JWT secret is one of the example values written in the repository, which anyone can read;
- the database URL still contains development values like `localhost` or `annotatehq_dev`, or the
  template's `CHANGE_ME` value;
- a Redis or job queue password is still the example one.

The same setting decides whether strangers can sign up. Registration is open by default in debug
mode and closed otherwise.

If this setting stayed `true` on a public server, the app would skip these checks and start even
on the example values. With the published example signing key, anyone who has read the repository
could forge a login token for a superuser. Anyone who found your address could also create an
account.

If the first start fails at once with a configuration error, these checks found a problem. Read
which value the error names, fix it and start again.

### Tell compose which files to use, once

Every `docker compose` command needs the list of compose files. Set the list once in the
`COMPOSE_FILE` environment variable, which compose reads automatically:

**GPU machine:**

```bash
echo 'export COMPOSE_FILE=infrastructure/docker/docker-compose.yml:infrastructure/docker/docker-compose.prod.yml:infrastructure/docker/docker-compose.tls.yml' >> ~/.bashrc
source ~/.bashrc
```

**CPU machine** (adds the no-GPU file):

```bash
echo 'export COMPOSE_FILE=infrastructure/docker/docker-compose.yml:infrastructure/docker/docker-compose.prod.yml:infrastructure/docker/docker-compose.cpu.yml:infrastructure/docker/docker-compose.tls.yml' >> ~/.bashrc
source ~/.bashrc
```

The paths in the list start from `/opt/annotatehq`, so run every `docker compose` command below
from that folder.

### First start

```bash
cd /opt/annotatehq
docker compose up -d --build
docker compose ps
```

This takes a few minutes. Step 8 already built the images, so `--build` has nothing to redo, and
the time goes on downloading the AI model (about 900 MB). Every service should reach **running**,
and **(healthy)** where it has a health check.

---

## 12. Create your admin account

Replace the email address and the name in this command with your own, then run it:

```bash
docker compose exec backend python -m src.cli create-superuser --email you@example.com --name "Your Name"
```

It asks for the password: at least 12 characters, with an uppercase letter, a lowercase letter and
a digit. This account is the platform superuser: it can create organizations, and see and change
everything on the platform.

---

## 13. Log in over https

Open `https://<your-name>.duckdns.org` (with your own name) in Edge, Chrome or Safari. Firefox is
not supported. If you see the padlock and the login page, the whole chain works: DNS, Caddy, the
certificate and the app. The first visit can take about 10 seconds while the certificate is
issued.

You can also check from the server:

```bash
curl -I https://<your-name>.duckdns.org
```

`HTTP/2 200` means it works. If you get a certificate error instead, read the proxy's log:

```bash
docker compose logs caddy --tail 30
```

The usual causes are that the name does not point at this server yet (step 9b), or that ports 80
and 443 are not open (step 10). Fix the cause, then run `docker compose restart caddy`.

Log in with the superuser account, then create your organization and a workspace.

---

## 14. Create accounts for the team

You can create the accounts yourself, or let the team create their own.

### Create the accounts yourself

1. Sign in, then click **Admin Panel** in the left menu → **Create user**.
2. Fill in the person's name, email and a temporary password (at least 12 characters, with an
   uppercase letter, a lowercase letter and a digit). Leave **Platform superuser** unticked.
   Creating an account is a sensitive action, so the form also asks for your password: type it in
   **Your own password**.
3. Add the person to your organization: **Settings** → **Members** → **Add member**, by their
   email, with the right role.
4. Send them the address (`https://<your-name>.duckdns.org`), their email and the temporary
   password.
5. Ask them to change their password at their first sign-in. They click their name at the bottom
   left of the menu, then **Change Password** on their account page.

The app does not force the change, so check with each person that they did it. If someone forgets
their password, a superuser sets a new temporary one in **Admin Panel**. This also signs them out
everywhere.

### Let them create their accounts

Sign-up is closed on a production server. Open it while your team signs up:

1. Open sign-up:

   ```bash
   echo 'ANNOTATEHQ_ALLOW_REGISTRATION=true' >> infrastructure/docker/.env
   docker compose up -d backend
   ```

2. Send them `https://<your-name>.duckdns.org` and have them register.
3. Add them to your organization with the right roles: **Settings** → **Members**, by their email.
   Their account must exist first.
4. Close sign-up again:

   ```bash
   sed -i '/ANNOTATEHQ_ALLOW_REGISTRATION/d' infrastructure/docker/.env
   docker compose up -d backend
   ```

---

## 15. How to update the platform

When changes are pushed to GitHub, the server does not pick them up by itself. It keeps running the
version it was built from until you update it. An update takes about 15 minutes. Most of that time
is the build, while the running version keeps working. The site is down for only a minute or two
at the end.

### Before you start

1. Pick a quiet moment. Ask everyone to **save their work and close their Annotate HQ tabs**. A
   page left open keeps running the version it loaded. After the update, everyone reloads the page
   (F5 on Windows, Cmd+R on a Mac) before working again.
2. Check that no video is being processed. While one is, its dataset page shows
   "Processing video…". A video that is being processed during the update has to be reprocessed
   afterwards.

### Update

Connect to the server (step 3), then start a tmux session:

```bash
cd /opt/annotatehq
tmux new -s update
```

1. **Back up the database:**

   ```bash
   bash infrastructure/scripts/backup-db.sh
   ```

   The new file appears in `/opt/annotatehq/backups/`. It is your way back if the update goes
   wrong.

2. **Get the new version:**

   ```bash
   git pull
   ```

   It lists the files that changed. Git does not track your settings file, so it is never
   touched. If `infrastructure/envs/.env.production.example` is in the list, open it and compare it
   with your settings file. Add any new required value to `infrastructure/docker/.env` before
   step 4. If one is missing, the platform refuses to start and its log names the missing value
   (see [If something goes wrong](#if-something-goes-wrong) below).

3. **Build it while the running version keeps working:**

   ```bash
   docker compose build
   ```

   This takes 10 to 20 minutes, mostly for the AI service. If your SSH connection drops, the build
   keeps running. `tmux attach -t update` brings it back.

4. **Switch to the new version:**

   ```bash
   docker compose up -d
   ```

   Docker replaces only the containers whose image changed. The database, the videos and the AI
   models are kept. If the update changes the database structure, the backend updates the database
   as it starts, which can take a minute or two.

5. **Check it:**

   ```bash
   docker compose ps
   ```

   Every service shows **running**, and **(healthy)** where it has a health check (`caddy` shows
   `Up`). Then open the site and reload the page (Ctrl+F5 on Windows, Cmd+Shift+R on a Mac).

6. **Free the disk space** taken by the replaced images (several GB each time):

   ```bash
   docker image prune -f
   ```

### If something goes wrong

The logs say why a service does not start:

```bash
docker compose logs backend --tail 50
docker compose logs celery --tail 50
```

If the log names a setting, fix it in `infrastructure/docker/.env` and run `docker compose up -d`
again.

To go back to the previous version while you sort it out, find it in the list of versions and
return to it:

```bash
git log --oneline -5
git checkout <the code of the version before, e.g. 3acd65b>
docker compose up -d --build
```

If the new version had already updated the database, the previous version may not start on it.
In that case, bring the database back to the backup of step 1 (see "Restoring into the live stack"
in [08-deployment.md](08-deployment.md#restoring-into-the-live-stack)):

1. Remove the new version's app containers.
2. Restore the backup with `infrastructure/scripts/restore-db.sh`.
3. Only then start the previous version.

Once the problem is fixed, run `git checkout master` and update again.

### Trying a version before everyone gets it

Changes are sometimes prepared on a separate branch first. To run one on the server, replace
step 2 with:

```bash
git fetch
git checkout <branch name>
git pull
```

To come back to the main version afterwards, run `git checkout master` and `git pull`, then
steps 3 to 5.
