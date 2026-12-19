#!/usr/bin/env bash
set -uo pipefail

# Crash-resilient overnight supervisor for Night Crew.
# Restarts "night-crew resume" automatically after unexpected crashes (e.g. SIGKILL / OOM)
# until the shift exits cleanly with code 0 or receives SIGTERM/SIGINT.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUN_DIR="${NIGHT_CREW_RUN_DIR:-${REPO_DIR}/runs}"
MAX_RESTARTS="${NIGHT_CREW_MAX_RESTARTS:-50}"
BACKOFF_SEC="${NIGHT_CREW_BACKOFF_SEC:-3}"

STOP_REQUESTED=0
CHILD_PID=""

handle_signal() {
  STOP_REQUESTED=1
  if [ -n "${CHILD_PID}" ] && kill -0 "${CHILD_PID}" 2>/dev/null; then
    kill -TERM "${CHILD_PID}" 2>/dev/null || true
  fi
}

trap handle_signal SIGTERM SIGINT

mkdir -p "${RUN_DIR}"
restarts=0

while [ "${STOP_REQUESTED}" -eq 0 ]; do
  node "${REPO_DIR}/dist/cli.js" resume --run-dir "${RUN_DIR}" "$@" &
  CHILD_PID=$!
  wait "${CHILD_PID}"
  EXIT_CODE=$?
  CHILD_PID=""

  if [ "${EXIT_CODE}" -eq 0 ] || [ "${STOP_REQUESTED}" -eq 1 ]; then
    exit "${EXIT_CODE}"
  fi

  restarts=$((restarts + 1))
  if [ "${restarts}" -gt "${MAX_RESTARTS}" ]; then
    echo "[supervisor] Max restarts (${MAX_RESTARTS}) reached; exiting with ${EXIT_CODE}" >&2
    exit "${EXIT_CODE}"
  fi

  echo "[supervisor] Night Crew exited with code ${EXIT_CODE}; restarting in ${BACKOFF_SEC}s (restart ${restarts}/${MAX_RESTARTS})..." >&2
  sleep "${BACKOFF_SEC}"
done
