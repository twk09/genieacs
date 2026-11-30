# GitLab CI deployment to bbsacs01

The `deploy` job in `.gitlab-ci.yml` runs on a shell Runner on bbsacs01 for
each push to protected `master` in `project-bbs/genieacs-cwb`. It:

1. installs dependencies, runs tests, type checks and ESLint, and builds `dist/`
   in the Runner's own checkout;
2. stages the build in `/home/thiago/genieacs/.deploy/` and installs its runtime
   dependencies;
3. stops `genieacs-{cwmp,nbi,fs,ui}.service`, moves the live `dist/` to
   `.deploy/dist.previous`, moves the new build into `dist/` and starts the
   services;
4. checks that the services are active, ports 7547/7557/7567/3000 accept
   connections, the UI `/health` endpoint responds and NBI can query MongoDB.
   If a check fails, it restores the previous `dist/` and the pipeline fails.

The deploy only replaces `/home/thiago/genieacs/dist`. It does not touch the
git checkout, `config/` (including `config.json`), the systemd units or MongoDB.
Services restart, so active CPE sessions can be interrupted.
Deployed commits are logged in `/home/thiago/genieacs/.deploy/deployed.log`.

## One-time setup (as root on bbsacs01)

### 1. Install GitLab Runner and run it as `thiago`

The Runner must write to `/home/thiago/genieacs`, so it runs as `thiago`, the
same account as the services. Match the Runner version to the internal GitLab
server ([install instructions](https://docs.gitlab.com/runner/install/linux-repository/)):

```bash
curl -fsSL https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.deb.sh \
  -o /root/gitlab-runner-repository.sh
# Review the script before running it:
bash /root/gitlab-runner-repository.sh
apt-get install -y gitlab-runner curl git

# Replace the default service (runs as gitlab-runner) with one running as thiago
gitlab-runner uninstall
install -d -o thiago -g thiago /home/thiago/gitlab-runner
gitlab-runner install --user thiago --working-directory /home/thiago/gitlab-runner
systemctl enable --now gitlab-runner
```

Node and npm must be on the system PATH (`/usr/bin/node`), not in a personal
NVM install. Check that the version is recent enough for the toolchain
(Node 20 or newer; 24 LTS recommended):

```bash
runuser -u thiago -- node --version
runuser -u thiago -- npm --version
```

### 2. Allow `thiago` to stop and start only the GenieACS units

Run `visudo -f /etc/sudoers.d/genieacs-ci` and add exactly:

```sudoers
thiago ALL=(root) NOPASSWD: /usr/bin/systemctl stop genieacs-cwmp.service
thiago ALL=(root) NOPASSWD: /usr/bin/systemctl stop genieacs-nbi.service
thiago ALL=(root) NOPASSWD: /usr/bin/systemctl stop genieacs-fs.service
thiago ALL=(root) NOPASSWD: /usr/bin/systemctl stop genieacs-ui.service
thiago ALL=(root) NOPASSWD: /usr/bin/systemctl start genieacs-cwmp.service
thiago ALL=(root) NOPASSWD: /usr/bin/systemctl start genieacs-nbi.service
thiago ALL=(root) NOPASSWD: /usr/bin/systemctl start genieacs-fs.service
thiago ALL=(root) NOPASSWD: /usr/bin/systemctl start genieacs-ui.service
```

```bash
chmod 0440 /etc/sudoers.d/genieacs-ci
visudo -cf /etc/sudoers.d/genieacs-ci
runuser -u thiago -- sudo -n -l
```

### 3. Register the Runner

In internal GitLab, open `project-bbs/genieacs-cwb`:

1. **Settings > Repository > Protected branches**: protect `master`, allow
   push/merge only for trusted maintainers and disable force pushes.
2. **Settings > CI/CD > Runners > New project runner**: tag
   `genieacs-bbsacs01`, untick **Run untagged jobs**, tick **Protected**, and
   lock it to this project.
3. On bbsacs01:

   ```bash
   gitlab-runner register
   ```

   Use the GitLab **web URL** (not `git@172.18.3.248:...`), the token GitLab
   shows, and the `shell` executor. Type the token only into this prompt.
4. In `/etc/gitlab-runner/config.toml`, set `concurrent = 1` and the Runner's
   `limit = 1`, then run `systemctl restart gitlab-runner` and
   `gitlab-runner verify`.
5. **Settings > CI/CD > General pipelines**: enable
   **Prevent outdated deployment jobs**.

Anyone who can push to `master` can run code as `thiago` on this server, with
the services' database access. Keep `master` protected.

### 4. First run

Stop any `start-dev.sh` instance (`./stop-dev.sh`), then push:

```bash
git push cwb master
```

Watch **Build > Pipelines** in GitLab, then check on bbsacs01:

```bash
tail -n 3 /home/thiago/genieacs/.deploy/deployed.log
systemctl status genieacs-cwmp genieacs-nbi genieacs-fs genieacs-ui --no-pager
curl --fail http://127.0.0.1:3000/health
```

## Manual rollback

To go back to the previous build (as `thiago`):

```bash
cd /home/thiago/genieacs
for s in cwmp nbi fs ui; do sudo /usr/bin/systemctl stop genieacs-$s.service; done
mv -T dist .deploy/dist.bad && mv -T .deploy/dist.previous dist
for s in cwmp nbi fs ui; do sudo /usr/bin/systemctl start genieacs-$s.service; done
```

The next push to `master` deploys again. To keep the rollback, revert the
commit in git and push. Rollback does not undo database changes.

## Notes

- Do not run `npm run build` in `/home/thiago/genieacs` while the services are
  running: the build deletes and rewrites `dist/`. Let CI build instead.
- UI configuration and provisions (`config/apply-config.mjs`) are not applied
  by CI; run them yourself after a dry run.
- If the Runner and the CI jobs need different MongoDB or test settings, add
  them as masked, protected CI/CD variables in GitLab, not in the repository.
