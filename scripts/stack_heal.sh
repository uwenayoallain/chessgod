#!/usr/bin/env bash
# Start any ChessGod container that Docker tried to restart and gave up on.
#
# `restart: unless-stopped` covers a container that exits. It does not cover a
# restart the daemon itself could not perform: when the disk filled on
# 2026-12-12, Postgres exited, the restart failed in the daemon ("failed to
# mount ... no space left on device") and Docker never tried again. The room
# came back a quarter of an hour later; the database stayed down for two hours
# and six minutes, every API request answering 500, until somebody happened to
# look. `docker ps` still printed "Up 21 hours (healthy)" for it throughout.
#
# The rule is narrow on purpose. A container is started only when all three
# hold:
#
#   - it exists (so a stack taken down with `make down` stays down),
#   - it is not running, and
#   - the daemon recorded an error for its last start (`.State.Error`).
#
# A container stopped by hand has no such error, so `docker stop` is respected,
# and one that merely exited is left to its own restart policy. The state is
# read with `docker inspect`, never `docker ps`: after the full disk the two
# disagreed, and inspect was the one telling the truth.
#
# The daemon that could not write to its disk also could not release the dead
# container's place in the network, so a plain `docker start` then fails with
# "endpoint with name X already exists in network N". Nothing answers to that
# endpoint, and the daemon only deletes one by name when no container has the
# name, which is what the short rename below arranges. The container's own
# network settings (its service alias) are not touched.
#
#   make stack-heal            run once, by hand
#   make stack-heal-schedule   run every five minutes (systemd --user)
#
# Exit status is non-zero when something needed starting and could not be, so
# the timer records it (`systemctl --user --failed`).
set -uo pipefail

PROJECT="${COMPOSE_PROJECT_NAME:-chessgod}"

log() { printf 'stack-heal: %s\n' "$*"; }

state_of() { docker inspect --format "{{.State.$2}}" "$1" 2>/dev/null; }

# Deletes the network endpoint a dead container left behind. The rename makes
# the name belong to no container for a moment, so the daemon removes the
# endpoint itself instead of looking for a container to detach.
clear_orphan_endpoint() {
  local name="$1" network="$2" parked="$1-healing"
  docker rename "$name" "$parked" >/dev/null 2>&1 || return 1
  docker network disconnect -f "$network" "$name" >/dev/null 2>&1
  local cleared=$?
  if ! docker rename "$parked" "$name" >/dev/null 2>&1; then
    log "$name is left named $parked: rename it back by hand (docker rename $parked $name)"
    return 1
  fi
  return "$cleared"
}

heal() {
  local name="$1" error="$2" output network
  if output=$(docker start "$name" 2>&1); then
    log "started $name, which Docker had given up on ($error)"
    return 0
  fi
  if [[ "$output" == *"endpoint with name $name already exists in network "* ]]; then
    network="${output##*already exists in network }"
    network="${network%%[[:space:]]*}"
    if clear_orphan_endpoint "$name" "$network" && output=$(docker start "$name" 2>&1); then
      log "started $name after clearing its stale endpoint in $network ($error)"
      return 0
    fi
  fi
  log "could not start $name: ${output//$'\n'/ }"
  return 1
}

if ! names=$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}}' 2>&1); then
  log "docker is not answering: ${names//$'\n'/ }"
  exit 1
fi

# The database and the cache first: the backend exits at once without them.
first=() rest=()
for name in $names; do
  case "$name" in
    *-postgres-*|*-redis-*) first+=("$name") ;;
    *) rest+=("$name") ;;
  esac
done

failed=0
for name in "${first[@]}" "${rest[@]}"; do
  [ -n "$name" ] || continue
  status=$(state_of "$name" Status)
  case "$status" in running|restarting|paused|'') continue ;; esac
  error=$(state_of "$name" Error)
  [ -n "$error" ] || continue
  heal "$name" "$error" || failed=1
done
exit "$failed"
