#!/usr/bin/env bash
# Renouvelle les certificats Let's Encrypt puis recharge nginx (cron, 2 fois par jour).
set -u
cd "$(dirname "$0")/.." || exit 1
echo "[$(date '+%F %T')] renouvellement"
docker compose run --rm -T certbot renew --quiet; CODE=$?
[ $CODE -eq 0 ] || echo "ERREUR : certbot a terminé avec le code $CODE"
# Recharger même en cas d'erreur : un autre domaine a pu être renouvelé.
docker compose exec -T nginx nginx -s reload || CODE=1
echo "[$(date '+%F %T')] terminé (code $CODE)"
exit $CODE
