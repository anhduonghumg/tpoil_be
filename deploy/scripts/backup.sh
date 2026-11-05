#!/usr/bin/env bash
# Run as root on Ubuntu. app.env is a raw Docker env file: NEVER source it.
set -Eeuo pipefail
umask 077
source /etc/tpoil/backup.env
: "${DEPLOY_DIR:=/opt/tpoil/backend/deploy}"
: "${BACKUP_REMOTE:=crypt:tpoil}"
: "${RCLONE_CONFIG:=/root/.config/rclone/rclone.conf}"
export RCLONE_CONFIG
cd "$DEPLOY_DIR"
set -a
source ./.env
set +a
: "${DATA_ROOT:?}"
[[ "$DATA_ROOT" == /srv/tpoil ]] || { echo 'Review script before using a different DATA_ROOT'; exit 1; }
[[ "$BACKUP_REMOTE" == crypt:* ]] || { echo 'Encrypted crypt remote required'; exit 1; }
exec 9>/run/lock/tpoil-maintenance.lock
flock -n 9 || { echo 'Another backup or deployment is running'; exit 1; }
dc() { docker compose "$@"; }
rc() { rclone --config "$RCLONE_CONFIG" --retries 5 --low-level-retries 10 "$@"; }
stamp=$(TZ=Asia/Ho_Chi_Minh date +%Y-%m-%d_%H-%M-%S)
work=$(mktemp -d /var/backups/tpoil/work.XXXXXXXX)
running=()
restore_services() {
    if ((${#running[@]})); then
        dc start "${running[@]}" || return $?
        running=()
    fi
}
cleanup() {
    local code=$?
    trap - EXIT
    if ! restore_services; then code=1; fi
    # work is created by mktemp under this fixed root. Remove plaintext on every exit.
    if [[ "$work" == /var/backups/tpoil/work.* && -d "$work" ]]; then rm -rf -- "$work"; fi
    if ((code != 0)); then echo 'BACKUP FAILED: inspect journalctl -u tpoil-backup'; fi
    exit "$code"
}
trap cleanup EXIT

# A database-only dump can run live. This full snapshot pauses writers so local
# files and database references agree. Existing long jobs may need more than 120s.
running_output=$(dc ps --status running --services)
mapfile -t running < <(printf '%s\n' "$running_output" | grep -E '^(api|worker|scheduler)$' || true)
if ((${#running[@]})); then dc stop -t 120 "${running[@]}"; fi
dc exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$work/database.dump"
dc exec -T db sh -c 'pg_dumpall -U "$POSTGRES_USER" --globals-only' > "$work/globals.sql"
dc exec -T db pg_restore --list < "$work/database.dump" > "$work/database-contents.txt"
dc exec -T redis redis-cli SAVE
dc cp redis:/data/dump.rdb "$work/redis-reference.rdb"
tar -czf "$work/files.tar.gz" -C "$DATA_ROOT" uploads storage public-po

# Include the exact deployed source and configs, but never repository-local data,
# node_modules, or Git internals. Live app credentials are encrypted on upload.
source_root=$(cd "$DEPLOY_DIR/../.." && pwd)
tar -czf "$work/source-config.tar.gz" \
    --exclude=node_modules --exclude=.git --exclude=dist --exclude=tmp --exclude=.tmp \
    --exclude=backend/uploads --exclude=backend/storage --exclude=backend/public/po \
    --exclude=backend/term_pdf_pages --exclude=frontend/work \
    --exclude=.agents --exclude=.codex --exclude=.aws --exclude=.continue --exclude=.claude \
    --exclude=.vscode --exclude='*.log' \
    -C "$source_root" backend frontend
cp /etc/tpoil/backup.env "$work/backup-settings.env"
printf 'created=%s\napp_version=%s\npostgres_major=%s\n' "$stamp" "$APP_VERSION" "$POSTGRES_MAJOR" > "$work/manifest.txt"
docker image inspect "tpoil-backend:$APP_VERSION" "tpoil-frontend:$APP_VERSION" \
    --format '{{.RepoTags}} {{.Id}}' >> "$work/manifest.txt"
restore_services

(cd "$work" && sha256sum database.dump globals.sql files.tar.gz source-config.tar.gz redis-reference.rdb backup-settings.env > SHA256SUMS)
tar -czf "$work/snapshot.tar.gz" -C "$work" database.dump globals.sql database-contents.txt \
    files.tar.gz source-config.tar.gz redis-reference.rdb backup-settings.env manifest.txt SHA256SUMS
mkdir "$work/upload"
mv "$work/snapshot.tar.gz" "$work/upload/$stamp.tar.gz"
rc copy "$work/upload" "$BACKUP_REMOTE/daily"
rc cryptcheck "$work/upload" "$BACKUP_REMOTE/daily" --one-way
if [[ $(TZ=Asia/Ho_Chi_Minh date +%d) == 01 ]]; then
    rc copy "$work/upload" "$BACKUP_REMOTE/monthly"
    rc cryptcheck "$work/upload" "$BACKUP_REMOTE/monthly" --one-way
fi
# Retention runs only after successful upload and integrity checks.
rc delete "$BACKUP_REMOTE/daily" --min-age 35d
rc delete "$BACKUP_REMOTE/monthly" --min-age 400d
install -d -m 700 /var/lib/tpoil
date +%s > /var/lib/tpoil/last-backup-success
echo "BACKUP OK: $stamp"
