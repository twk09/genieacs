#!/usr/bin/env bash
# Deploys the dist/ built by the CI job to the existing bbsacs01 installation
# (services genieacs-{cwmp,nbi,fs,ui}.service running from $APP_DIR/dist).
# Only dist/ is replaced; the checkout, config/ and MongoDB are left untouched.
set -Eeuo pipefail
umask 022

APP_DIR=${GENIEACS_APP_DIR:-/home/thiago/genieacs}
STATE_DIR="$APP_DIR/.deploy"
SERVICES=(genieacs-cwmp.service genieacs-nbi.service genieacs-fs.service genieacs-ui.service)
SYSTEMCTL=/usr/bin/systemctl

# One unit per call: sudoers grants "systemctl stop|start <unit>" per unit.
units() {
  local action=$1 service status=0
  for service in "${SERVICES[@]}"; do
    sudo -n "$SYSTEMCTL" "$action" "$service" || status=1
  done
  return "$status"
}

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

for service in cwmp nbi fs ui; do
  test -f "dist/bin/genieacs-$service"
done
test -d "$APP_DIR/dist"
test -f "$APP_DIR/config/config.json"

# Stage the new release next to the live dist/ (same filesystem, so the swap
# below is a pair of atomic renames).
mkdir -p "$STATE_DIR"
staged="$STATE_DIR/dist.$CI_COMMIT_SHA-$CI_PIPELINE_ID"
previous="$STATE_DIR/dist.previous"
rm -rf "$staged"
mkdir "$staged"
cp -a dist/. "$staged/"
rm -rf "$staged/node_modules"
(
  cd "$staged"
  npm ci --omit=dev --include=optional --no-audit --no-fund
)

healthy() {
  for service in "${SERVICES[@]}"; do
    if ! "$SYSTEMCTL" is-active --quiet "$service"; then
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
}))).catch(error => { console.error(error.message); process.exitCode = 1; });
NODE
    curl --fail --silent --show-error --max-time 5 \
      http://127.0.0.1:3000/health --output /dev/null &&
    curl --fail --silent --show-error --max-time 5 \
      'http://127.0.0.1:7557/devices/?limit=1&projection=_id' --output /dev/null
}

wait_healthy() {
  for _ in {1..30}; do
    if healthy; then return 0; fi
    sleep 2
  done
  echo "GenieACS failed its service, port, UI, or database readiness check." >&2
  return 1
}

rollback() {
  trap - ERR INT TERM
  echo "Deployment failed; restoring the previous dist/." >&2
  units stop || true
  if [[ -d "$previous" ]]; then
    rm -rf "$STATE_DIR/dist.failed"
    [[ -d "$APP_DIR/dist" ]] && mv -T "$APP_DIR/dist" "$STATE_DIR/dist.failed"
    if mv -T "$previous" "$APP_DIR/dist" &&
      units start && wait_healthy; then
      echo "Previous release restored. Failed build kept in $STATE_DIR/dist.failed" >&2
    else
      echo "ROLLBACK FAILED. Inspect the GenieACS services immediately." >&2
    fi
  else
    echo "No previous dist/ to restore. Inspect the GenieACS services immediately." >&2
  fi
  exit 1
}

trap rollback ERR INT TERM
units stop
rm -rf "$previous"
mv -T "$APP_DIR/dist" "$previous"
mv -T "$staged" "$APP_DIR/dist"
units start
wait_healthy
trap - ERR INT TERM

printf '%s %s %s\n' "$CI_COMMIT_SHA" "$CI_PIPELINE_ID" "$(date -Is)" >>"$STATE_DIR/deployed.log"
echo "Deployed $CI_COMMIT_SHA to $APP_DIR/dist (previous kept in $previous)."
