#!/usr/bin/env bash
# Read-only operational check; can be connected to an external alerting agent.
set -Eeuo pipefail
cd /opt/tpoil/backend/deploy
docker compose ps
docker compose exec -T api node -e "fetch('http://127.0.0.1:3000/readyz',{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
docker compose exec -T redis redis-cli ping
for service in worker scheduler; do
    [[ -n $(docker compose ps --status running -q "$service") ]] || { echo "$service is not running"; exit 1; }
done
used=$(df --output=pcent /srv/tpoil | tail -1 | tr -dc '0-9')
((used < 80)) || { echo "Disk usage too high: $used%"; exit 1; }
last=$(cat /var/lib/tpoil/last-backup-success)
(( $(date +%s) - last < 36 * 3600 )) || { echo 'No successful backup within 36 hours'; exit 1; }
echo 'Checks passed (worker process status does not prove queue progress).'
