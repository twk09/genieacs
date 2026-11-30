#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PID_DIR="$ROOT_DIR/.dev/pids"
SERVICES=(genieacs-cwmp genieacs-nbi genieacs-fs genieacs-ui)

case "${1:-}" in
  -h|--help)
    cat <<EOF
Usage: $(basename "$0")

Stops the GenieACS services started by start-dev.sh (tracked in $PID_DIR).
Services installed as systemd units are not touched; stop those with:
  sudo systemctl stop ${SERVICES[*]}
EOF
    exit 0
    ;;
  "") ;;
  *) echo "Unknown option: $1 (use --help)" >&2; exit 2 ;;
esac

stopped=0

process_matches() {
  local pid="$1"
  local executable="$2"
  ps -p "$pid" -o args= 2>/dev/null | grep -Fq -- "$executable"
}

for service in "${SERVICES[@]}"; do
  pid_file="$PID_DIR/$service.pid"
  [[ -f "$pid_file" ]] || continue

  pid="$(<"$pid_file")"
  executable="$ROOT_DIR/dist/bin/$service"
  if [[ ! "$pid" =~ ^[0-9]+$ ]] || ! kill -0 "$pid" 2>/dev/null || \
    ! process_matches "$pid" "$executable"; then
    echo "Removing stale PID file for $service."
    rm -f "$pid_file"
    continue
  fi

  kill -TERM "$pid"
  for _ in {1..50}; do
    if ! kill -0 "$pid" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done

  if kill -0 "$pid" 2>/dev/null && process_matches "$pid" "$executable"; then
    echo "$service did not stop gracefully; sending SIGKILL."
    kill -KILL "$pid" 2>/dev/null || true
  fi

  rm -f "$pid_file"
  echo "Stopped $service (pid $pid)."
  stopped=$((stopped + 1))
done

if (( stopped == 0 )); then
  echo "No services started by start-dev.sh were running."
  if pgrep -f -- "$ROOT_DIR/dist/bin/genieacs-" >/dev/null 2>&1; then
    echo "GenieACS processes are still running, probably as systemd units. Stop them with:"
    echo "  sudo systemctl stop ${SERVICES[*]}"
  fi
fi