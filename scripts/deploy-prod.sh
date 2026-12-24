#!/usr/bin/env bash
# Atomically deploy one exact public revision to the production VPS.
#
# The script may be streamed over SSH, so the production root is explicit.
# It prepares an immutable release before changing the live symlink, serializes
# deployments with flock, verifies internal and external readiness, rolls back
# automatically on failure, and writes a durable deployment receipt.
#
# Usage:
#   scripts/deploy-prod.sh --root /opt/xandrio --origin https://xandrio.xyz SHA
#   scripts/deploy-prod.sh --root /opt/xandrio --origin https://xandrio.xyz --dry-run SHA
set -euo pipefail

SERVICE="xandrio-web"
REPO_ROOT=""
ORIGIN=""
DRY_RUN=0
REVISION=""
KEEP_RELEASES=5

while [ $# -gt 0 ]; do
  case "$1" in
    --service) SERVICE="$2"; shift 2 ;;
    --root) REPO_ROOT="$2"; shift 2 ;;
    --origin) ORIGIN="$2"; shift 2 ;;
    --keep) KEEP_RELEASES="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) REVISION="$1"; shift ;;
  esac
done

if ! [[ "$REVISION" =~ ^[0-9a-f]{40}$ ]]; then
  echo "error: deployment requires one exact 40-character Git revision." >&2
  exit 1
fi
if ! [[ "$REPO_ROOT" =~ ^/[A-Za-z0-9_./-]+$ ]] || [[ "$REPO_ROOT" == *".."* ]]; then
  echo "error: --root must be a safe absolute path." >&2
  exit 1
fi
if ! [[ "$ORIGIN" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
  echo "error: --origin must be a path-free HTTPS origin." >&2
  exit 1
fi
if ! [[ "$SERVICE" =~ ^[A-Za-z0-9_.@-]+$ ]]; then
  echo "error: invalid systemd service name." >&2
  exit 1
fi
if ! [[ "$KEEP_RELEASES" =~ ^[3-9]$|^[1-9][0-9]+$ ]]; then
  echo "error: --keep must retain at least three releases." >&2
  exit 1
fi
if [ ! -d "$REPO_ROOT/.git" ]; then
  echo "error: production Git checkout not found at $REPO_ROOT." >&2
  exit 1
fi

RELEASES_DIR="$REPO_ROOT/releases"
CURRENT_LINK="$REPO_ROOT/current"
DEPLOYMENTS_DIR="$REPO_ROOT/deployments"
RELEASE_DIR="$RELEASES_DIR/$REVISION"
LOCK_FILE="/run/lock/xandrio-deploy.lock"
PORT="$(grep -E '^PORT=' "$REPO_ROOT/.env" 2>/dev/null | tail -1 | cut -d= -f2 || true)"
PORT="${PORT:-8181}"

REPO_OWNER="$(stat -c '%U' "$REPO_ROOT" 2>/dev/null || stat -f '%Su' "$REPO_ROOT")"
REPO_GROUP="$(stat -c '%G' "$REPO_ROOT" 2>/dev/null || stat -f '%Sg' "$REPO_ROOT")"
REPO_RUN=()
CURRENT_USER="$(id -un)"
if [ "$CURRENT_USER" != "$REPO_OWNER" ]; then
  if [ "$(id -u)" -ne 0 ]; then
    echo "error: checkout is owned by $REPO_OWNER but deploy is running as $CURRENT_USER." >&2
    exit 1
  fi
  if ! command -v runuser >/dev/null 2>&1; then
    echo "error: runuser is required to deploy a checkout owned by $REPO_OWNER." >&2
    exit 1
  fi
  REPO_RUN=(runuser -u "$REPO_OWNER" --)
fi
repo() {
  "${REPO_RUN[@]}" "$@"
}

SUDO=""
[ "$(id -u)" -ne 0 ] && SUDO="sudo"

if [ "$DRY_RUN" -eq 1 ]; then
  cat <<PLAN
Production release plan:
  exact revision: $REVISION
  stage:          $RELEASE_DIR
  live symlink:   $CURRENT_LINK
  service:        $SERVICE
  readiness:      http://127.0.0.1:$PORT/ready and $ORIGIN/ready
  rollback:       automatic symlink restore and service restart (refused if the data format version was raised)
  retention:      $KEEP_RELEASES releases
PLAN
  exit 0
fi

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "error: another Xandrio production deployment is already running." >&2
  exit 1
fi

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STARTED_SECONDS="$(date +%s)"
mkdir -p "$RELEASES_DIR" "$DEPLOYMENTS_DIR"
chown "$REPO_OWNER:$REPO_GROUP" "$RELEASES_DIR"

repo git -C "$REPO_ROOT" fetch --tags origin main
if ! repo git -C "$REPO_ROOT" cat-file -e "$REVISION^{commit}"; then
  echo "error: revision $REVISION is not available from the public repository." >&2
  exit 1
fi
if ! repo git -C "$REPO_ROOT" merge-base --is-ancestor "$REVISION" origin/main; then
  echo "error: revision $REVISION is not on public origin/main." >&2
  exit 1
fi

# Shared state must stay outside release directories. A release whose data/ is
# a real directory (or a link to the wrong place) would start an empty library,
# and `ln -s` into an existing directory silently creates data/data instead of
# the link, so the link is asserted after preparation and before every switch.
assert_shared_link() {
  local link="$1" target="$2" name="$3"
  if [ ! -d "$target" ]; then
    echo "error: shared $name directory $target does not exist." >&2
    exit 1
  fi
  if [ ! -L "$link" ]; then
    echo "error: $link must be a symlink to the shared $name directory $target." >&2
    exit 1
  fi
  if [ "$(readlink -f "$link")" != "$(readlink -f "$target")" ]; then
    echo "error: $link points at $(readlink -f "$link"); expected the shared $name directory $target." >&2
    exit 1
  fi
  if [ -L "$link/$name" ] && [ "$(readlink -f "$link/$name")" = "$(readlink -f "$target")" ]; then
    echo "error: $link/$name is a nested self-link; ln created it inside an existing directory." >&2
    exit 1
  fi
}

# DATA_DIR/format-version is written by the server (lib/data-format-version.js).
# A release's supported version is the constant in its own code; releases
# that predate the file support version 1.
release_format_version() {
  local release="$1"
  local version=""
  if [ -f "$release/lib/data-format-version.js" ]; then
    version="$(node -p "require('$release/lib/data-format-version.js').DATA_FORMAT_VERSION" 2>/dev/null || true)"
  fi
  if [[ "$version" =~ ^[0-9]+$ ]]; then echo "$version"; else echo 1; fi
}

data_format_version() {
  local version=""
  if [ -f "$REPO_ROOT/data/format-version" ]; then
    version="$(tr -d '[:space:]' < "$REPO_ROOT/data/format-version" 2>/dev/null || true)"
  fi
  if [[ "$version" =~ ^[0-9]+$ ]]; then echo "$version"; else echo 0; fi
}

if [ ! -f "$RELEASE_DIR/.xandrio-ready" ]; then
  if [ -e "$RELEASE_DIR" ]; then
    repo git -C "$REPO_ROOT" worktree remove --force "$RELEASE_DIR"
  fi
  echo "Preparing immutable release $REVISION..."
  repo git -C "$REPO_ROOT" worktree add --detach "$RELEASE_DIR" "$REVISION"
  repo ln -s "$REPO_ROOT/.env" "$RELEASE_DIR/.env"
  repo ln -s "$REPO_ROOT/data" "$RELEASE_DIR/data"
  repo ln -s "$REPO_ROOT/cache" "$RELEASE_DIR/cache"
  repo npm ci --omit=dev --prefix "$RELEASE_DIR"
  repo node --check "$RELEASE_DIR/server.js"
  printf '%s\n' "$REVISION" > "$RELEASE_DIR/.xandrio-revision"
  touch "$RELEASE_DIR/.xandrio-ready"
  chown "$REPO_OWNER:$REPO_GROUP" \
    "$RELEASE_DIR/.xandrio-revision" "$RELEASE_DIR/.xandrio-ready"
fi
assert_shared_link "$RELEASE_DIR/data" "$REPO_ROOT/data" data
assert_shared_link "$RELEASE_DIR/cache" "$REPO_ROOT/cache" cache

PREVIOUS_TARGET=""
if [ -L "$CURRENT_LINK" ]; then
  PREVIOUS_TARGET="$(readlink -f "$CURRENT_LINK" 2>/dev/null || true)"
fi
if [ -z "$PREVIOUS_TARGET" ] || [ ! -d "$PREVIOUS_TARGET" ]; then
  PREVIOUS_TARGET="$REPO_ROOT"
fi
PREVIOUS_REVISION="legacy"
if [ -f "$PREVIOUS_TARGET/.xandrio-revision" ]; then
  PREVIOUS_REVISION="$(tr -d '\r\n' < "$PREVIOUS_TARGET/.xandrio-revision")"
elif repo git -C "$REPO_ROOT" rev-parse HEAD >/dev/null 2>&1; then
  PREVIOUS_REVISION="$(repo git -C "$REPO_ROOT" rev-parse HEAD)"
fi

install_systemd_release_directory() {
  local drop_in_dir="/etc/systemd/system/$SERVICE.service.d"
  local drop_in="$drop_in_dir/release-directory.conf"
  local expected
  expected=$'[Service]\nWorkingDirectory='"$CURRENT_LINK"$'\n'
  if [ ! -f "$drop_in" ] || [ "$(cat "$drop_in")"$'\n' != "$expected" ]; then
    $SUDO mkdir -p "$drop_in_dir"
    printf '%s' "$expected" | $SUDO tee "$drop_in" >/dev/null
    $SUDO systemctl daemon-reload
  fi
}

switch_current() {
  local target="$1"
  rm -f "$CURRENT_LINK.next"
  ln -s "$target" "$CURRENT_LINK.next"
  mv -Tf "$CURRENT_LINK.next" "$CURRENT_LINK"
}

wait_for_url() {
  local url="$1"
  local attempts="${2:-30}"
  for _attempt in $(seq 1 "$attempts"); do
    if curl --silent --fail --max-time 3 "$url" >/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# The native Kokoro engine is its own long-lived service. It runs from the live
# release, and restarts only when a file it loads has changed: a restart costs
# a model load. The engine never decides the web release. When the new engine
# does not become healthy, the previous release's engine is restored.
ENGINE_SERVICE="xandrio-kokoro"
ENGINE_RESULT="absent"
ENGINE_STATE="$DEPLOYMENTS_DIR/engine.sha256"
SYSTEMD_DIR="/etc/systemd/system"

engine_fingerprint() {
  (cd "$1/m4-server" && find . -maxdepth 1 -type f \( -name 'kokoro*' -o -name 'engine_*' \) |
    LC_ALL=C sort | xargs cat | sha256sum | cut -d' ' -f1)
}

point_engine_at() {
  local drop_in_dir="$SYSTEMD_DIR/$ENGINE_SERVICE.service.d"
  $SUDO mkdir -p "$drop_in_dir"
  printf '[Service]\nEnvironment=PYTHONDONTWRITEBYTECODE=1\nExecStart=\nExecStart=%s %s\n' \
    "$REPO_ROOT/kokoro-venv/bin/python" "$1/m4-server/kokoro-server.py" |
    $SUDO tee "$drop_in_dir/release-directory.conf" >/dev/null
  $SUDO systemctl daemon-reload
  $SUDO systemctl restart "$ENGINE_SERVICE"
}

engine_url() {
  local url
  url="$(grep -E '^KOKORO_TTS_URL=' "$REPO_ROOT/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true)"
  url="${url:-http://127.0.0.1:8766}"
  echo "${url%/}"
}

deploy_engine() {
  local fingerprint url
  if ! $SUDO systemctl cat "$ENGINE_SERVICE" >/dev/null 2>&1 ||
     [ ! -x "$REPO_ROOT/kokoro-venv/bin/python" ]; then
    return 0
  fi
  fingerprint="$(engine_fingerprint "$RELEASE_DIR")"
  if [ "$(cat "$ENGINE_STATE" 2>/dev/null || true)" = "$fingerprint" ] &&
     $SUDO systemctl is-active --quiet "$ENGINE_SERVICE"; then
    ENGINE_RESULT="unchanged"
    return 0
  fi
  url="$(engine_url)"
  echo "Restarting $ENGINE_SERVICE from $REVISION..."
  if point_engine_at "$CURRENT_LINK" && wait_for_url "$url/health" 90; then
    printf '%s\n' "$fingerprint" > "$ENGINE_STATE"
    ENGINE_RESULT="updated"
    return 0
  fi
  rm -f "$ENGINE_STATE"
  echo "error: the new $ENGINE_SERVICE is not healthy; restoring the engine from $PREVIOUS_TARGET." >&2
  if point_engine_at "$PREVIOUS_TARGET" && wait_for_url "$url/health" 90; then
    ENGINE_RESULT="restored"
  else
    ENGINE_RESULT="failed"
    echo "error: $ENGINE_SERVICE is down; inspect journalctl -u $ENGINE_SERVICE." >&2
  fi
}

# A healthy engine can still lack the packages of one language. Speak one line
# per language; the server does not offer the narrators of a silent one. Runs
# when the engine is unchanged too, because its Python packages are not part of
# the release. Never decides the deployment.
NARRATORS_RESULT="unchecked"

check_narrators() {
  if [ "$ENGINE_RESULT" = "absent" ] || [ "$ENGINE_RESULT" = "failed" ]; then
    return 0
  fi
  NARRATORS_RESULT="$(repo env DATA_DIR="$REPO_ROOT/data" KOKORO_TTS_URL="$(engine_url)" \
    timeout 180 node "$RELEASE_DIR/scripts/check-narrators.js" | tail -1 || true)"
  NARRATORS_RESULT="${NARRATORS_RESULT:-unknown}"
}

write_receipt() {
  local status="$1"
  local rolled_back="$2"
  local finished_at duration receipt
  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  duration="$(( $(date +%s) - STARTED_SECONDS ))"
  receipt="$(printf \
    '{"status":"%s","revision":"%s","previousRevision":"%s","rolledBack":%s,"startedAt":"%s","finishedAt":"%s","durationSeconds":%s,"origin":"%s","engine":"%s","narrators":"%s"}' \
    "$status" "$REVISION" "$PREVIOUS_REVISION" "$rolled_back" \
    "$STARTED_AT" "$finished_at" "$duration" "$ORIGIN" "$ENGINE_RESULT" "$NARRATORS_RESULT")"
  printf '%s\n' "$receipt" > "$DEPLOYMENTS_DIR/latest.json"
  printf '%s\n' "$receipt" >> "$DEPLOYMENTS_DIR/history.jsonl"
}

rollback() {
  # The failed release may already have raised the data format; the previous
  # code would then read newer-shaped stores as corrupt or overwrite them.
  # Rolling back automatically is refused in that case; the operator decides.
  local data_version previous_supported
  data_version="$(data_format_version)"
  previous_supported="$(release_format_version "$PREVIOUS_TARGET")"
  if [ "$data_version" -gt "$previous_supported" ]; then
    write_receipt "rollback-refused" false
    cat >&2 <<REFUSED
error: automatic rollback refused. $REVISION raised $REPO_ROOT/data/format-version to $data_version,
but the previous release $PREVIOUS_REVISION supports format version $previous_supported.
Manual steps:
  1. Inspect the service: journalctl -u $SERVICE -n 200
  2. Either fix forward: deploy a revision that supports format $data_version,
  3. or restore the data: stop $SERVICE, restore $REPO_ROOT/data from the backup taken
     before this deployment (including format-version), then
     ln -sfn "$PREVIOUS_TARGET" "$CURRENT_LINK" and systemctl restart $SERVICE.
REFUSED
    return
  fi
  echo "Deployment failed; restoring $PREVIOUS_TARGET..."
  switch_current "$PREVIOUS_TARGET"
  $SUDO systemctl restart "$SERVICE" || true
  if wait_for_url "http://127.0.0.1:$PORT/health" 30; then
    write_receipt "rolled-back" true
    echo "Rollback healthy at $PREVIOUS_REVISION."
  else
    write_receipt "rollback-failed" true
    echo "error: rollback did not restore service health." >&2
  fi
}

CURRENT_REVISION=""
if [ -f "$CURRENT_LINK/.xandrio-revision" ]; then
  CURRENT_REVISION="$(tr -d '\r\n' < "$CURRENT_LINK/.xandrio-revision")"
fi
if [ "$CURRENT_REVISION" = "$REVISION" ] &&
   $SUDO systemctl is-active --quiet "$SERVICE" &&
   wait_for_url "http://127.0.0.1:$PORT/ready" 1 &&
   wait_for_url "$ORIGIN/ready" 1; then
  deploy_engine
  check_narrators
  write_receipt "deployed" false
  echo "Already deployed and ready: $REVISION. Engine: $ENGINE_RESULT. Narrators: $NARRATORS_RESULT."
  exit 0
fi

install_systemd_release_directory
switch_current "$RELEASE_DIR"

if ! $SUDO systemctl restart "$SERVICE"; then
  rollback
  exit 1
fi
if ! wait_for_url "http://127.0.0.1:$PORT/ready" 30; then
  echo "error: internal readiness failed for $REVISION." >&2
  rollback
  exit 1
fi
if ! wait_for_url "$ORIGIN/ready" 15; then
  echo "error: external readiness failed for $REVISION." >&2
  rollback
  exit 1
fi

deploy_engine
check_narrators
write_receipt "deployed" false
echo "Healthy. Deployed exact revision $REVISION. Engine: $ENGINE_RESULT. Narrators: $NARRATORS_RESULT."

# Keep bounded rollback history. Never remove the active release or the
# immediately previous target.
mapfile -t RELEASE_PATHS < <(
  find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d \
    -name '[0-9a-f][0-9a-f]*' -printf '%T@ %p\n' |
    sort -nr |
    cut -d' ' -f2-
)
for ((index=KEEP_RELEASES; index<${#RELEASE_PATHS[@]}; index++)); do
  old_release="${RELEASE_PATHS[$index]}"
  if ! [[ "$(basename "$old_release")" =~ ^[0-9a-f]{40}$ ]]; then
    continue
  fi
  if [ "$old_release" = "$RELEASE_DIR" ] || [ "$old_release" = "$PREVIOUS_TARGET" ]; then
    continue
  fi
  repo git -C "$REPO_ROOT" worktree remove --force "$old_release" || true
done
