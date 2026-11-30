#!/usr/bin/env bash
set -Eeuo pipefail
umask 022

if [[ ${CI_PROJECT_PATH:-} != project-bbs/genieacs-cwb ||
  ${CI_COMMIT_BRANCH:-} != master ||
  ${CI_COMMIT_REF_PROTECTED:-} != true ||
  ! ${CI_COMMIT_SHA:-} =~ ^[0-9a-f]{40}$ ||
  ! ${CI_PIPELINE_ID:-} =~ ^[0-9]+$ ]]; then
  echo "Deployment requires a protected master pipeline in project-bbs/genieacs-cwb." >&2
  exit 1
fi

git fetch origin master
if [[ $(git rev-parse FETCH_HEAD) != "$CI_COMMIT_SHA" ]]; then
  echo "Refusing to deploy an outdated master commit." >&2
  exit 1
fi

root=/opt/genieacs
release="$root/releases/$CI_COMMIT_SHA-$CI_PIPELINE_ID"
services=(genieacs@cwmp.service genieacs@nbi.service genieacs@fs.service genieacs@ui.service)
previous=""
if [[ -L "$root/current" ]]; then
  previous=$(readlink -e "$root/current")
elif [[ -e "$root/current" ]]; then
  echo "$root/current must be a symlink." >&2
  exit 1
fi

for service in cwmp nbi fs ui; do
  test -f "dist/bin/genieacs-$service"
done
mkdir "$release"
mkdir "$release/dist"
cp -a dist/. "$release/dist/"
(
  cd "$release/dist"
  npm ci --omit=dev --include=optional --no-audit --no-fund
)
chmod -R u=rwX,go=rX "$release"

healthy() {
  for service in "${services[@]}"; do
    if ! systemctl is-active --quiet "$service"; then
      echo "$service is not active." >&2
      return 1
    fi
  done
  node - <<'NODE' &&
const net = require("node:net");
Promise.all([7547, 7557, 7567, 3000].map(port => new Promise((resolve, reject) => {
  const socket = net.connect(port, "127.0.0.1");
  socket.setTimeout(3000);
  socket.on("connect", () => { socket.destroy(); resolve(); });
  socket.on("error", reject);
  socket.on("timeout", () => { socket.destroy(); reject(new Error(`Port ${port} timed out`)); });
}))).catch(error => { console.error(error); process.exitCode = 1; });
NODE
    curl --fail --silent --show-error --max-time 5 \
      http://127.0.0.1:3000/health --output /dev/null &&
    curl --fail --silent --show-error --max-time 5 \
      'http://127.0.0.1:7557/devices/?limit=1&projection=_id' --output /dev/null
}

wait_healthy() {
  for attempt in {1..30}; do
    if healthy; then return 0; fi
    sleep 2
  done
  echo "GenieACS failed its service, port, UI, or database readiness check." >&2
  return 1
}

rollback() {
  trap - ERR INT TERM
  echo "Deployment failed; restoring the previous release." >&2
  if [[ -n "$previous" ]]; then
    if ln -sfn "$previous" "$root/current.next" &&
      mv -Tf "$root/current.next" "$root/current" &&
      sudo -A /usr/bin/systemctl restart "${services[@]}" &&
      wait_healthy; then
      echo "Previous release restored: $previous" >&2
    else
      echo "ROLLBACK FAILED. Inspect the GenieACS services immediately." >&2
    fi
  else
    if ! sudo -A /usr/bin/systemctl stop "${services[@]}"; then
      echo "Failed to stop services after the first deployment failed." >&2
    else
      echo "Services stopped after the first deployment failed." >&2
    fi
    rm -f "$root/current"
    echo "No previous release exists; removed the active release symlink." >&2
  fi
  exit 1
}

trap rollback ERR INT TERM
ln -sfn "$release" "$root/current.next"
mv -Tf "$root/current.next" "$root/current"
sudo -A /usr/bin/systemctl restart "${services[@]}"
wait_healthy
trap - ERR INT TERM
echo "Deployed $CI_COMMIT_SHA to $release"
