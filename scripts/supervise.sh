#!/usr/bin/env bash
set -uo pipefail

# Crash-resilient, session-independent overnight supervisor for Night Crew.
# - Ignores SIGHUP so parent shell/session teardown cannot stop the shift.
# - Writes a 60-second heartbeat to <RUN_DIR>/heartbeat.txt and logs lifecycle events to <RUN_DIR>/supervisor.log.
# - Restarts "night-crew resume" automatically after unexpected crashes (e.g. SIGKILL / OOM)
#   until the shift exits cleanly with code 0 or receives SIGTERM/SIGINT.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUN_DIR="${NIGHT_CREW_RUN_DIR:-${REPO_DIR}/runs}"
MAX_RESTARTS="${NIGHT_CREW_MAX_RESTARTS:-50}"
BACKOFF_SEC="${NIGHT_CREW_BACKOFF_SEC:-3}"
HEARTBEAT_SEC="${NIGHT_CREW_HEARTBEAT_SEC:-60}"

mkdir -p "${RUN_DIR}"
SUPERVISOR_LOG="${RUN_DIR}/supervisor.log"
HEARTBEAT_FILE="${RUN_DIR}/heartbeat.txt"
SUPERVISOR_PID_FILE="${RUN_DIR}/supervisor.pid"
CHILD_PID_FILE="${RUN_DIR}/child.pid"

echo "$$" > "${SUPERVISOR_PID_FILE}"

log_sup() {
  local ts_vn ts_utc
  ts_vn="$(TZ=Asia/Ho_Chi_Minh date '+%Y-%m-%d %H:%M:%S UTC+7')"
  ts_utc="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  echo "[${ts_vn} | ${ts_utc}] [supervisor pid=$$] $*" | tee -a "${SUPERVISOR_LOG}"
}

STOP_REQUESTED=0
CHILD_PID=""
HEARTBEAT_PID=""
restarts=0

cleanup_heartbeat() {
  if [ -n "${HEARTBEAT_PID}" ] && kill -0 "${HEARTBEAT_PID}" 2>/dev/null; then
    kill "${HEARTBEAT_PID}" 2>/dev/null || true
    wait "${HEARTBEAT_PID}" 2>/dev/null || true
  fi
}

handle_signal() {
  STOP_REQUESTED=1
  log_sup "Received stop signal; forwarding SIGTERM to child pid=${CHILD_PID:-none}"
  if [ -n "${CHILD_PID}" ] && kill -0 "${CHILD_PID}" 2>/dev/null; then
    kill -TERM "${CHILD_PID}" 2>/dev/null || true
  fi
  cleanup_heartbeat
}

trap '' HUP
trap handle_signal SIGTERM SIGINT

# Background heartbeat writer (writes every HEARTBEAT_SEC seconds)
(
  while true; do
    ts_vn="$(TZ=Asia/Ho_Chi_Minh date '+%Y-%m-%d %H:%M:%S UTC+7')"
    ts_utc="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
    cpid="$(cat "${CHILD_PID_FILE}" 2>/dev/null || echo "")"
    alive="no"
    if [ -n "${cpid}" ] && kill -0 "${cpid}" 2>/dev/null; then
      alive="yes"
    fi
    free_mb="$(awk '/MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo "n/a")"
    sid="$(ps -o sid= -p $$ 2>/dev/null | tr -d ' ' || echo "n/a")"
    printf "%s | %s | supervisor_pid=%s | sid=%s | child_pid=%s | child_alive=%s | free_ram_mb=%s\n"       "${ts_vn}" "${ts_utc}" "$$" "${sid}" "${cpid:-none}" "${alive}" "${free_mb}" > "${HEARTBEAT_FILE}.tmp"
    mv -f "${HEARTBEAT_FILE}.tmp" "${HEARTBEAT_FILE}"
    sleep "${HEARTBEAT_SEC}"
  done
) &
HEARTBEAT_PID=$!

log_sup "Started supervisor (pid=$$, sid=$(ps -o sid= -p $$ 2>/dev/null | tr -d ' '), run_dir=${RUN_DIR}, heartbeat=${HEARTBEAT_SEC}s)"

while [ "${STOP_REQUESTED}" -eq 0 ]; do
  node "${REPO_DIR}/dist/cli.js" resume --run-dir "${RUN_DIR}" "$@" &
  CHILD_PID=$!
  echo "${CHILD_PID}" > "${CHILD_PID_FILE}"
  log_sup "Launched night-crew child pid=${CHILD_PID} (restart=${restarts})"

  wait "${CHILD_PID}"
  EXIT_CODE=$?
  log_sup "Child pid=${CHILD_PID} exited with code ${EXIT_CODE}"
  CHILD_PID=""
  rm -f "${CHILD_PID_FILE}"

  if [ "${EXIT_CODE}" -eq 0 ] || [ "${STOP_REQUESTED}" -eq 1 ]; then
    cleanup_heartbeat
    log_sup "Supervisor exiting cleanly with code ${EXIT_CODE} (total_restarts=${restarts})"
    exit "${EXIT_CODE}"
  fi

  restarts=$((restarts + 1))
  if [ "${restarts}" -gt "${MAX_RESTARTS}" ]; then
    cleanup_heartbeat
    log_sup "Max restarts (${MAX_RESTARTS}) reached; exiting with ${EXIT_CODE}"
    exit "${EXIT_CODE}"
  fi

  log_sup "Restarting night-crew resume in ${BACKOFF_SEC}s (restart ${restarts}/${MAX_RESTARTS})..."
  sleep "${BACKOFF_SEC}"
done

cleanup_heartbeat
