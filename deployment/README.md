# GitLab Runner deployment: Debian 13 in Proxmox/LXC

This setup uses the internal `project-bbs/genieacs-cwb` GitLab repository as the
deployment source. A dedicated shell Runner inside the GenieACS LXC container
builds and deploys protected `master` pushes automatically.

The fork is a **1.3 development branch**, not an upstream stable release.
Validate it with test CPEs before moving production devices.

## Layout and update behavior

- `/opt/genieacs/releases/<commit>-<pipeline>/dist`: application and runtime
  dependencies; every deployment creates a separate release.
- `/opt/genieacs/current`: atomically switched release symlink.
- `/etc/genieacs`: persistent configuration, JWT secret, extensions and KPI
  mappings; deployments do not replace it.
- `/var/log/genieacs`: persistent debug/access logs; process logs use journald.
- MongoDB: a separate supported host, never installed, initialized, upgraded,
  restored or cleared by the pipeline.

Deployments run tests, type checks, ESLint and the production build before
switching releases. All four services restart, so active CPE sessions can be
interrupted: this is not a zero-downtime deployment. Readiness checks cover the
four services and ports, UI health and an NBI database query. A failed
activation restores the previous application release and fails the pipeline. On
the first deployment, failure stops the services.

Application rollback **does not undo database changes**. Back up MongoDB before
upgrades, review release notes and handle migrations separately. Old releases
are retained; monitor disk usage and remove only specifically identified
obsolete releases, never the active or rollback release.

## 1. Provision the container and database

Use an unprivileged Debian 13 LXC with systemd and persistent storage. A
starting allocation is 4 vCPU, 8 GB RAM and 30 GB disk; size for device count
and build load. Docker/nesting is not required.

The container must reach:

- The GitLab **web URL** for cloning and Runner coordination. The SSH remote
  `git@172.18.3.248:project-bbs/genieacs-cwb.git` is not the Runner URL.
- Your npm registry (public or approved internal mirror).
- The separate MongoDB host on TCP 27017.

Use MongoDB 7.0 on a supported OS, for example a separate Ubuntu 22.04
container, following the
[official installation guide](https://www.mongodb.com/docs/v7.0/tutorial/install-mongodb-on-ubuntu/).
Confirm CPU requirements on the Proxmox host. Do not install Ubuntu/Debian 12
MongoDB packages into Debian 13.

Enable MongoDB authentication; create an application user with `readWrite` on
the `genieacs` database. Restrict database access to the application container,
use TLS where appropriate, and configure off-host backups. Store its URI only in
the server configuration below, not in Git or CI logs.

## 2. Install Node.js and GitLab Runner

Run administration commands **inside the new container**, not on the Proxmox
host or the existing production server. Commands below assume a root shell; from
a non-root shell use `sudo -A`.

```bash
apt-get update
apt-get install -y ca-certificates curl gnupg git sudo xz-utils
```

Install Node.js **24 LTS**, including npm, system-wide at `/usr/bin/node`. Do
not use a personal NVM installation: systemd and the Runner need a stable path.
One option is the NodeSource repository; download and review its setup script
before executing it:

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x -o /root/nodesource-setup.sh
# Review /root/nodesource-setup.sh before executing:
bash /root/nodesource-setup.sh
apt-get install -y nodejs
/usr/bin/node --version
npm --version
```

Install GitLab Runner following the
[official repository instructions](https://docs.gitlab.com/runner/install/linux-repository/).
Match its major/minor version to the internal GitLab server; use the package
version selection instructions there if the server is older than the latest
Runner.

```bash
curl -fsSL https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.deb.sh \
  -o /root/gitlab-runner-repository.sh
# Review /root/gitlab-runner-repository.sh before executing:
bash /root/gitlab-runner-repository.sh
apt-get install -y gitlab-runner
```

If GitLab uses an internal CA, install the trusted CA into Debian's certificate
store and run `update-ca-certificates`. Do not disable TLS verification.

## 3. Create persistent application configuration

```bash
useradd --system --no-create-home --user-group --shell /usr/sbin/nologin genieacs
install -d -o gitlab-runner -g gitlab-runner -m 0755 /opt/genieacs
install -d -o gitlab-runner -g gitlab-runner -m 0755 /opt/genieacs/releases
install -d -o root -g genieacs -m 0750 /etc/genieacs /etc/genieacs/ext
install -d -o genieacs -g genieacs -m 0750 /var/log/genieacs
printf '{}\n' > /etc/genieacs/config.json
chown root:genieacs /etc/genieacs/config.json
chmod 0640 /etc/genieacs/config.json
install -o root -g root -m 0600 /dev/null /etc/genieacs/genieacs.env
```

Edit `/etc/genieacs/genieacs.env` locally with these settings. Replace the
MongoDB URI with your actual authenticated connection string; percent-encode
special characters in credentials. Do not paste secrets into chat.

```ini
NODE_OPTIONS=--enable-source-maps
GENIEACS_MONGODB_CONNECTION_URL=mongodb://USER:PASSWORD@MONGO_HOST:27017/genieacs?authSource=genieacs
GENIEACS_UI_AUTH_ENABLED=true
GENIEACS_UI_INTERFACE=127.0.0.1
GENIEACS_NBI_INTERFACE=127.0.0.1
GENIEACS_CWMP_INTERFACE=0.0.0.0
GENIEACS_FS_INTERFACE=0.0.0.0
GENIEACS_CWMP_WORKER_PROCESSES=2
GENIEACS_NBI_WORKER_PROCESSES=1
GENIEACS_FS_WORKER_PROCESSES=1
GENIEACS_UI_WORKER_PROCESSES=1
GENIEACS_EXT_DIR=/etc/genieacs/ext
GENIEACS_KPI_CONFIG_FILE=/etc/genieacs/kpi.json
GENIEACS_DEBUG_FILE=/var/log/genieacs/debug.yaml
```

Generate the JWT secret once without displaying it:

```bash
/usr/bin/node -e 'console.log("GENIEACS_UI_JWT_SECRET=" + require("node:crypto").randomBytes(64).toString("hex"))' \
  >> /etc/genieacs/genieacs.env
```

Keep this secret unchanged across updates. Systemd reads the root-only
environment file. Do not add `gitlab-runner` to the `genieacs` group.

## 4. Install the service template and limited restart permission

Use a checkout of this repository for the one-time installation. Do not copy
configuration from the old server without reviewing its secrets and endpoints.
From the checkout, as root:

```bash
install -o root -g root -m 0644 deployment/genieacs@.service \
  /etc/systemd/system/genieacs@.service
install -o root -g genieacs -m 0640 config/kpi.json /etc/genieacs/kpi.json
systemctl daemon-reload
systemctl enable genieacs@cwmp.service genieacs@nbi.service \
  genieacs@fs.service genieacs@ui.service
```

Do not start the units yet: the first pipeline creates `current`. The existing
source unit generator resolves release paths, so this deployment uses a template
pointing at the stable `current` symlink instead.

Run `visudo -f /etc/sudoers.d/genieacs-runner` and add exactly:

```sudoers
gitlab-runner ALL=(root) NOPASSWD: /usr/bin/systemctl restart genieacs@cwmp.service genieacs@nbi.service genieacs@fs.service genieacs@ui.service
gitlab-runner ALL=(root) NOPASSWD: /usr/bin/systemctl stop genieacs@cwmp.service genieacs@nbi.service genieacs@fs.service genieacs@ui.service
```

```bash
chmod 0440 /etc/sudoers.d/genieacs-runner
visudo -cf /etc/sudoers.d/genieacs-runner
systemd-analyze verify /etc/systemd/system/genieacs@.service
```

The Runner cannot install units, change secrets or administer MongoDB through
sudo. It can replace application code, which runs with the GenieACS user's
database privileges: **only trusted maintainers may run jobs on this Runner**.

## 5. Register a protected project Runner

In internal GitLab, open `project-bbs/genieacs-cwb`:

1. Protect `master` in **Settings > Repository > Protected branches**. Limit
   push/merge permissions to trusted maintainers; disable force pushes.
2. Open **Settings > CI/CD > Runners > New project runner**.
3. Set the tag to `genieacs-production`; disable **Run untagged jobs**.
4. Mark it **Protected** and lock it to this project. Do not allow merge-request
   pipelines to use this production Runner.
5. Register it inside the container:

   ```bash
   gitlab-runner register
   ```

   Use the GitLab **instance web URL** (not the repository SSH URL), the Runner
   authentication token shown by GitLab, and executor `shell`. Enter the token
   only in the local registration prompt.

6. In `/etc/gitlab-runner/config.toml`, set global `concurrent = 1` and this
   Runner's `limit = 1`. Do not publish this file: it contains the token.

   ```bash
   systemctl enable --now gitlab-runner
   systemctl restart gitlab-runner
   gitlab-runner verify
   runuser -u gitlab-runner -- /usr/bin/node --version
   runuser -u gitlab-runner -- npm --version
   ```

Confirm the Runner is online in GitLab. Under **Settings > CI/CD** enable
**Prevent outdated deployment jobs**. The resource group serializes this
pipeline, and the deploy script also refuses commits no longer at `master`.

The Runner fetches its own GitLab checkout with CI credentials. It does not use
the workstation's dual-push `origin` configuration or require your personal SSH
key.

## 6. First deployment and HTTPS

Review and commit `.gitlab-ci.yml` and `deployment/` along with the application
changes you intend to deploy. Push `master` to the internal GitLab remote:

```bash
git push cwb master
```

Alternatively, `git push origin master` pushes to both configured remotes on the
development workstation. Only the internal GitLab pipeline deploys.

Watch **Build > Pipelines**. Any test, type-check, dependency or build failure
must be corrected before deployment; the running release remains unchanged.

After the first successful pipeline:

```bash
readlink -f /opt/genieacs/current
systemctl status genieacs@cwmp genieacs@nbi genieacs@fs genieacs@ui --no-pager
curl --fail http://127.0.0.1:3000/health
journalctl -u genieacs@ui -n 100 --no-pager
```

The UI and NBI bind to loopback. For initial UI setup use an SSH tunnel from
your workstation:

```bash
ssh -L 3000:127.0.0.1:3000 ADMIN@NEW_CONTAINER_IP
```

Open `http://127.0.0.1:3000`, run the database initialization wizard once, and
immediately replace any default administrator password. Do not rerun
initialization on future deployments.

Before exposing the UI, install a reverse proxy with a trusted HTTPS certificate
to `127.0.0.1:3000`; allow long-running task requests with a 12-minute proxy
read timeout. Keep NBI private: it is not the authenticated UI. Restrict CWMP
7547 and FS 7567 to CPE networks using the Proxmox/network firewall. Configure
CWMP/FS TLS as required by your CPE deployment. Never expose MongoDB or
unauthenticated NBI publicly.

For custom UI/provisions, use `config/apply-config.mjs` only as a deliberate
administrator operation after reviewing its dry run. It expects a local
`config/config.json` and UI credentials. It is deliberately **not** run by CI:
routine code updates must not overwrite database-managed settings/provisions.

## 7. Subsequent updates and recovery

Push reviewed changes to protected `master`; the same pipeline deploys them.
Configuration, accounts, devices, firmware and KPI history stay in MongoDB and
persistent server directories.

For an application rollback, as root choose a known compatible release:

```bash
ls -1 /opt/genieacs/releases
ln -sfn /opt/genieacs/releases/KNOWN_COMMIT-PIPELINE /opt/genieacs/current.next
mv -Tf /opt/genieacs/current.next /opt/genieacs/current
systemctl restart genieacs@cwmp.service genieacs@nbi.service \
  genieacs@fs.service genieacs@ui.service
curl --fail http://127.0.0.1:3000/health
```

Do not race a manual rollback with a running pipeline. Pause the Runner first
and wait for its active job to finish. A later push will deploy `master` again.
For a persistent rollback, revert the problematic commit in Git and push it.
Database restores require a separate maintenance plan and compatible backups.
